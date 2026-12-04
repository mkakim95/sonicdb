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
pub(in crate::queries) enum Value<'a> {
    Null,
    Text(&'a [u8]),
    Binary(&'a [u8]),
}
impl Value<'_> {
    pub(super) fn raw(&self) -> &[u8] {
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
    pub(super) fn pack(&self) -> Option<Row> {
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
pub(super) struct Row(Box<[u8]>);
impl Row {
    /// The row's allocation, rounded to the allocator's 16-byte quantum.
    pub(super) fn allocation(&self) -> usize {
        self.0.len().next_multiple_of(16)
    }
    fn word(&self, column: usize) -> u32 {
        u32::from_le_bytes(self.0[column * 4..column * 4 + 4].try_into().unwrap())
    }
    /// Cell `column` of a row of `columns` cells.
    pub(super) fn get(&self, column: usize, columns: usize) -> Option<Value<'_>> {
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

/// Stored text, cut only at character boundaries, is valid UTF-8, so this is
/// a copy; a lossy conversion keeps a broken invariant from becoming a panic.
pub(super) fn text(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).into_owned()
}
pub(super) fn hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        out.push(DIGITS[(b >> 4) as usize] as char);
        out.push(DIGITS[(b & 15) as usize] as char);
    }
    out
}
