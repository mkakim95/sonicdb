//! One bounded match index, with value scanning outside the result-store lock.
#[cfg(test)]
use super::packed::hex;
use super::{
    packed::{Row, Value},
    FoundCell, ResultStore,
};
use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    Arc, Mutex,
};

const INDEX_BYTES: usize = 2 * 1024 * 1024;
const CANCEL_INTERVAL: usize = 1024;
const SCAN_BYTES: usize = 8 * 1024;
const MAX_TERM_CHARS: usize = 1024;
const RETIRED: &str = "Result search was superseded or the result no longer exists.";

struct Snapshot {
    generation: u64,
    width: usize,
    rows: Arc<Vec<Row>>,
    order: Option<Arc<Vec<u32>>>,
    live: Arc<AtomicBool>,
}
impl Snapshot {
    fn capture(store: &mut ResultStore, id: &str, set: usize) -> Result<Self, String> {
        let entry = store.get(id)?;
        if entry.status == "running" {
            return Err("Wait for the query to finish before searching.".into());
        }
        let set = entry.sets.get(set).ok_or("Invalid result set.")?;
        Ok(Self {
            generation: entry.generation,
            width: set.columns.len(),
            rows: set.rows.clone(),
            order: set.order.clone(),
            live: entry.searchable.clone(),
        })
    }
}

struct MatchIndex {
    bits: Vec<u64>,
    count: usize,
    width: usize,
}
impl MatchIndex {
    fn scan(
        snapshot: &Snapshot,
        needle: &str,
        mut checkpoint: impl FnMut() -> Result<(), String>,
    ) -> Result<Self, String> {
        let cells = snapshot
            .rows
            .len()
            .checked_mul(snapshot.width)
            .ok_or("Result is too large to search.")?;
        let words = cells.div_ceil(64);
        // A packed cell already costs at least four retained bytes, so a
        // 64 MiB result fits this 2 MiB bitset even when every cell matches.
        if words > INDEX_BYTES / 8 {
            return Err("Result is too large to search.".into());
        }
        let mut index = Self {
            bits: vec![0; words],
            count: 0,
            width: snapshot.width,
        };
        let mut at = 0;
        let text = BytePattern::new(needle.as_bytes());
        let mut binary_scratch = if needle.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            Some([0; 2 * SCAN_BYTES + MAX_TERM_CHARS - 1])
        } else {
            None
        };
        let mut bytes_since_check = 0;
        for row_index in 0..snapshot.rows.len() {
            let row = &snapshot.rows[snapshot
                .order
                .as_ref()
                .map_or(row_index, |order| order[row_index] as usize)];
            for column in 0..snapshot.width {
                if at % CANCEL_INTERVAL == 0 || bytes_since_check >= SCAN_BYTES {
                    checkpoint()?;
                    bytes_since_check = 0;
                }
                let hit = match row.get(column, snapshot.width) {
                    Some(Value::Text(bytes)) => {
                        bytes_since_check += bytes.len();
                        contains_text(bytes, needle, &text, &mut checkpoint)?
                    }
                    Some(Value::Binary(bytes)) => match &mut binary_scratch {
                        Some(scratch) => {
                            bytes_since_check += bytes.len();
                            contains_binary(bytes, needle, scratch, &mut checkpoint)?
                        }
                        None => false,
                    },
                    _ => false,
                };
                if hit {
                    index.bits[at / 64] |= 1 << (at % 64);
                    index.count += 1;
                }
                at += 1;
            }
        }
        checkpoint()?;
        Ok(index)
    }

    fn resolve(&self, start: i64, backward: bool) -> Option<FoundCell> {
        if self.count == 0 {
            return None;
        }
        let mut chosen = None;
        if backward {
            if let Ok(start) = usize::try_from(start) {
                for word in (0..self.bits.len().min(start / 64 + 1)).rev() {
                    let mask = if word == start / 64 {
                        u64::MAX >> (63 - start % 64)
                    } else {
                        u64::MAX
                    };
                    let bits = self.bits[word] & mask;
                    if bits != 0 {
                        chosen = Some(word * 64 + 63 - bits.leading_zeros() as usize);
                        break;
                    }
                }
            }
            if chosen.is_none() {
                let word = self.bits.iter().rposition(|bits| *bits != 0)?;
                chosen = Some(word * 64 + 63 - self.bits[word].leading_zeros() as usize);
            }
        } else {
            let start = usize::try_from(start.max(0)).unwrap_or(usize::MAX);
            for word in start / 64..self.bits.len() {
                let mask = if word == start / 64 {
                    u64::MAX << (start % 64)
                } else {
                    u64::MAX
                };
                let bits = self.bits[word] & mask;
                if bits != 0 {
                    chosen = Some(word * 64 + bits.trailing_zeros() as usize);
                    break;
                }
            }
            if chosen.is_none() {
                let word = self.bits.iter().position(|bits| *bits != 0)?;
                chosen = Some(word * 64 + self.bits[word].trailing_zeros() as usize);
            }
        }
        let at = chosen?;
        let before: usize = self.bits[..at / 64]
            .iter()
            .map(|word| word.count_ones() as usize)
            .sum();
        let through = self.bits[at / 64] & (u64::MAX >> (63 - at % 64));
        Some(FoundCell {
            row: at / self.width,
            column: at % self.width,
            index: before + through.count_ones() as usize,
            matches: self.count,
        })
    }
}

struct Cached {
    id: String,
    set: usize,
    generation: u64,
    needle: String,
    index: MatchIndex,
}

/// At most one scan and one 2 MiB match index for the application. The cache
/// holds no row data. A scan temporarily owns one immutable set (<=64 MiB);
/// closing, replacing or evicting its result retires it at the next checkpoint.
#[derive(Default)]
pub struct ResultSearch {
    current: AtomicU64,
    cache: Mutex<Option<Cached>>,
}
impl ResultSearch {
    pub fn request(&self) -> u64 {
        self.current.fetch_add(1, Ordering::AcqRel).wrapping_add(1)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn find(
        &self,
        store: &Arc<Mutex<ResultStore>>,
        token: u64,
        id: &str,
        set: usize,
        term: &str,
        start: i64,
        backward: bool,
    ) -> Result<Option<FoundCell>, String> {
        self.find_observed(store, token, id, set, term, start, backward, || {})
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn find_observed(
        &self,
        store: &Arc<Mutex<ResultStore>>,
        token: u64,
        id: &str,
        set: usize,
        term: &str,
        start: i64,
        backward: bool,
        mut on_scan: impl FnMut(),
    ) -> Result<Option<FoundCell>, String> {
        if term.is_empty() || term.chars().take(MAX_TERM_CHARS + 1).count() > MAX_TERM_CHARS {
            return Err("Search for between 1 and 1,024 characters.".into());
        }
        let needle = term.to_lowercase();
        // This gate serializes searches only. Waiting requests hold no rows.
        let mut cache = self.cache.lock().unwrap();
        if self.current.load(Ordering::Acquire) != token {
            return Err(RETIRED.into());
        }
        let snapshot = Snapshot::capture(&mut store.lock().unwrap(), id, set)?;
        let current = || {
            snapshot.live.load(Ordering::Acquire) && self.current.load(Ordering::Acquire) == token
        };
        if !cache.as_ref().is_some_and(|cached| {
            cached.id == id
                && cached.set == set
                && cached.generation == snapshot.generation
                && cached.needle == needle
        }) {
            // Drop the previous index before allocating the next one.
            *cache = None;
            let index = MatchIndex::scan(&snapshot, &needle, || {
                on_scan();
                if current() {
                    Ok(())
                } else {
                    Err(RETIRED.into())
                }
            })?;
            *cache = Some(Cached {
                id: id.into(),
                set,
                generation: snapshot.generation,
                needle,
                index,
            });
        }
        let answer = cache.as_ref().unwrap().index.resolve(start, backward);
        if !current() {
            *cache = None;
            return Err(RETIRED.into());
        }
        Ok(answer)
    }
}

/// Knuth-Morris-Pratt keeps only the matched prefix between UTF-8 chunks.
struct BytePattern<'a> {
    bytes: &'a [u8],
    fallback: Vec<usize>,
}

impl<'a> BytePattern<'a> {
    fn new(bytes: &'a [u8]) -> Self {
        let mut fallback = vec![0; bytes.len()];
        let mut prefix = 0;
        for at in 1..bytes.len() {
            while prefix != 0 && bytes[prefix] != bytes[at] {
                prefix = fallback[prefix - 1];
            }
            if bytes[prefix] == bytes[at] {
                prefix += 1;
            }
            fallback[at] = prefix;
        }
        Self { bytes, fallback }
    }

    fn scan(&self, chunk: impl IntoIterator<Item = u8>, prefix: &mut usize) -> bool {
        for byte in chunk {
            while *prefix != 0 && self.bytes[*prefix] != byte {
                *prefix = self.fallback[*prefix - 1];
            }
            if self.bytes[*prefix] == byte {
                *prefix += 1;
                if *prefix == self.bytes.len() {
                    return true;
                }
            }
        }
        false
    }
}

fn contains_binary(
    bytes: &[u8],
    needle: &str,
    scratch: &mut [u8; 2 * SCAN_BYTES + MAX_TERM_CHARS - 1],
    checkpoint: &mut impl FnMut() -> Result<(), String>,
) -> Result<bool, String> {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    if bytes.len() * 2 < needle.len() {
        return Ok(false);
    }
    let mut overlap = 0;
    for (index, chunk) in bytes.chunks(SCAN_BYTES).enumerate() {
        if index != 0 {
            checkpoint()?;
        }
        let end = overlap + chunk.len() * 2;
        for (&byte, pair) in chunk
            .iter()
            .zip(scratch[overlap..end].as_chunks_mut::<2>().0)
        {
            pair[0] = DIGITS[(byte >> 4) as usize];
            pair[1] = DIGITS[(byte & 15) as usize];
        }
        let hex = std::str::from_utf8(&scratch[..end]).expect("hex digits are ASCII");
        if hex.contains(needle) {
            return Ok(true);
        }
        // Preserve matches that start in this chunk and end in the next,
        // including ones that begin at the low nibble of a byte.
        overlap = (needle.len() - 1).min(end);
        scratch.copy_within(end - overlap..end, 0);
    }
    Ok(false)
}

fn contains_text(
    mut bytes: &[u8],
    needle: &str,
    pattern: &BytePattern<'_>,
    checkpoint: &mut impl FnMut() -> Result<(), String>,
) -> Result<bool, String> {
    if bytes.len() <= SCAN_BYTES {
        return Ok(contains_folded(bytes, needle));
    }
    let mut prefix = 0;
    if needle.is_ascii() {
        for chunk in bytes.chunks(SCAN_BYTES) {
            checkpoint()?;
            if pattern.scan(chunk.iter().map(u8::to_ascii_lowercase), &mut prefix) {
                return Ok(true);
            }
        }
        return Ok(false);
    }

    let mut preceded_by_cased = false;
    let mut context = String::new();
    while !bytes.is_empty() {
        checkpoint()?;
        let chunk = next_text_chunk(&mut bytes);
        // Greek capital sigma is the contextual lowercase mapping. Give
        // each chunk the casing context it would have in the whole cell.
        let followed_by_cased =
            !chunk.contains('Σ') || following_is_cased(bytes, &mut context, checkpoint)?;
        context.clear();
        context.push(if preceded_by_cased { 'A' } else { '!' });
        context.push_str(&chunk);
        // A trailing capital sigma both supplies a cased context and tells
        // us whether the last non-ignorable character before it was cased.
        context.push(if followed_by_cased { 'Σ' } else { '!' });
        let mut folded = context.to_lowercase();
        let suffix = folded.pop().unwrap();
        if pattern.scan(folded[1..].bytes(), &mut prefix) {
            return Ok(true);
        }
        preceded_by_cased = if followed_by_cased {
            suffix == 'ς'
        } else {
            context.pop();
            context.push('Σ');
            context.to_lowercase().ends_with('ς')
        };
    }
    Ok(false)
}

fn next_text_chunk<'a>(bytes: &mut &'a [u8]) -> std::borrow::Cow<'a, str> {
    let mut end = bytes.len().min(SCAN_BYTES);
    if end < bytes.len() {
        // Keep a UTF-8 character together across chunks. The bound also
        // prevents a run of malformed continuation bytes from making progress
        // depend on how much of the cell remains.
        let original = end;
        let earliest = original - 3;
        while end > earliest && bytes[end] & 0xc0 == 0x80 {
            end -= 1;
        }
        if bytes[end] & 0xc0 == 0x80 {
            end = original;
        }
    }
    let (chunk, rest) = bytes.split_at(end);
    *bytes = rest;
    String::from_utf8_lossy(chunk)
}

fn following_is_cased(
    mut bytes: &[u8],
    context: &mut String,
    checkpoint: &mut impl FnMut() -> Result<(), String>,
) -> Result<bool, String> {
    while !bytes.is_empty() {
        checkpoint()?;
        let chunk = next_text_chunk(&mut bytes);
        context.clear();
        context.push_str("AΣ");
        context.push_str(&chunk);
        context.push('!');
        if context.to_lowercase().starts_with("aσ") {
            return Ok(true);
        }
        context.pop();
        context.push('A');
        if context.to_lowercase().starts_with("aς") {
            return Ok(false);
        }
        // Only an entirely case-ignorable chunk lets the trailing A change
        // the initial sigma. Keep looking to the next bounded chunk.
    }
    Ok(false)
}

/// Case-insensitive containment. An ASCII needle is compared byte by byte,
/// which is exact for UTF-8 haystacks too; anything else is lowered first.
fn contains_folded(haystack: &[u8], needle: &str) -> bool {
    if needle.is_ascii() {
        let needle = needle.as_bytes();
        return haystack.len() >= needle.len()
            && haystack
                .windows(needle.len())
                .any(|window| window.eq_ignore_ascii_case(needle));
    }
    // A non-ASCII needle cannot occur in ASCII text. Avoid allocating two
    // strings per cell (including for the common ASCII-only result).
    !haystack.is_ascii()
        && String::from_utf8_lossy(haystack)
            .to_lowercase()
            .contains(needle)
}

#[cfg(test)]
impl ResultStore {
    /// The next cell, in row-major order from `start` (a cell index that may
    /// lie one past either end), whose text contains `term` ignoring case,
    /// wrapping round; `backward` looks the other way. NULL matches nothing;
    /// binary is searched as the hex the grid draws. Every retained cell is
    /// read, which is what the total needs anyway.
    // Keep the original scanner only as an oracle for navigation parity tests.
    pub fn find(
        &mut self,
        id: &str,
        set: usize,
        term: &str,
        start: i64,
        backward: bool,
    ) -> Result<Option<FoundCell>, String> {
        if term.is_empty() || term.chars().count() > 1024 {
            return Err("Search for between 1 and 1,024 characters.".into());
        }
        let needle = term.to_lowercase();
        let e = self.get(id)?;
        let set = e.sets.get(set).ok_or("Invalid result set.")?;
        let width = set.columns.len();
        let mut matches = 0usize;
        let mut chosen: Option<(usize, usize)> = None;
        let mut first: Option<usize> = None;
        let mut last: Option<usize> = None;
        for row_index in 0..set.rows.len() {
            let row = set.row_at(row_index).expect("retained row");
            for column in 0..width {
                let hit = match row.get(column, width) {
                    Some(Value::Text(bytes)) => contains_folded(bytes, &needle),
                    Some(Value::Binary(bytes)) => hex(bytes).contains(&needle),
                    _ => false,
                };
                if !hit {
                    continue;
                }
                matches += 1;
                let at = row_index * width + column;
                first.get_or_insert(at);
                last = Some(at);
                if backward {
                    if (at as i64) <= start {
                        chosen = Some((at, matches));
                    }
                } else if chosen.is_none() && (at as i64) >= start {
                    chosen = Some((at, matches));
                }
            }
        }
        let wrapped = if backward {
            last.map(|at| (at, matches))
        } else {
            first.map(|at| (at, 1))
        };
        Ok(chosen.or(wrapped).map(|(at, index)| FoundCell {
            row: at / width,
            column: at % width,
            index,
            matches,
        }))
    }
}
