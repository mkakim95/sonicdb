use serde::Serialize;
use std::{
    io::{self, Write},
    sync::{
        atomic::{AtomicBool, AtomicU64, AtomicU8, Ordering},
        Arc, Mutex,
    },
};
use tokio::sync::Notify;

/// Counts CSV records without treating a newline inside a quoted value as a row.
/// Both PostgreSQL COPY CSV and ClickHouse CSVWithNames end records with LF.
#[derive(Default)]
pub(crate) struct CsvProgress {
    quoted: bool,
    records: u64,
}
impl CsvProgress {
    pub fn feed(&mut self, bytes: &[u8]) {
        for byte in bytes {
            match byte {
                b'"' => self.quoted = !self.quoted,
                b'\n' if !self.quoted => self.records += 1,
                _ => {}
            }
        }
    }
    pub fn rows(&self) -> u64 {
        self.records.saturating_sub(1) // CSV header
    }
}

#[derive(Default)]
pub(crate) struct Progress {
    stage: AtomicU8,
    rows: AtomicU64,
    bytes: AtomicU64,
    cancelled: AtomicBool,
    notify: Notify,
}
impl Progress {
    pub fn stage(&self, stage: u8) {
        self.stage.store(stage, Ordering::SeqCst);
    }
    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
        self.notify.notify_waiters();
    }
    pub fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::SeqCst)
    }
    pub async fn cancelled(&self) {
        loop {
            let notified = self.notify.notified();
            if self.is_cancelled() {
                return;
            }
            notified.await;
        }
    }
    pub fn snapshot(&self) -> ProgressSnapshot {
        ProgressSnapshot {
            stage: match self.stage.load(Ordering::SeqCst) {
                0 => ProgressStage::Choosing,
                1 => ProgressStage::Connecting,
                2 => ProgressStage::Writing,
                _ => ProgressStage::Finishing,
            },
            rows: self.rows.load(Ordering::SeqCst),
            bytes: self.bytes.load(Ordering::SeqCst),
            cancelling: self.is_cancelled(),
        }
    }
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct ProgressSnapshot {
    stage: ProgressStage,
    // Serde emits a JSON number; the frontend retains the existing numeric contract.
    #[cfg_attr(test, ts(type = "number"))]
    rows: u64,
    // Serde emits a JSON number; the frontend retains the existing numeric contract.
    #[cfg_attr(test, ts(type = "number"))]
    bytes: u64,
    cancelling: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "lowercase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum ProgressStage {
    Choosing,
    Connecting,
    Writing,
    Finishing,
}

#[cfg(test)]
mod ipc_wire_tests {
    use super::*;

    #[test]
    fn ipc_wire_export_progress_keeps_stage_strings_numbers_and_cancellation() {
        let progress = Progress::default();
        progress.rows.store(3, Ordering::SeqCst);
        progress.bytes.store(24, Ordering::SeqCst);
        for (stage, expected) in [
            (0, "choosing"),
            (1, "connecting"),
            (2, "writing"),
            (3, "finishing"),
        ] {
            progress.stage(stage);
            assert_eq!(
                serde_json::to_value(progress.snapshot()).unwrap(),
                serde_json::json!({
                    "stage": expected, "rows": 3, "bytes": 24, "cancelling": false
                })
            );
        }
        progress.cancel();
        assert_eq!(
            serde_json::to_value(progress.snapshot()).unwrap()["cancelling"],
            true
        );
    }
}

/// The response is written once, without allocating a row collection.
pub(crate) struct CsvSink<W: Write> {
    writer: W,
    count: CsvProgress,
    bytes: u64,
    progress: Arc<Progress>,
}
impl<W: Write> CsvSink<W> {
    pub fn new(writer: W, progress: Arc<Progress>) -> Self {
        Self {
            writer,
            count: CsvProgress::default(),
            bytes: 0,
            progress,
        }
    }
    pub fn write_chunk(&mut self, bytes: &[u8]) -> io::Result<()> {
        self.writer.write_all(bytes)?;
        self.count.feed(bytes);
        self.bytes += bytes.len() as u64;
        self.progress
            .rows
            .store(self.count.rows(), Ordering::SeqCst);
        self.progress.bytes.store(self.bytes, Ordering::SeqCst);
        Ok(())
    }
    pub fn rows(&self) -> u64 {
        self.count.rows()
    }
}

pub(crate) type ActiveExport = Arc<Mutex<Option<(String, Arc<Progress>)>>>;
pub(crate) struct Registration {
    active: ActiveExport,
    id: String,
}
impl Registration {
    pub fn new(active: ActiveExport, id: String, progress: Arc<Progress>) -> Result<Self, String> {
        let mut slot = active.lock().unwrap();
        if slot.is_some() {
            return Err("Another full query export is already active.".into());
        }
        *slot = Some((id.clone(), progress));
        drop(slot);
        Ok(Self { active, id })
    }
}
impl Drop for Registration {
    fn drop(&mut self) {
        let mut slot = self.active.lock().unwrap();
        if slot.as_ref().is_some_and(|(id, _)| id == &self.id) {
            *slot = None;
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct FullExportOutcome {
    pub status: super::export::ExportStatus,
    // Serde emits a JSON number; the frontend retains the existing numeric contract.
    #[cfg_attr(test, ts(type = "number"))]
    pub rows_exported: u64,
}

#[cfg(test)]
mod tests {
    use super::CsvProgress;

    #[test]
    fn counts_complete_csv_records_across_chunks_and_quoted_newlines() {
        let mut count = CsvProgress::default();
        count.feed(b"\"id\",\"note\"\n1,\"line one\nline");
        assert_eq!(count.rows(), 0);
        count.feed(b" two \"\"quoted\"\"\"\n2,\"ok\"\n");
        assert_eq!(count.rows(), 2);
    }

    #[test]
    fn counts_a_million_rows_without_retaining_them() {
        let mut count = CsvProgress::default();
        count.feed(b"n\n");
        for _ in 0..1_000_000 {
            count.feed(b"1\n");
        }
        assert_eq!(count.rows(), 1_000_000);
    }
}

#[cfg(test)]
mod formats_tests;

pub(crate) mod formats;

pub(crate) trait ExportSink: Send {
    fn needs_types(&self) -> bool {
        false
    }
    fn columns(&mut self, _columns: Vec<formats::Column>) -> Result<(), String> {
        Ok(())
    }
    fn write_chunk(&mut self, bytes: &[u8]) -> io::Result<()>;
    fn rows(&self) -> u64;
    fn finish(&mut self) -> Result<(), String>;
}
impl<W: Write + Send> ExportSink for CsvSink<W> {
    fn write_chunk(&mut self, bytes: &[u8]) -> io::Result<()> {
        CsvSink::write_chunk(self, bytes)
    }
    fn rows(&self) -> u64 {
        CsvSink::rows(self)
    }
    fn finish(&mut self) -> Result<(), String> {
        self.writer
            .flush()
            .map_err(|e| format!("Could not finish CSV: {e}"))
    }
}

/// Owns the partial output until every writer (including XLSX ZIP assembly)
/// has completed. Cancellation and errors leave the previous destination intact.
pub(crate) fn finish(
    mut sink: Box<dyn ExportSink>,
    temporary: tempfile::NamedTempFile,
    path: std::path::PathBuf,
    progress: Arc<Progress>,
) -> Result<FullExportOutcome, String> {
    let cancelled = || FullExportOutcome {
        status: super::export::ExportStatus::Cancelled,
        rows_exported: 0,
    };
    if progress.is_cancelled() {
        return Ok(cancelled());
    }
    let result = sink.finish();
    if progress.is_cancelled() {
        return Ok(cancelled());
    }
    result?;
    let rows = sink.rows();
    drop(sink);
    temporary
        .as_file()
        .sync_all()
        .map_err(|_| "Could not sync export output.")?;
    if progress.is_cancelled() {
        return Ok(cancelled());
    }
    temporary
        .persist(path)
        .map_err(|_| "Could not replace the selected export destination.")?;
    Ok(FullExportOutcome {
        status: super::export::ExportStatus::Saved,
        rows_exported: rows,
    })
}
