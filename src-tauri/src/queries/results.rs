use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
};

mod edit_rows;
pub use edit_rows::EditRow;
mod search;
mod sort;
pub use search::ResultSearch;
pub use sort::sort_result;

#[cfg(test)]
mod edit_rows_tests;
#[cfg(test)]
mod search_tests;

pub const QUERY_BYTES: usize = 64 * 1024 * 1024;
pub const GLOBAL_BYTES: usize = 256 * 1024 * 1024;
pub const MAX_ROWS: usize = 100_000;
pub const MAX_COLUMNS: usize = 1024;
pub const MAX_SETS: usize = 32;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum ResultStatus {
    Running,
    Cancelling,
    Completed,
    Cancelled,
    TimedOut,
    Failed,
    Truncated,
    Evicted,
}
impl ResultStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Running => "running",
            Self::Cancelling => "cancelling",
            Self::Completed => "completed",
            Self::Cancelled => "cancelled",
            Self::TimedOut => "timedOut",
            Self::Failed => "failed",
            Self::Truncated => "truncated",
            Self::Evicted => "evicted",
        }
    }
}
impl TryFrom<&str> for ResultStatus {
    type Error = String;
    fn try_from(value: &str) -> Result<Self, Self::Error> {
        match value {
            "running" => Ok(Self::Running),
            "cancelling" => Ok(Self::Cancelling),
            "completed" => Ok(Self::Completed),
            "cancelled" => Ok(Self::Cancelled),
            "timedOut" => Ok(Self::TimedOut),
            "failed" => Ok(Self::Failed),
            "truncated" => Ok(Self::Truncated),
            "evicted" => Ok(Self::Evicted),
            _ => Err("Invalid result status.".into()),
        }
    }
}
impl From<super::model::QueryStatus> for ResultStatus {
    fn from(value: super::model::QueryStatus) -> Self {
        use super::model::QueryStatus;
        match value {
            QueryStatus::Completed => Self::Completed,
            QueryStatus::Cancelled => Self::Cancelled,
            QueryStatus::TimedOut => Self::TimedOut,
            QueryStatus::Truncated => Self::Truncated,
            QueryStatus::Failed => Self::Failed,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum CellEncoding {
    Utf8,
    Hex,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct ColumnDescriptor {
    pub name: String,
    pub native_type: String,
    pub native_type_id: Option<u32>,
    pub type_modifier: Option<i32>,
    // PostgreSQL RowDescription does not report nullability.
    pub nullable: Option<bool>,
    pub representation: String,
}
impl ColumnDescriptor {
    fn bytes(&self) -> usize {
        std::mem::size_of::<Self>()
            + self.name.capacity()
            + self.native_type.capacity()
            + self.representation.capacity()
    }
}
/// One owned cell, for tests that build rows by hand. The decoders write
/// straight into a `RowBuilder` instead, so no cell allocates on its own.
#[cfg(test)]
#[derive(Debug, PartialEq)]
pub enum Cell {
    Null,
    Text(String),
    Binary(Vec<u8>),
}
/// A retained cell, read back out of its row. Text is the UTF-8 it was stored
/// as; only whole characters are ever sliced from it.
enum Value<'a> {
    Null,
    Text(&'a [u8]),
    Binary(&'a [u8]),
}
impl Value<'_> {
    fn raw(&self) -> &[u8] {
        match self {
            Self::Null => &[],
            Self::Text(b) | Self::Binary(b) => b,
        }
    }
}
/// Where a cell's kind sits in its row word; the rest is where the cell ends.
const KIND_SHIFT: u32 = 30;
const END_MASK: u32 = (1 << KIND_SHIFT) - 1;
const TEXT: u32 = 0;
const BINARY: u32 = 1;
const NULL: u32 = 2;
/// A row being decoded. The decoders write each cell straight into it, and it
/// is reused from row to row, so decoding allocates nothing per cell and the
/// stored row is one exact-size copy.
#[derive(Default)]
pub struct RowBuilder {
    words: Vec<u32>,
    data: Vec<u8>,
}
impl RowBuilder {
    pub fn clear(&mut self) {
        self.words.clear();
        self.data.clear();
    }
    pub fn len(&self) -> usize {
        self.words.len()
    }
    fn end(&mut self, kind: u32) {
        // An end past 30 bits is caught when the row is packed.
        let end = self.data.len().min(END_MASK as usize + 1) as u32;
        self.words.push(end | kind << KIND_SHIFT);
    }
    pub fn null(&mut self) {
        self.end(NULL);
    }
    pub fn text(&mut self, text: &str) {
        self.data.extend_from_slice(text.as_bytes());
        self.end(TEXT);
    }
    pub fn binary(&mut self, bytes: &[u8]) {
        self.data.extend_from_slice(bytes);
        self.end(BINARY);
    }
    /// A text cell written in place, such as a formatted number. What `write`
    /// appends must be UTF-8; the formatting machinery only ever produces it.
    pub fn text_with(&mut self, write: impl FnOnce(&mut Vec<u8>)) {
        write(&mut self.data);
        self.end(TEXT);
    }
    /// `None` when the cells cannot be addressed by 30-bit offsets; the byte
    /// limit refuses a row that size long before that.
    fn pack(&self) -> Option<Row> {
        if self.data.len() > END_MASK as usize {
            return None;
        }
        let mut bytes = Vec::with_capacity(self.words.len() * 4 + self.data.len());
        for word in &self.words {
            bytes.extend_from_slice(&word.to_le_bytes());
        }
        bytes.extend_from_slice(&self.data);
        Some(Row(bytes.into_boxed_slice()))
    }
    /// The cells as owned values, for tests that read back what was decoded.
    #[cfg(test)]
    pub fn cells(&self) -> Vec<Cell> {
        let row = self.pack().unwrap();
        (0..self.len())
            .map(|column| match row.get(column, self.len()).unwrap() {
                Value::Null => Cell::Null,
                Value::Text(t) => Cell::Text(text(t)),
                Value::Binary(b) => Cell::Binary(b.to_vec()),
            })
            .collect()
    }
}
/// One retained row in one allocation: a little-endian `u32` per cell, holding
/// its kind and where its bytes end, then every cell's bytes back to back.
/// A cell used to be a 32-byte enum plus an allocation of its own, so a small
/// integer cost ~48 bytes to hold three, and a wide table spent its byte budget
/// on bookkeeping rather than on rows.
struct Row(Box<[u8]>);
impl Row {
    /// The row's allocation, rounded to the allocator's 16-byte quantum.
    fn allocation(&self) -> usize {
        self.0.len().next_multiple_of(16)
    }
    fn word(&self, column: usize) -> u32 {
        u32::from_le_bytes(self.0[column * 4..column * 4 + 4].try_into().unwrap())
    }
    /// Cell `column` of a row of `columns` cells.
    fn get(&self, column: usize, columns: usize) -> Option<Value<'_>> {
        if column >= columns {
            return None;
        }
        let word = self.word(column);
        let start = if column == 0 {
            0
        } else {
            (self.word(column - 1) & END_MASK) as usize
        };
        let bytes = &self.0[columns * 4 + start..columns * 4 + (word & END_MASK) as usize];
        Some(match word >> KIND_SHIFT {
            TEXT => Value::Text(bytes),
            BINARY => Value::Binary(bytes),
            _ => Value::Null,
        })
    }
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct SetDescriptor {
    pub columns: Vec<ColumnDescriptor>,
    pub row_count: usize,
    pub row_versions: bool,
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct ResultDescriptor {
    pub result_id: String,
    pub status: ResultStatus,
    pub sets: Vec<SetDescriptor>,
    pub rows_retained: usize,
    pub retained_bytes: usize,
    pub limit_reason: Option<String>,
    pub table_node_id: Option<String>,
}
/// Small, value-free snapshot for frequent updates while rows are arriving.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct ResultProgress {
    pub result_id: String,
    pub status: ResultStatus,
    pub row_counts: Vec<usize>,
    pub rows_retained: usize,
    pub retained_bytes: usize,
    pub limit_reason: Option<String>,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct RowVersion {
    pub table_oid: String,
    pub xmin: String,
    pub ctid: String,
}
impl RowVersion {
    pub fn valid(&self) -> bool {
        fn xid(raw: &str) -> bool {
            !raw.is_empty()
                && raw.len() <= 10
                && raw.bytes().all(|b| b.is_ascii_digit())
                && raw.parse::<u32>().is_ok()
        }
        xid(&self.table_oid)
            && self.table_oid != "0"
            && xid(&self.xmin)
            && self.ctid.len() <= 32
            && self.ctid.starts_with('(')
            && self.ctid.ends_with(')')
            && self.ctid[1..self.ctid.len() - 1]
                .split_once(',')
                .is_some_and(|(block, offset)| xid(block) && offset.parse::<u16>().is_ok())
    }
    fn bytes(&self) -> usize {
        self.table_oid.capacity() + self.xmin.capacity() + self.ctid.capacity()
    }
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct ViewCell {
    pub text: String,
    pub is_null: bool,
    pub truncated: bool,
    pub encoding: CellEncoding,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct Viewport {
    pub row_start: usize,
    pub column_start: usize,
    pub rows: Vec<Vec<ViewCell>>,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct ExactCell {
    pub data: String,
    pub encoding: CellEncoding,
    pub is_null: bool,
    pub offset: usize,
    pub next_offset: usize,
    pub total_bytes: usize,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct CopyCell {
    pub data: String,
    pub is_null: bool,
    pub encoding: CellEncoding,
}
/// A cell holding the text searched for, and where it stands among all of
/// them: the grid's find bar says `3 of 17`.
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct FoundCell {
    pub row: usize,
    pub column: usize,
    /// One-based position of this match in row-major order.
    pub index: usize,
    pub matches: usize,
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
struct ResultSet {
    columns: Box<[ColumnDescriptor]>,
    // Only the running query writes this vector. Completed searches borrow
    // its immutable allocation without holding the store's global mutex.
    rows: Arc<Vec<Row>>,
    versions: Option<Vec<Option<RowVersion>>>,
    order: Option<Arc<Vec<u32>>>,
}
impl ResultSet {
    fn cell(&self, row: usize, column: usize) -> Option<Value<'_>> {
        self.row_at(row)?.get(column, self.columns.len())
    }

    fn source_row(&self, row: usize) -> Option<usize> {
        match &self.order {
            Some(order) => order.get(row).map(|&row| row as usize),
            None => Some(row),
        }
    }

    fn row_at(&self, row: usize) -> Option<&Row> {
        self.rows.get(self.source_row(row)?)
    }

    fn version_at(&self, row: usize) -> Option<&RowVersion> {
        self.versions.as_ref()?.get(self.source_row(row)?)?.as_ref()
    }
}
struct StoredResult {
    searchable: Arc<AtomicBool>,
    generation: u64,
    owner: String,
    id: String,
    status: String,
    sets: Vec<ResultSet>,
    bytes: usize,
    rows: usize,
    active: bool,
    touched: u64,
    limit_reason: Option<String>,
    table_node_id: Option<String>,
}
impl Drop for StoredResult {
    fn drop(&mut self) {
        self.searchable.store(false, Ordering::Release);
    }
}
#[derive(Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct ResultLimits {
    pub max_rows: usize,
    pub query_bytes: usize,
    pub global_bytes: usize,
}
pub struct ResultStore {
    entries: HashMap<String, StoredResult>,
    clock: u64,
    global_limit: usize,
    query_limit: usize,
    max_rows: usize,
}
impl Default for ResultStore {
    fn default() -> Self {
        Self {
            entries: HashMap::new(),
            clock: 0,
            global_limit: GLOBAL_BYTES,
            query_limit: QUERY_BYTES,
            max_rows: MAX_ROWS,
        }
    }
}
impl ResultStore {
    pub fn set_limits(&mut self, limits: ResultLimits) -> Result<(), String> {
        if limits.max_rows == 0
            || limits.max_rows > 1_000_000
            || limits.query_bytes < 1024
            || limits.query_bytes > QUERY_BYTES
            || limits.global_bytes < limits.query_bytes
            || limits.global_bytes > GLOBAL_BYTES
        {
            return Err("Invalid result limits: rows 1..1,000,000; query 1 KiB..64 MiB; global query budget..256 MiB.".into());
        }
        if self.total_bytes() > limits.global_bytes
            || self
                .entries
                .values()
                .any(|e| e.bytes > limits.query_bytes || e.rows > limits.max_rows)
        {
            return Err(
                "Release existing results before reducing limits below retained data.".into(),
            );
        }
        self.max_rows = limits.max_rows;
        self.query_limit = limits.query_bytes;
        self.global_limit = limits.global_bytes;
        Ok(())
    }

    pub fn begin(&mut self, owner: &str, id: &str) -> Result<(), String> {
        if self.entries.get(id).is_some_and(|e| e.owner != owner) {
            return Err("Query result identifier is already owned by another tab.".into());
        }
        let bytes = 512 + owner.len() + id.len() * 2;
        let evictable: usize = self
            .entries
            .values()
            .filter(|e| !e.active && e.status != "running" && e.status != "evicted")
            .map(|e| {
                e.bytes
                    .saturating_sub(512 + e.owner.capacity() + e.id.capacity() * 2)
            })
            .sum();
        if bytes > self.query_limit
            || self
                .total_bytes()
                .saturating_sub(evictable)
                .saturating_add(bytes)
                > self.global_limit
        {
            return Err(
                "Global result budget cannot fit another result; release an existing result."
                    .into(),
            );
        }
        self.clock += 1;
        while self.total_bytes() + bytes > self.global_limit {
            let key = self
                .entries
                .iter()
                .filter(|(_, e)| !e.active && e.status != "running" && e.status != "evicted")
                .min_by_key(|(_, e)| e.touched)
                .map(|(key, _)| key.clone())
                .unwrap();
            let e = self.entries.get_mut(&key).unwrap();
            e.searchable.store(false, Ordering::Release);
            e.sets = Vec::new();
            e.rows = 0;
            e.bytes = 512 + e.owner.capacity() + e.id.capacity() * 2;
            e.status = "evicted".into();
        }
        self.entries.insert(
            id.into(),
            StoredResult {
                searchable: Arc::new(AtomicBool::new(true)),
                generation: self.clock,
                owner: owner.into(),
                id: id.into(),
                status: "running".into(),
                sets: Vec::new(),
                bytes,
                rows: 0,
                active: true,
                touched: self.clock,
                limit_reason: None,
                table_node_id: None,
            },
        );
        Ok(())
    }

    pub fn total_bytes(&self) -> usize {
        self.entries.values().map(|v| v.bytes).sum()
    }
    pub fn contains(&self, id: &str) -> bool {
        self.entries.contains_key(id)
    }
    fn allow(&mut self, id: &str, bytes: usize) -> bool {
        let Some(entry) = self.entries.get(id) else {
            return false;
        };
        if entry.limit_reason.is_some() || entry.status != "running" {
            return false;
        }
        if entry.bytes.saturating_add(bytes) > self.query_limit {
            self.entries.get_mut(id).unwrap().limit_reason =
                Some("Decoded result reached its configured byte limit.".into());
            return false;
        }
        while self.total_bytes().saturating_add(bytes) > self.global_limit {
            let victim = self
                .entries
                .iter()
                .filter(|(key, v)| {
                    key.as_str() != id
                        && !v.active
                        && v.status != "running"
                        && v.status != "evicted"
                })
                .min_by_key(|(_, v)| v.touched)
                .map(|(key, _)| key.clone());
            let Some(victim) = victim else {
                self.entries.get_mut(id).unwrap().limit_reason = Some(
                    "Global result memory budget reached; active results were preserved.".into(),
                );
                return false;
            };
            let entry = self.entries.get_mut(&victim).unwrap();
            entry.searchable.store(false, Ordering::Release);
            entry.sets = Vec::new();
            entry.rows = 0;
            entry.bytes = 512 + entry.owner.capacity() + entry.id.capacity() * 2;
            entry.status = "evicted".into();
        }
        true
    }
    pub fn columns(&mut self, id: &str, columns: Vec<ColumnDescriptor>) -> bool {
        let Some(entry) = self.entries.get(id) else {
            return false;
        };
        let count: usize = entry.sets.iter().map(|s| s.columns.len()).sum();
        if entry.sets.len() >= MAX_SETS
            || columns.len() > MAX_COLUMNS
            || count + columns.len() > MAX_COLUMNS
            || columns
                .iter()
                .any(|c| c.name.len() > 4096 || c.native_type.len() > 4096)
        {
            self.entries.get_mut(id).unwrap().limit_reason =
                Some("Result metadata safety limit reached.".into());
            return false;
        }
        let bytes = columns.iter().map(ColumnDescriptor::bytes).sum::<usize>()
            + (std::mem::size_of::<Vec<Row>>() + 2 * std::mem::size_of::<usize>())
                .next_multiple_of(16)
            + if entry.sets.len() == entry.sets.capacity() {
                entry.sets.capacity().max(4) * std::mem::size_of::<ResultSet>()
            } else {
                0
            };
        if !self.allow(id, bytes) {
            return false;
        }
        let e = self.entries.get_mut(id).unwrap();
        e.bytes += bytes;
        // Track row pointer capacity explicitly during row insertion.
        e.sets.push(ResultSet {
            columns: columns.into_boxed_slice(),
            rows: Arc::new(Vec::new()),
            versions: None,
            order: None,
        });
        true
    }
    pub fn columns_versioned(
        &mut self,
        id: &str,
        columns: Vec<ColumnDescriptor>,
        node_id: &str,
    ) -> bool {
        if node_id.len() > 1024 || !self.columns(id, columns) || !self.allow(id, node_id.len()) {
            return false;
        }
        let e = self.entries.get_mut(id).unwrap();
        e.bytes += node_id.len();
        e.table_node_id = Some(node_id.into());
        e.sets.last_mut().unwrap().versions = Some(Vec::new());
        true
    }
    /// Retain one decoded row. False once the result stops taking rows.
    pub fn push_row(&mut self, id: &str, row: &RowBuilder) -> bool {
        self.push_row_inner(id, row, None)
    }
    pub fn push_row_versioned(
        &mut self,
        id: &str,
        row: &RowBuilder,
        version: Option<RowVersion>,
    ) -> bool {
        self.push_row_inner(id, row, Some(version))
    }
    fn push_row_inner(
        &mut self,
        id: &str,
        row: &RowBuilder,
        version: Option<Option<RowVersion>>,
    ) -> bool {
        let Some(e) = self.entries.get(id) else {
            return false;
        };
        let Some(set) = e.sets.last() else {
            return false;
        };
        if row.len() != set.columns.len() {
            return false;
        }
        if set.versions.is_some() != version.is_some() {
            return false;
        }
        if e.rows >= self.max_rows {
            self.entries.get_mut(id).unwrap().limit_reason =
                Some("Result reached its configured row limit.".into());
            return false;
        }
        // The vector's slots are charged when it grows, so a row is charged
        // for its allocation alone.
        let growth = if set.rows.len() == set.rows.capacity() {
            set.rows.capacity().max(4) * std::mem::size_of::<Row>()
        } else {
            0
        };
        let Some(packed) = row.pack() else {
            self.limit(id, "Decoded result reached its configured byte limit.");
            return false;
        };
        let version_growth = if let Some(versions) = &set.versions {
            if versions.len() == versions.capacity() {
                versions.capacity().max(4) * std::mem::size_of::<Option<RowVersion>>()
            } else {
                0
            }
        } else {
            0
        };
        let version_bytes = version
            .as_ref()
            .and_then(|value| value.as_ref())
            .map_or(0, RowVersion::bytes);
        let bytes = packed.allocation() + growth + version_growth + version_bytes;
        if !self.allow(id, bytes) {
            return false;
        }
        let e = self.entries.get_mut(id).unwrap();
        e.bytes += bytes;
        e.rows += 1;
        let set = e.sets.last_mut().unwrap();
        // Search snapshots are handed out only after finish(), and allow()
        // refuses appends afterwards. Running results always have one owner.
        Arc::get_mut(&mut set.rows)
            .expect("running rows have a single owner")
            .push(packed);
        if let (Some(versions), Some(version)) = (&mut set.versions, version) {
            versions.push(version.filter(RowVersion::valid));
        }
        true
    }
    pub fn row_version(
        &mut self,
        id: &str,
        owner: &str,
        node_id: &str,
        row: usize,
    ) -> Result<Option<RowVersion>, String> {
        let e = self.get(id)?;
        if e.status != "completed" {
            return Err("Only a completed table result can be edited.".into());
        }
        if e.owner != owner || e.table_node_id.as_deref() != Some(node_id) {
            return Err("This row version does not belong to the requested table tab.".into());
        }
        let set = e.sets.first().ok_or("Result has no table rows.")?;
        if row >= set.rows.len() {
            return Err("The row is no longer in this result.".into());
        }
        Ok(set.version_at(row).cloned())
    }
    /// `push_row` for a row built by hand.
    #[cfg(test)]
    pub fn row(&mut self, id: &str, cells: Vec<Cell>) -> bool {
        let mut row = RowBuilder::default();
        for cell in &cells {
            match cell {
                Cell::Null => row.null(),
                Cell::Text(t) => row.text(t),
                Cell::Binary(b) => row.binary(b),
            }
        }
        self.push_row(id, &row)
    }
    pub fn at_row_limit(&self, id: &str) -> bool {
        self.entries
            .get(id)
            .is_some_and(|e| e.rows >= self.max_rows)
    }
    pub fn limit(&mut self, id: &str, reason: &str) {
        if let Some(e) = self.entries.get_mut(id) {
            if e.limit_reason.is_none() {
                e.limit_reason = Some(reason.into());
            }
        }
    }
    pub fn finish(&mut self, id: &str, status: &str) {
        if let Some(e) = self.entries.get_mut(id) {
            e.status = status.into();
            e.active = false;
        }
    }
    pub fn close(&mut self, owner: &str) {
        self.entries.retain(|_, e| e.owner != owner);
    }
    pub fn release(&mut self, id: &str) -> Result<(), String> {
        if self.entries.get(id).is_some_and(|e| e.status == "running") {
            return Err("A running result cannot be released.".into());
        }
        self.entries.remove(id);
        Ok(())
    }
    pub fn set_active(&mut self, id: &str, active: bool) -> Result<(), String> {
        let e = self.entries.get_mut(id).ok_or("Result no longer exists.")?;
        e.active = active;
        Ok(())
    }
    pub fn descriptor(&self, id: &str) -> Result<ResultDescriptor, String> {
        let e = self.entries.get(id).ok_or("Result no longer exists.")?;
        Ok(ResultDescriptor {
            result_id: e.id.clone(),
            status: ResultStatus::try_from(e.status.as_str())?,
            sets: e
                .sets
                .iter()
                .map(|s| SetDescriptor {
                    columns: s.columns.to_vec(),
                    row_count: s.rows.len(),
                    row_versions: s.versions.as_ref().is_some_and(|versions| {
                        versions.len() == s.rows.len() && versions.iter().all(Option::is_some)
                    }),
                })
                .collect(),
            rows_retained: e.rows,
            retained_bytes: e.bytes,
            limit_reason: e.limit_reason.clone(),
            table_node_id: e.table_node_id.clone(),
        })
    }
    pub fn progress(&self, id: &str) -> Result<ResultProgress, String> {
        let e = self.entries.get(id).ok_or("Result no longer exists.")?;
        Ok(ResultProgress {
            result_id: e.id.clone(),
            status: ResultStatus::try_from(e.status.as_str())?,
            row_counts: e.sets.iter().map(|set| set.rows.len()).collect(),
            rows_retained: e.rows,
            retained_bytes: e.bytes,
            limit_reason: e.limit_reason.clone(),
        })
    }
    fn get(&mut self, id: &str) -> Result<&StoredResult, String> {
        self.clock += 1;
        let e = self
            .entries
            .get_mut(id)
            .ok_or("Result no longer exists. Rerun the query.")?;
        if e.status == "evicted" {
            return Err("Result data was evicted to keep memory bounded. Rerun the query.".into());
        }
        e.touched = self.clock;
        Ok(e)
    }
    pub fn copy_cell(
        &mut self,
        id: &str,
        set: usize,
        row: usize,
        column: usize,
    ) -> Result<ExactCell, String> {
        let e = self.get(id)?;
        let cell = e
            .sets
            .get(set)
            .and_then(|s| s.cell(row, column))
            .ok_or("Invalid cell coordinates.")?;
        let size = match cell {
            Value::Binary(b) => b.len().saturating_mul(2),
            _ => cell.raw().len(),
        };
        if size > 1024 * 1024 {
            return Err(
                "Exact copy is limited to 1 MiB. Export this result to CSV instead.".into(),
            );
        }
        let (data, encoding) = match cell {
            Value::Text(t) => (text(t), CellEncoding::Utf8),
            Value::Binary(b) => (hex(b), CellEncoding::Hex),
            Value::Null => (String::new(), CellEncoding::Utf8),
        };
        Ok(ExactCell {
            data,
            encoding,
            is_null: matches!(cell, Value::Null),
            offset: 0,
            next_offset: cell.raw().len(),
            total_bytes: cell.raw().len(),
        })
    }
    #[allow(clippy::too_many_arguments)]
    pub fn copy_range(
        &mut self,
        id: &str,
        set: usize,
        row_start: usize,
        row_end: usize,
        column_start: usize,
        column_end: usize,
    ) -> Result<Vec<Vec<CopyCell>>, String> {
        let e = self.get(id)?;
        let set = e.sets.get(set).ok_or("Invalid result set.")?;
        let rows = row_end
            .checked_sub(row_start)
            .ok_or("Invalid copy range.")?;
        let columns = column_end
            .checked_sub(column_start)
            .ok_or("Invalid copy range.")?;
        if rows == 0
            || columns == 0
            || rows.saturating_mul(columns) > 10_000
            || row_end > set.rows.len()
            || column_end > set.columns.len()
        {
            return Err("Select at most 10,000 retained cells to copy.".into());
        }
        let mut total_bytes = 0usize;
        let mut output = Vec::with_capacity(rows);
        for row in row_start..row_end {
            let mut values = Vec::with_capacity(columns);
            for column in column_start..column_end {
                let value = set.cell(row, column).ok_or("Invalid cell coordinates.")?;
                values.push(copy_value(value, &mut total_bytes)?);
            }
            output.push(values);
        }
        Ok(output)
    }
    /// The next cell, in row-major order from `start` (a cell index that may
    /// lie one past either end), whose text contains `term` ignoring case,
    /// wrapping round; `backward` looks the other way. NULL matches nothing;
    /// binary is searched as the hex the grid draws. Every retained cell is
    /// read, which is what the total needs anyway.
    // Keep the original scanner only as an oracle for navigation parity tests.
    #[cfg(test)]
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
    pub fn export_generation(&mut self, id: &str) -> Result<u64, String> {
        let e = self.get(id)?;
        if e.status == "running" {
            return Err("Wait for the query to finish before exporting.".into());
        }
        Ok(e.generation)
    }
    pub fn check_export(&mut self, id: &str, generation: u64) -> Result<(), String> {
        if self.export_generation(id)? != generation {
            return Err("Result was replaced during export.".into());
        }
        Ok(())
    }
    pub fn viewport(
        &mut self,
        id: &str,
        set: usize,
        row_start: usize,
        row_count: usize,
        column_start: usize,
        column_count: usize,
    ) -> Result<Viewport, String> {
        if row_count > 200 || column_count > 64 || row_count.saturating_mul(column_count) > 2048 {
            return Err("Viewport exceeds the 200 row, 64 column or 2048 cell limit.".into());
        }
        let e = self.get(id)?;
        let set = e.sets.get(set).ok_or("Invalid result set.")?;
        if row_start > set.rows.len() || column_start > set.columns.len() {
            return Err("Invalid viewport range.".into());
        }
        // Allocate fairly across the actual rectangle so read-ahead rows cannot
        // exhaust the budget before the visible rows receive their previews.
        let cells = row_count.min(set.rows.len() - row_start)
            * column_count.min(set.columns.len() - column_start);
        let cell_limit = (256 * 1024 / cells.max(1)).min(1024);
        let width = set.columns.len();
        let column_end = column_start.saturating_add(column_count).min(width);
        let rows = (row_start..row_start.saturating_add(row_count).min(set.rows.len()))
            .filter_map(|row| set.row_at(row))
            .map(|row| {
                (column_start..column_end)
                    .filter_map(|column| row.get(column, width))
                    .map(|cell| {
                        let limit = cell_limit;
                        let (preview, encoding) = match cell {
                            Value::Null => (String::new(), CellEncoding::Utf8),
                            Value::Text(s) => (
                                text(&s[..utf8_end(s, limit.min(s.len()))]),
                                CellEncoding::Utf8,
                            ),
                            Value::Binary(b) => {
                                (hex(&b[..(limit / 2).min(b.len())]), CellEncoding::Hex)
                            }
                        };
                        let truncated = match cell {
                            Value::Binary(b) => preview.len() / 2 < b.len(),
                            _ => preview.len() < cell.raw().len(),
                        };
                        ViewCell {
                            text: preview,
                            is_null: matches!(cell, Value::Null),
                            truncated,
                            encoding,
                        }
                    })
                    .collect()
            })
            .collect();
        Ok(Viewport {
            row_start,
            column_start,
            rows,
        })
    }
    #[allow(clippy::too_many_arguments)]
    pub fn cell(
        &mut self,
        id: &str,
        set: usize,
        row: usize,
        column: usize,
        offset: usize,
        max_bytes: usize,
    ) -> Result<ExactCell, String> {
        if max_bytes == 0 || max_bytes > 65536 {
            return Err("Exact cell reads require 1 to 65,536 bytes.".into());
        }
        let e = self.get(id)?;
        let cell = e
            .sets
            .get(set)
            .and_then(|s| s.cell(row, column))
            .ok_or("Invalid cell coordinates.")?;
        let raw = cell.raw();
        if offset > raw.len() {
            return Err("Invalid cell byte offset.".into());
        }
        let mut end = offset.saturating_add(max_bytes).min(raw.len());
        let (data, encoding) = match cell {
            Value::Text(s) => {
                if !is_char_boundary(s, offset) {
                    return Err("Offset must be a UTF-8 boundary.".into());
                }
                end = utf8_end(s, end);
                if end == offset && end < raw.len() {
                    return Err("Read size is smaller than the next UTF-8 character.".into());
                }
                (text(&s[offset..end]), CellEncoding::Utf8)
            }
            Value::Binary(_) => (hex(&raw[offset..end]), CellEncoding::Hex),
            Value::Null => (String::new(), CellEncoding::Utf8),
        };
        Ok(ExactCell {
            data,
            encoding,
            is_null: matches!(cell, Value::Null),
            offset,
            next_offset: end,
            total_bytes: raw.len(),
        })
    }
}
/// `str::is_char_boundary` for bytes known to be UTF-8.
fn is_char_boundary(bytes: &[u8], at: usize) -> bool {
    at == bytes.len() || bytes.get(at).is_some_and(|b| (*b as i8) >= -0x40)
}
fn utf8_end(bytes: &[u8], mut end: usize) -> usize {
    while !is_char_boundary(bytes, end) {
        end -= 1;
    }
    end
}
fn copy_value(value: Value<'_>, total_bytes: &mut usize) -> Result<CopyCell, String> {
    const LIMIT: usize = 1024 * 1024;
    const ERROR: &str = "Copy is limited to 1 MiB of exact values. Export this result instead.";
    let minimum_bytes = match value {
        Value::Binary(bytes) => bytes.len().saturating_mul(2),
        _ => value.raw().len(),
    };
    if minimum_bytes > LIMIT.saturating_sub(*total_bytes) {
        return Err(ERROR.into());
    }
    let (data, is_null, encoding) = match value {
        Value::Text(bytes) => (text(bytes), false, CellEncoding::Utf8),
        Value::Binary(bytes) => (hex(bytes), false, CellEncoding::Hex),
        Value::Null => (String::new(), true, CellEncoding::Utf8),
    };
    *total_bytes = total_bytes.saturating_add(data.len());
    if *total_bytes > LIMIT {
        return Err(ERROR.into());
    }
    Ok(CopyCell {
        data,
        is_null,
        encoding,
    })
}
/// Stored text, cut only at character boundaries, is valid UTF-8, so this is
/// a copy; a lossy conversion keeps a broken invariant from becoming a panic.
fn text(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).into_owned()
}
fn hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        out.push(DIGITS[(b >> 4) as usize] as char);
        out.push(DIGITS[(b & 15) as usize] as char);
    }
    out
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn progress_during_streaming_has_counts_without_column_metadata_or_cells() {
        let mut store = ResultStore::default();
        store.begin("tab", "query").unwrap();
        assert_eq!(
            store.progress("query").unwrap().row_counts,
            Vec::<usize>::new()
        );
        let mut named = column();
        named.name = "very_private_column_name".into();
        assert!(store.columns("query", vec![named]));
        assert!(store.row("query", vec![Cell::Text("secret cell value".into())]));
        let progress = store.progress("query").unwrap();
        assert_eq!(progress.status, ResultStatus::Running);
        assert_eq!(progress.row_counts, vec![1]);
        assert_eq!(progress.rows_retained, 1);
        let payload = serde_json::to_string(&progress).unwrap();
        assert!(payload.len() < 256);
        assert!(!payload.contains("very_private_column_name"));
        assert!(!payload.contains("secret cell value"));
        store.finish("query", "failed");
        assert_eq!(
            store.progress("query").unwrap().status,
            ResultStatus::Failed
        );
    }
    #[test]
    fn unknown_result_status_never_crosses_the_ipc_boundary() {
        let mut store = ResultStore::default();
        store.begin("tab", "result").unwrap();
        store.finish("result", "unknown-status");
        assert!(store.descriptor("result").is_err());
        assert!(store.progress("result").is_err());
    }
    #[test]
    fn table_versions_are_bound_to_result_owner_source_and_lifetime() {
        let mut store = ResultStore::default();
        store.begin("sql-1", "page-1").unwrap();
        assert!(store.columns_versioned(
            "page-1",
            vec![column()],
            "t\u{1f}db\u{1f}public\u{1f}orders"
        ));
        let mut row = RowBuilder::default();
        row.text("visible");
        let version = RowVersion {
            table_oid: "16384".into(),
            xmin: "9".into(),
            ctid: "(0,1)".into(),
        };
        assert!(store.push_row_versioned("page-1", &row, Some(version.clone())));
        store.finish("page-1", "completed");
        assert_eq!(store.descriptor("page-1").unwrap().sets[0].columns.len(), 1);
        assert_eq!(store.copy_cell("page-1", 0, 0, 0).unwrap().data, "visible");
        assert_eq!(
            store
                .row_version("page-1", "sql-1", "t\u{1f}db\u{1f}public\u{1f}orders", 0)
                .unwrap(),
            Some(version)
        );
        assert!(store
            .row_version("page-1", "sql-2", "t\u{1f}db\u{1f}public\u{1f}orders", 0)
            .is_err());
        assert!(store
            .row_version("page-1", "sql-1", "t\u{1f}db\u{1f}public\u{1f}other", 0)
            .is_err());
        store.release("page-1").unwrap();
        assert!(store
            .row_version("page-1", "sql-1", "t\u{1f}db\u{1f}public\u{1f}orders", 0)
            .is_err());
    }
    #[test]
    fn cancelled_table_result_never_issues_edit_versions() {
        let mut store = ResultStore::default();
        store.begin("sql-1", "page").unwrap();
        assert!(store.columns_versioned(
            "page",
            vec![column()],
            "t\u{1f}db\u{1f}public\u{1f}orders"
        ));
        let mut row = RowBuilder::default();
        row.text("visible");
        assert!(store.push_row_versioned(
            "page",
            &row,
            Some(RowVersion {
                table_oid: "16384".into(),
                xmin: "8".into(),
                ctid: "(0,1)".into()
            })
        ));
        store.finish("page", "cancelled");
        assert!(store
            .row_version("page", "sql-1", "t\u{1f}db\u{1f}public\u{1f}orders", 0)
            .is_err());
    }
    #[test]
    fn evicted_table_result_releases_visible_rows_and_versions_together() {
        let mut store = ResultStore {
            global_limit: 4096,
            query_limit: 4096,
            ..Default::default()
        };
        let node = "t\u{1f}db\u{1f}public\u{1f}orders";
        store.begin("one", "old").unwrap();
        assert!(store.columns_versioned("old", vec![column()], node));
        let mut row = RowBuilder::default();
        row.text(&"x".repeat(1600));
        assert!(store.push_row_versioned(
            "old",
            &row,
            Some(RowVersion {
                table_oid: "16384".into(),
                xmin: "8".into(),
                ctid: "(0,1)".into()
            })
        ));
        store.finish("old", "completed");
        store.set_active("old", false).unwrap();
        store.begin("two", "new").unwrap();
        assert!(store.columns("new", vec![column()]));
        assert!(store.row("new", vec![Cell::Text("y".repeat(1600))]));
        let old = store.descriptor("old").unwrap();
        assert_eq!(old.status, ResultStatus::Evicted);
        assert!(old.sets.is_empty());
        assert!(store.row_version("old", "one", node, 0).is_err());
        assert!(store.total_bytes() <= 4096);
    }
    fn column() -> ColumnDescriptor {
        ColumnDescriptor {
            name: "exact".into(),
            native_type: "UInt64".into(),
            native_type_id: None,
            type_modifier: None,
            nullable: Some(false),
            representation: "textOrBinary".into(),
        }
    }
    #[test]
    fn retains_exact_values_and_null_separately_with_bounded_reads() {
        let mut store = ResultStore::default();
        store.begin("tab", "query").unwrap();
        assert!(store.columns("query", vec![column()]));
        for cell in [
            Cell::Text("18446744073709551615".into()),
            Cell::Null,
            Cell::Text(String::new()),
        ] {
            assert!(store.row("query", vec![cell]));
        }
        let view = store.viewport("query", 0, 0, 3, 0, 1).unwrap();
        assert_eq!(view.rows[0][0].text, "18446744073709551615");
        assert!(view.rows[1][0].is_null);
        assert!(!view.rows[2][0].is_null);
        assert!(store.viewport("query", 0, 0, 201, 0, 1).is_err());
        assert!(store.viewport("query", 0, 0, 1, 0, 65).is_err());
        let exact = store.cell("query", 0, 0, 0, 0, 8).unwrap();
        assert_eq!(exact.data, "18446744");
        assert_eq!(exact.total_bytes, 20);
        assert!(store.cell("query", 0, 0, 0, 0, 65537).is_err());
    }
    #[test]
    fn find_walks_cells_in_row_major_order_ignoring_case_and_wraps() {
        let mut store = ResultStore::default();
        store.begin("tab", "q").unwrap();
        assert!(store.columns("q", vec![column(), column()]));
        for (left, right) in [
            (Cell::Text("Alpha".into()), Cell::Null),
            (Cell::Text("beta".into()), Cell::Text("ALPHABET".into())),
            (Cell::Binary(vec![0xab, 0xcd]), Cell::Text("Straße".into())),
        ] {
            assert!(store.row("q", vec![left, right]));
        }
        let at = |store: &mut ResultStore, term: &str, start: i64, backward: bool| {
            store
                .find("q", 0, term, start, backward)
                .unwrap()
                .map(|found| (found.row, found.column, found.index, found.matches))
        };
        assert_eq!(at(&mut store, "alpha", 0, false), Some((0, 0, 1, 2)));
        assert_eq!(at(&mut store, "alpha", 1, false), Some((1, 1, 2, 2)));
        // Past the last match it starts over; backward from the first, the end.
        assert_eq!(at(&mut store, "alpha", 4, false), Some((0, 0, 1, 2)));
        assert_eq!(at(&mut store, "alpha", -1, true), Some((1, 1, 2, 2)));
        assert_eq!(at(&mut store, "alpha", 2, true), Some((0, 0, 1, 2)));
        // NULL is not the text "null"; binary is searched as drawn, in hex.
        assert_eq!(at(&mut store, "null", 0, false), None);
        assert_eq!(at(&mut store, "BCD", 0, false), Some((2, 0, 1, 1)));
        // A needle outside ASCII is folded as Unicode.
        assert_eq!(at(&mut store, "STRASSE", 0, false), None);
        assert_eq!(at(&mut store, "STRAßE", 0, false), Some((2, 1, 1, 1)));
        assert!(store.find("q", 0, "", 0, false).is_err());
        assert!(store.find("q", 1, "a", 0, false).is_err());
    }
    #[test]
    fn accounting_eviction_retention_and_cleanup() {
        let mut store = ResultStore {
            global_limit: 4096,
            query_limit: 4096,
            ..Default::default()
        };
        store.begin("one", "a").unwrap();
        store.columns("a", vec![column()]);
        assert!(store.row("a", vec![Cell::Text("x".repeat(1600))]));
        store.finish("a", "completed");
        store.set_active("a", false).unwrap();
        store.begin("two", "b").unwrap();
        store.columns("b", vec![column()]);
        assert!(store.row("b", vec![Cell::Text("y".repeat(1600))]));
        assert_eq!(store.descriptor("a").unwrap().status, ResultStatus::Evicted);
        assert!(store.total_bytes() <= 4096);
        store.begin("two", "c").unwrap();
        assert!(store.descriptor("b").is_ok());
        store.close("one");
        store.close("two");
        assert_eq!(store.total_bytes(), 0);
    }
    #[test]
    fn a_new_submission_does_not_delete_previous_results_from_its_tab() {
        let mut store = ResultStore::default();
        store.begin("tab", "first").unwrap();
        store.columns("first", vec![column()]);
        store.row("first", vec![Cell::Text("one".into())]);
        store.finish("first", "completed");
        store.begin("tab", "second").unwrap();
        assert_eq!(store.descriptor("first").unwrap().sets[0].row_count, 1);
        store.close("tab");
        assert!(store.descriptor("first").is_err());
        assert!(store.descriptor("second").is_err());
    }
    #[test]
    fn decoded_overhead_and_active_results_enforce_limits() {
        let mut store = ResultStore {
            global_limit: 4096,
            query_limit: 2048,
            ..Default::default()
        };
        store.begin("t", "q").unwrap();
        store.columns("q", vec![column()]);
        let mut count = 0;
        while store.row("q", vec![Cell::Null]) {
            count += 1;
            assert!(count < 100);
        }
        assert!(store.total_bytes() <= 2048);
        assert!(store.descriptor("q").unwrap().limit_reason.is_some());
    }
}

#[cfg(test)]
mod regression_tests {
    use super::*;
    #[test]
    fn empty_results_are_budgeted_and_duplicate_ids_cannot_replace_another_owner() {
        let mut s = ResultStore {
            global_limit: 1024,
            query_limit: 1024,
            ..Default::default()
        };
        s.begin("one", "a").unwrap();
        assert!(s.begin("two", "b").is_err());
        assert!(s.total_bytes() <= 1024);
        assert!(s.begin("two", "a").is_err());
        assert!(s.descriptor("a").is_ok());
    }
}

#[cfg(test)]
mod boundary_tests {
    use super::*;
    fn col() -> ColumnDescriptor {
        ColumnDescriptor {
            name: "v".into(),
            native_type: "String".into(),
            native_type_id: None,
            type_modifier: None,
            nullable: None,
            representation: "textOrBinary".into(),
        }
    }
    #[test]
    fn two_dimensional_reads_handle_wide_results_and_utf8_binary_exact_cells() {
        let mut store = ResultStore::default();
        store.begin("t", "q").unwrap();
        assert!(store.columns("q", vec![col(); 1000]));
        assert!(store.row(
            "q",
            (0..1000)
                .map(|i| if i == 999 {
                    Cell::Text("🙂".repeat(400))
                } else if i == 998 {
                    Cell::Binary(vec![0, 255, 128, 1])
                } else {
                    Cell::Text(i.to_string())
                })
                .collect()
        ));
        let view = store.viewport("q", 0, 0, 1, 950, 50).unwrap();
        assert_eq!(view.rows[0].len(), 50);
        assert_eq!(view.rows[0][0].text, "950");
        assert!(view.rows[0][49].truncated);
        assert_eq!(view.rows[0][49].text.len(), 1024);
        let cell = store.cell("q", 0, 0, 999, 1024, 65536).unwrap();
        assert_eq!(cell.data.len(), 576);
        assert_eq!(cell.total_bytes, 1600);
        assert_eq!(cell.next_offset, 1600);
        assert!(store.cell("q", 0, 0, 999, 1, 8).is_err());
        let cell = store.cell("q", 0, 0, 998, 1, 2).unwrap();
        assert_eq!(cell.encoding, CellEncoding::Hex);
        assert_eq!(cell.data, "ff80");
        assert_eq!(cell.next_offset, 3);
    }
    #[test]
    fn active_completed_result_is_preserved_and_runtime_limits_validate() {
        let mut store = ResultStore {
            global_limit: 4096,
            query_limit: 4096,
            ..Default::default()
        };
        store.begin("one", "a").unwrap();
        store.columns("a", vec![col()]);
        assert!(store.row("a", vec![Cell::Text("x".repeat(1600))]));
        store.finish("a", "completed");
        store.set_active("a", true).unwrap();
        store.begin("two", "b").unwrap();
        store.columns("b", vec![col()]);
        assert!(!store.row("b", vec![Cell::Text("y".repeat(1600))]));
        assert_eq!(
            store.descriptor("a").unwrap().status,
            ResultStatus::Completed
        );
        assert!(store
            .set_limits(ResultLimits {
                max_rows: 0,
                query_bytes: 1024,
                global_bytes: 1024
            })
            .is_err());
        assert!(store
            .set_limits(ResultLimits {
                max_rows: 1,
                query_bytes: 1024,
                global_bytes: 1024
            })
            .is_err());
        assert!(store.release("b").is_err());
        store.finish("b", "truncated");
        store.release("b").unwrap();
        assert!(store.descriptor("b").is_err());
    }
}

#[cfg(test)]
mod export_tests {
    use super::*;
    #[test]
    fn range_copy_keeps_exact_cells_and_rejects_oversized_or_invalid_rectangles() {
        let mut store = ResultStore::default();
        store.begin("t", "q").unwrap();
        store.columns(
            "q",
            vec![
                ColumnDescriptor {
                    name: "v".into(),
                    native_type: "text".into(),
                    native_type_id: None,
                    type_modifier: None,
                    nullable: None,
                    representation: "textOrBinary".into(),
                };
                3
            ],
        );
        store.row(
            "q",
            vec![
                Cell::Text("🙂".repeat(300)),
                Cell::Null,
                Cell::Binary(vec![0, 255]),
            ],
        );
        store.finish("q", "completed");
        let rows = store.copy_range("q", 0, 0, 1, 0, 3).unwrap();
        assert_eq!(rows[0][0].data, "🙂".repeat(300));
        assert!(rows[0][1].is_null);
        assert_eq!(
            (rows[0][2].data.as_str(), rows[0][2].encoding),
            ("00ff", CellEncoding::Hex)
        );
        assert!(store.copy_range("q", 0, 0, 2, 0, 3).is_err());
        assert!(store.copy_range("q", 0, 0, 0, 0, 3).is_err());
        assert!(store.copy_range("q", 0, 0, 1, 2, 1).is_err());
        assert!(store.copy_range("q", 0, 0, 100_000, 0, 3).is_err());
        store.begin("t", "large").unwrap();
        store.columns(
            "large",
            vec![ColumnDescriptor {
                name: "v".into(),
                native_type: "text".into(),
                native_type_id: None,
                type_modifier: None,
                nullable: None,
                representation: "textOrBinary".into(),
            }],
        );
        assert!(store.row("large", vec![Cell::Text("x".repeat(1024 * 1024 + 1))]));
        store.finish("large", "completed");
        assert!(store.copy_range("large", 0, 0, 1, 0, 1).is_err());
    }
    #[test]
    fn copy_uses_exact_values_and_limits_encoded_bytes() {
        let mut store = ResultStore::default();
        store.begin("t", "q").unwrap();
        store.columns(
            "q",
            vec![ColumnDescriptor {
                name: "v".into(),
                native_type: "text".into(),
                native_type_id: None,
                type_modifier: None,
                nullable: None,
                representation: "textOrBinary".into(),
            }],
        );
        store.row("q", vec![Cell::Text("🙂".repeat(1000))]);
        store.row("q", vec![Cell::Binary(vec![255; 524289])]);
        assert_eq!(
            store.copy_cell("q", 0, 0, 0).unwrap().data,
            "🙂".repeat(1000)
        );
        assert!(store.copy_cell("q", 0, 1, 0).is_err());
    }
}

#[cfg(test)]
mod fair_preview_tests {
    use super::*;
    #[test]
    fn long_text_rectangle_preserves_previews_for_every_visible_row() {
        let mut store = ResultStore::default();
        store.begin("tab", "q").unwrap();
        let col = ColumnDescriptor {
            name: "v".into(),
            native_type: "text".into(),
            native_type_id: None,
            type_modifier: None,
            nullable: None,
            representation: "textOrBinary".into(),
        };
        store.columns("q", vec![col; 16]);
        for _ in 0..64 {
            assert!(store.row(
                "q",
                (0..16).map(|_| Cell::Text("🙂".repeat(1024))).collect()
            ));
        }
        let view = store.viewport("q", 0, 0, 64, 0, 16).unwrap();
        assert_eq!(view.rows.len(), 64);
        assert!(view
            .rows
            .iter()
            .flatten()
            .all(|c| !c.text.is_empty() && c.truncated && !c.is_null));
        assert!(
            view.rows
                .iter()
                .flatten()
                .map(|c| c.text.len())
                .sum::<usize>()
                <= 256 * 1024
        );
        assert_eq!(view.rows[30][0].text.len(), 256);
        // At a result edge, unused requested rows/columns do not shrink previews.
        let edge = store.viewport("q", 0, 63, 64, 15, 16).unwrap();
        assert_eq!(edge.rows[0][0].text.len(), 1024);
    }
}

#[cfg(test)]
mod layout_tests {
    use super::*;
    fn columns(count: usize) -> Vec<ColumnDescriptor> {
        (0..count)
            .map(|i| ColumnDescriptor {
                name: format!("c{i}"),
                native_type: "int4".into(),
                native_type_id: None,
                type_modifier: None,
                nullable: None,
                representation: "textOrBinary".into(),
            })
            .collect()
    }
    /// Every kind beside every other, empty ones included, reads back as it was
    /// stored: a NULL is not an empty string, and empty binary is not a NULL.
    #[test]
    fn packed_cells_read_back_exactly_whatever_sits_beside_them() {
        let cells = || {
            vec![
                Cell::Null,
                Cell::Text(String::new()),
                Cell::Binary(Vec::new()),
                Cell::Text("🙂a".into()),
                Cell::Null,
                Cell::Binary(vec![0, 255]),
                Cell::Text("last".into()),
            ]
        };
        let mut store = ResultStore::default();
        store.begin("tab", "q").unwrap();
        assert!(store.columns("q", columns(7)));
        assert!(store.row("q", cells()));
        assert!(store.row("q", cells()));
        let view = store.viewport("q", 0, 1, 1, 0, 7).unwrap();
        let seen: Vec<_> = view.rows[0]
            .iter()
            .map(|c| (c.text.as_str(), c.is_null, c.encoding))
            .collect();
        assert_eq!(
            seen,
            [
                ("", true, CellEncoding::Utf8),
                ("", false, CellEncoding::Utf8),
                ("", false, CellEncoding::Hex),
                ("🙂a", false, CellEncoding::Utf8),
                ("", true, CellEncoding::Utf8),
                ("00ff", false, CellEncoding::Hex),
                ("last", false, CellEncoding::Utf8),
            ]
        );
        let exact = store.cell("q", 0, 1, 3, 4, 1).unwrap();
        assert_eq!((exact.data.as_str(), exact.total_bytes), ("a", 5));
        assert!(store.cell("q", 0, 1, 3, 1, 1).is_err());
        assert_eq!(store.copy_cell("q", 0, 0, 6).unwrap().data, "last");
        assert!(store.cell("q", 0, 0, 7, 0, 1).is_err());
        // A statement with no columns still has rows to count.
        store.begin("tab", "empty").unwrap();
        assert!(store.columns("empty", Vec::new()));
        assert!(store.row("empty", Vec::new()));
        assert_eq!(store.descriptor("empty").unwrap().sets[0].row_count, 1);
    }
    /// The byte budget is for data. A wide table of small values used to spend
    /// it on per-cell bookkeeping and stop at 37,863 of 100,000 rows.
    #[test]
    fn a_wide_table_of_small_values_retains_every_row_the_row_limit_allows() {
        let mut store = ResultStore::default();
        store.begin("tab", "q").unwrap();
        assert!(store.columns("q", columns(50)));
        let mut rows = 0;
        while !store.at_row_limit("q") {
            let row = (0..50)
                .map(|c| Cell::Text(((rows + c) % 1000).to_string()))
                .collect();
            assert!(store.row("q", row), "stopped after {rows} rows");
            rows += 1;
        }
        let descriptor = store.descriptor("q").unwrap();
        assert_eq!(descriptor.rows_retained, MAX_ROWS);
        assert!(descriptor.retained_bytes <= QUERY_BYTES);
    }
}

#[cfg(test)]
mod layout_measurement {
    use super::*;
    #[cfg(target_os = "macos")]
    fn heap_in_use() -> Option<usize> {
        #[repr(C)]
        struct Statistics {
            blocks_in_use: u32,
            size_in_use: usize,
            max_size_in_use: usize,
            size_allocated: usize,
        }
        unsafe extern "C" {
            fn malloc_zone_statistics(zone: *mut std::ffi::c_void, stats: *mut Statistics);
        }
        let mut stats = Statistics {
            blocks_in_use: 0,
            size_in_use: 0,
            max_size_in_use: 0,
            size_allocated: 0,
        };
        // SAFETY: a null zone asks for every zone's totals, written into `stats`.
        unsafe { malloc_zone_statistics(std::ptr::null_mut(), &mut stats) };
        Some(stats.size_in_use)
    }
    #[cfg(not(target_os = "macos"))]
    fn heap_in_use() -> Option<usize> {
        None
    }
    fn fill(columns: usize, value: impl Fn(usize, usize) -> Option<String>) -> serde_json::Value {
        let before = heap_in_use();
        let mut store = ResultStore::default();
        store.begin("tab", "q").unwrap();
        let descriptors = (0..columns)
            .map(|i| ColumnDescriptor {
                name: format!("c{i}"),
                native_type: "text".into(),
                native_type_id: None,
                type_modifier: None,
                nullable: None,
                representation: "textOrBinary".into(),
            })
            .collect();
        assert!(store.columns("q", descriptors));
        let mut payload = 0;
        let mut rows = 0;
        while !store.at_row_limit("q") {
            let row: Vec<Cell> = (0..columns)
                .map(|c| match value(rows, c) {
                    Some(v) => {
                        payload += v.len();
                        Cell::Text(v)
                    }
                    None => Cell::Null,
                })
                .collect();
            if !store.row("q", row) {
                break;
            }
            rows += 1;
        }
        let descriptor = store.descriptor("q").unwrap();
        let heap = heap_in_use()
            .zip(before)
            .map(|(after, before)| after.saturating_sub(before));
        let per_row = |bytes: usize| (bytes as f64 / rows.max(1) as f64 * 10.0).round() / 10.0;
        serde_json::json!({
            "rows_retained": descriptor.rows_retained,
            "stopped_by_bytes": descriptor.limit_reason.is_some(),
            "value_bytes_per_row": per_row(payload),
            "accounted_bytes_per_row": per_row(descriptor.retained_bytes),
            "heap_bytes_per_row": heap.map(per_row),
        })
    }
    #[test]
    #[ignore = "measurement; run with --ignored --nocapture"]
    fn what_a_retained_row_costs() {
        let report = serde_json::json!({
            "narrow": fill(2, |r, c| Some(if c == 0 { r.to_string() } else { format!("{r:032}") })),
            "mixed_12": fill(12, |r, c| match c % 4 {
                0 => Some((r * 31 + c).to_string()),
                1 => Some(format!("customer {r:011}")),
                2 => Some("2026-09-24 15:05:00+00".into()),
                _ => (r % 5 != 0).then(|| "42".into()),
            }),
            "small_ints_50": fill(50, |r, c| Some(((r + c) % 1000).to_string())),
        });
        println!("{report}");
    }
}
