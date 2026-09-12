use serde::{Deserialize, Serialize};
use std::collections::HashMap;

pub const QUERY_BYTES: usize = 64 * 1024 * 1024;
pub const GLOBAL_BYTES: usize = 256 * 1024 * 1024;
pub const MAX_ROWS: usize = 100_000;
pub const MAX_COLUMNS: usize = 1024;
pub const MAX_SETS: usize = 32;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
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
#[derive(Debug)]
pub enum Cell {
    Null,
    Text(String),
    Binary(Vec<u8>),
}
impl Cell {
    fn heap_bytes(&self) -> usize {
        match self {
            Self::Null => 0,
            Self::Text(s) => s.capacity(),
            Self::Binary(b) => b.capacity(),
        }
    }
    fn raw(&self) -> &[u8] {
        match self {
            Self::Null => &[],
            Self::Text(s) => s.as_bytes(),
            Self::Binary(b) => b,
        }
    }
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SetDescriptor {
    pub columns: Vec<ColumnDescriptor>,
    pub row_count: usize,
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResultDescriptor {
    pub result_id: String,
    pub status: String,
    pub sets: Vec<SetDescriptor>,
    pub rows_retained: usize,
    pub retained_bytes: usize,
    pub limit_reason: Option<String>,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ViewCell {
    pub text: String,
    pub is_null: bool,
    pub truncated: bool,
    pub encoding: &'static str,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Viewport {
    pub row_start: usize,
    pub column_start: usize,
    pub rows: Vec<Vec<ViewCell>>,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExactCell {
    pub data: String,
    pub encoding: &'static str,
    pub is_null: bool,
    pub offset: usize,
    pub next_offset: usize,
    pub total_bytes: usize,
}
struct ResultSet {
    columns: Box<[ColumnDescriptor]>,
    rows: Vec<Box<[Cell]>>,
}
struct StoredResult {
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
}
#[derive(Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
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
        let reclaim: usize = self
            .entries
            .values()
            .filter(|e| e.owner == owner)
            .map(|e| e.bytes)
            .sum();
        let evictable: usize = self
            .entries
            .values()
            .filter(|e| {
                e.owner != owner && !e.active && e.status != "running" && e.status != "evicted"
            })
            .map(|e| {
                e.bytes
                    .saturating_sub(512 + e.owner.capacity() + e.id.capacity() * 2)
            })
            .sum();
        if bytes > self.query_limit
            || self
                .total_bytes()
                .saturating_sub(reclaim + evictable)
                .saturating_add(bytes)
                > self.global_limit
        {
            return Err(
                "Global result budget cannot fit another result; release an existing result."
                    .into(),
            );
        }
        self.close(owner);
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
            e.sets = Vec::new();
            e.rows = 0;
            e.bytes = 512 + e.owner.capacity() + e.id.capacity() * 2;
            e.status = "evicted".into();
        }
        self.entries.insert(
            id.into(),
            StoredResult {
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
            },
        );
        Ok(())
    }

    pub fn total_bytes(&self) -> usize {
        self.entries.values().map(|v| v.bytes).sum()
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
            rows: Vec::new(),
        });
        true
    }
    pub fn row(&mut self, id: &str, row: Vec<Cell>) -> bool {
        let Some(e) = self.entries.get(id) else {
            return false;
        };
        let Some(set) = e.sets.last() else {
            return false;
        };
        if row.len() != set.columns.len() {
            return false;
        }
        if e.rows >= self.max_rows {
            self.entries.get_mut(id).unwrap().limit_reason =
                Some("Result reached its configured row limit.".into());
            return false;
        }
        let growth = if set.rows.len() == set.rows.capacity() {
            set.rows.capacity().max(4) * std::mem::size_of::<Box<[Cell]>>()
        } else {
            0
        };
        let bytes = row.len() * std::mem::size_of::<Cell>()
            + row.iter().map(Cell::heap_bytes).sum::<usize>()
            + growth;
        if !self.allow(id, bytes) {
            return false;
        }
        let e = self.entries.get_mut(id).unwrap();
        e.bytes += bytes;
        e.rows += 1;
        e.sets.last_mut().unwrap().rows.push(row.into_boxed_slice());
        true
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
            status: e.status.clone(),
            sets: e
                .sets
                .iter()
                .map(|s| SetDescriptor {
                    columns: s.columns.to_vec(),
                    row_count: s.rows.len(),
                })
                .collect(),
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
            .and_then(|s| s.rows.get(row))
            .and_then(|r| r.get(column))
            .ok_or("Invalid cell coordinates.")?;
        let size = match cell {
            Cell::Binary(b) => b.len().saturating_mul(2),
            _ => cell.raw().len(),
        };
        if size > 1024 * 1024 {
            return Err(
                "Exact copy is limited to 1 MiB. Export this result to CSV instead.".into(),
            );
        }
        let (data, encoding) = match cell {
            Cell::Text(t) => (t.clone(), "utf8"),
            Cell::Binary(b) => (hex(b), "hex"),
            Cell::Null => (String::new(), "utf8"),
        };
        Ok(ExactCell {
            data,
            encoding,
            is_null: matches!(cell, Cell::Null),
            offset: 0,
            next_offset: cell.raw().len(),
            total_bytes: cell.raw().len(),
        })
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
        let rows = set
            .rows
            .iter()
            .skip(row_start)
            .take(row_count)
            .map(|row| {
                row.iter()
                    .skip(column_start)
                    .take(column_count)
                    .map(|cell| {
                        let limit = cell_limit;
                        let (text, encoding) = match cell {
                            Cell::Null => (String::new(), "utf8"),
                            Cell::Text(s) => (s[..utf8_end(s, limit.min(s.len()))].into(), "utf8"),
                            Cell::Binary(b) => (hex(&b[..(limit / 2).min(b.len())]), "hex"),
                        };
                        let truncated = match cell {
                            Cell::Binary(b) => text.len() / 2 < b.len(),
                            _ => text.len() < cell.raw().len(),
                        };
                        ViewCell {
                            text,
                            is_null: matches!(cell, Cell::Null),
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
            .and_then(|s| s.rows.get(row))
            .and_then(|r| r.get(column))
            .ok_or("Invalid cell coordinates.")?;
        let raw = cell.raw();
        if offset > raw.len() {
            return Err("Invalid cell byte offset.".into());
        }
        let mut end = offset.saturating_add(max_bytes).min(raw.len());
        let (data, encoding) = match cell {
            Cell::Text(s) => {
                if !s.is_char_boundary(offset) {
                    return Err("Offset must be a UTF-8 boundary.".into());
                }
                end = utf8_end(s, end);
                if end == offset && end < raw.len() {
                    return Err("Read size is smaller than the next UTF-8 character.".into());
                }
                (s[offset..end].into(), "utf8")
            }
            Cell::Binary(_) => (hex(&raw[offset..end]), "hex"),
            Cell::Null => (String::new(), "utf8"),
        };
        Ok(ExactCell {
            data,
            encoding,
            is_null: matches!(cell, Cell::Null),
            offset,
            next_offset: end,
            total_bytes: raw.len(),
        })
    }
}
fn utf8_end(s: &str, mut end: usize) -> usize {
    while !s.is_char_boundary(end) {
        end -= 1;
    }
    end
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
    fn accounting_eviction_replacement_and_cleanup() {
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
        assert_eq!(store.descriptor("a").unwrap().status, "evicted");
        assert!(store.total_bytes() <= 4096);
        store.begin("two", "c").unwrap();
        assert!(store.descriptor("b").is_err());
        store.close("one");
        store.close("two");
        assert_eq!(store.total_bytes(), 0);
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
        assert_eq!(cell.encoding, "hex");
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
        assert_eq!(store.descriptor("a").unwrap().status, "completed");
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
