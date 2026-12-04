use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
};

mod edit_rows;
mod model;
mod packed;
mod read;
mod search;
mod sort;

pub use edit_rows::EditRow;
pub use model::{
    CellEncoding, ColumnDescriptor, CopyCell, ExactCell, FoundCell, ResultDescriptor, ResultLimits,
    ResultProgress, ResultStatus, RowVersion, SetDescriptor, ViewCell, Viewport,
};
#[cfg(test)]
pub use packed::Cell;
use packed::Row;
pub use packed::RowBuilder;
pub(super) use packed::Value;
pub use search::ResultSearch;
pub use sort::sort_result;

#[cfg(test)]
mod boundary_tests;
#[cfg(test)]
mod edit_rows_tests;
#[cfg(test)]
mod layout_measurement;
#[cfg(test)]
mod layout_tests;
#[cfg(test)]
mod read_tests;
#[cfg(test)]
mod search_tests;
#[cfg(test)]
mod tests;

pub const QUERY_BYTES: usize = 64 * 1024 * 1024;
pub const GLOBAL_BYTES: usize = 256 * 1024 * 1024;
pub const MAX_ROWS: usize = 100_000;
pub const MAX_COLUMNS: usize = 1024;
pub const MAX_SETS: usize = 32;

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
pub(super) struct StoredResult {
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

/// An immutable view of the data and its displayed order when export starts.
pub(super) struct ExportRows {
    rows: Arc<Vec<Row>>,
    order: Option<Arc<Vec<u32>>>,
    live: Arc<AtomicBool>,
    width: usize,
}

impl ExportRows {
    pub(super) fn check_live(&self) -> Result<(), String> {
        if !self.live.load(Ordering::Acquire) {
            return Err("Result was released or replaced during export.".into());
        }
        Ok(())
    }

    pub(super) fn cell(&self, row: usize, column: usize) -> Result<Value<'_>, String> {
        let source = self.order.as_ref().map_or(row, |order| order[row] as usize);
        self.rows
            .get(source)
            .and_then(|row| row.get(column, self.width))
            .ok_or_else(|| "Invalid cell coordinates.".into())
    }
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
    /// Keep a decoded row and report whether the engine should continue.
    /// Publish the row and its limit reason together for progress readers.
    pub(super) fn retain_stream_row(
        &mut self,
        id: &str,
        row: &RowBuilder,
        version: Option<Option<RowVersion>>,
        stop_reason: &str,
    ) -> bool {
        if self.push_row_inner(id, row, version) && !self.at_row_limit(id) {
            return true;
        }
        self.limit(id, stop_reason);
        false
    }
    #[cfg(test)]
    pub fn push_row(&mut self, id: &str, row: &RowBuilder) -> bool {
        self.push_row_inner(id, row, None)
    }
    #[cfg(test)]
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
    /// Retire the result now and give the caller ownership of its allocation.
    pub(super) fn release(&mut self, id: &str) -> Result<Option<StoredResult>, String> {
        if self.entries.get(id).is_some_and(|e| e.status == "running") {
            return Err("A running result cannot be released.".into());
        }
        let retired = self.entries.remove(id);
        if let Some(entry) = &retired {
            entry.searchable.store(false, Ordering::Release);
        }
        Ok(retired)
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
    pub fn export_generation(&mut self, id: &str) -> Result<u64, String> {
        let e = self.get(id)?;
        if e.status == "running" {
            return Err("Wait for the query to finish before exporting.".into());
        }
        Ok(e.generation)
    }
    pub(super) fn export_rows(
        &mut self,
        id: &str,
        generation: u64,
        set: usize,
    ) -> Result<ExportRows, String> {
        self.check_export(id, generation)?;
        let entry = &self.entries[id];
        let set = entry.sets.get(set).ok_or("Invalid result set.")?;
        Ok(ExportRows {
            rows: set.rows.clone(),
            order: set.order.clone(),
            live: entry.searchable.clone(),
            width: set.columns.len(),
        })
    }

    pub fn check_export(&mut self, id: &str, generation: u64) -> Result<(), String> {
        if self.export_generation(id)? != generation {
            return Err("Result was replaced during export.".into());
        }
        Ok(())
    }
}
