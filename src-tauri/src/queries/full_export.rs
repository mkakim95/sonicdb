use serde::Serialize;
use std::{
    future::Future,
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
    #[cfg(test)]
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

/// Async side of the export pipeline. The blocking sink remains owned by its
/// writer, and sending waits when the disk is slower than the database.
pub(crate) trait StreamSink: Send {
    fn needs_types(&self) -> bool;
    fn send_columns(
        &mut self,
        columns: Vec<formats::Column>,
    ) -> impl Future<Output = Result<(), String>> + Send;
    fn send_chunk(&mut self, bytes: &[u8]) -> impl Future<Output = io::Result<()>> + Send;
    fn row_count(&mut self) -> impl Future<Output = Result<u64, String>> + Send;
}

#[cfg(test)]
impl<T: ExportSink + ?Sized> StreamSink for T {
    fn needs_types(&self) -> bool {
        ExportSink::needs_types(self)
    }

    async fn send_columns(&mut self, columns: Vec<formats::Column>) -> Result<(), String> {
        self.columns(columns)
    }

    async fn send_chunk(&mut self, bytes: &[u8]) -> io::Result<()> {
        self.write_chunk(bytes)
    }

    async fn row_count(&mut self) -> Result<u64, String> {
        Ok(self.rows())
    }
}

enum WriteMessage {
    Columns(Vec<formats::Column>),
    Chunk(Box<[u8]>),
    Count(tokio::sync::oneshot::Sender<u64>),
    Publish,
}

const WRITER_STOPPED: &str = "The export writer stopped before completing the file.";
pub(super) const WRITE_BYTES: usize = 64 * 1024;

pub(crate) struct ExportWriter {
    needs_types: bool,
    queue: tokio::sync::mpsc::Sender<WriteMessage>,
    worker: tauri::async_runtime::JoinHandle<Result<Option<FullExportOutcome>, String>>,
}

impl ExportWriter {
    pub(crate) async fn start(
        path: std::path::PathBuf,
        engine: crate::connections::model::Engine,
        options: formats::ExportOptions,
        progress: Arc<Progress>,
    ) -> Result<Self, String> {
        let needs_types = options.format != formats::ExportFormat::Csv;
        let writer_progress = progress.clone();
        let (sink, temporary, path) = tauri::async_runtime::spawn_blocking(move || {
            let parent = path.parent().ok_or("Invalid export destination.")?;
            let temporary = tempfile::NamedTempFile::new_in(parent)
                .map_err(|_| "Cannot create export at the selected destination.")?;
            let file = temporary
                .reopen()
                .map_err(|_| "Cannot open export destination.")?;
            let sink: Box<dyn ExportSink> = if needs_types {
                Box::new(formats::FormatSink::new(
                    file,
                    options.format,
                    engine,
                    options.target,
                    writer_progress.clone(),
                )?)
            } else {
                Box::new(CsvSink::new(
                    io::BufWriter::with_capacity(WRITE_BYTES, file),
                    writer_progress.clone(),
                ))
            };
            Ok::<_, String>((sink, temporary, path))
        })
        .await
        .map_err(|_| WRITER_STOPPED)??;
        let (queue, mut receiver) = tokio::sync::mpsc::channel(2);
        let worker = tauri::async_runtime::spawn_blocking(move || {
            let mut sink = sink;
            while let Some(message) = receiver.blocking_recv() {
                if progress.is_cancelled() {
                    break;
                }
                match message {
                    WriteMessage::Columns(columns) => sink.columns(columns)?,
                    WriteMessage::Chunk(bytes) => sink
                        .write_chunk(&bytes)
                        .map_err(|error| format!("Could not write export: {error}"))?,
                    WriteMessage::Count(reply) => {
                        let _ = reply.send(sink.rows());
                    }
                    WriteMessage::Publish => {
                        return finish(sink, temporary, path, progress).map(Some)
                    }
                }
            }
            Ok(None)
        });
        Ok(Self {
            needs_types,
            queue,
            worker,
        })
    }

    pub(crate) fn stopped(&self) -> impl Future<Output = ()> + Send + 'static {
        let queue = self.queue.clone();
        async move { queue.closed().await }
    }

    pub(crate) fn is_stopped(&self) -> bool {
        self.queue.is_closed()
    }

    pub(crate) async fn finish(self, publish: bool) -> Result<Option<FullExportOutcome>, String> {
        if publish {
            let _ = self.queue.send(WriteMessage::Publish).await;
        }
        drop(self.queue);
        self.worker.await.map_err(|_| WRITER_STOPPED.to_string())?
    }
}

impl StreamSink for ExportWriter {
    fn needs_types(&self) -> bool {
        self.needs_types
    }

    async fn send_columns(&mut self, columns: Vec<formats::Column>) -> Result<(), String> {
        self.queue
            .send(WriteMessage::Columns(columns))
            .await
            .map_err(|_| WRITER_STOPPED.into())
    }

    async fn send_chunk(&mut self, bytes: &[u8]) -> io::Result<()> {
        for chunk in bytes.chunks(WRITE_BYTES) {
            let permit = self
                .queue
                .reserve()
                .await
                .map_err(|_| io::Error::other(WRITER_STOPPED))?;
            permit.send(WriteMessage::Chunk(chunk.into()));
        }
        Ok(())
    }

    async fn row_count(&mut self) -> Result<u64, String> {
        let (reply, count) = tokio::sync::oneshot::channel();
        self.queue
            .send(WriteMessage::Count(reply))
            .await
            .map_err(|_| WRITER_STOPPED)?;
        count.await.map_err(|_| WRITER_STOPPED.into())
    }
}

#[cfg(test)]
#[tokio::test]
async fn export_writer_discards_unpublished_output_and_confirms_written_rows() {
    use super::export::ExportStatus;
    use crate::connections::model::Engine;
    use formats::{ExportFormat, ExportOptions};

    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("query.csv");
    std::fs::write(&path, b"original").unwrap();
    for publish in [false, true] {
        let mut writer = ExportWriter::start(
            path.clone(),
            Engine::PostgreSql,
            ExportOptions {
                format: ExportFormat::Csv,
                target: None,
            },
            Arc::new(Progress::default()),
        )
        .await
        .unwrap();
        writer.send_chunk(b"column\nfirst\nsecond\n").await.unwrap();
        assert_eq!(writer.row_count().await.unwrap(), 2);
        let result = writer.finish(publish).await.unwrap();
        if publish {
            let saved = result.unwrap();
            assert!(matches!(saved.status, ExportStatus::Saved));
            assert_eq!(saved.rows_exported, 2);
            assert_eq!(std::fs::read(&path).unwrap(), b"column\nfirst\nsecond\n");
        } else {
            assert!(result.is_none());
            assert_eq!(std::fs::read(&path).unwrap(), b"original");
        }
        assert_eq!(std::fs::read_dir(directory.path()).unwrap().count(), 1);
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
