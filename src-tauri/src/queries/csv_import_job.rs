//! Keep CSV access scoped to a file chosen in the native picker.
use serde::Serialize;
use std::{
    collections::HashMap,
    future::Future,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex,
    },
};
use tokio::sync::watch;

pub(super) const CANCELLED: &str = "CSV import cancelled.";

#[derive(Default, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum CsvImportStage {
    #[default]
    Preparing,
    Connecting,
    Uploading,
    Finishing,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct CsvImportProgress {
    stage: CsvImportStage,
    #[cfg_attr(test, ts(type = "number"))]
    rows: u64,
    #[cfg_attr(test, ts(type = "number"))]
    bytes: u64,
}

pub(crate) struct ImportJob {
    stage: Mutex<CsvImportStage>,
    rows: AtomicU64,
    bytes: AtomicU64,
    cancelled: watch::Sender<bool>,
}

impl Default for ImportJob {
    fn default() -> Self {
        Self {
            stage: Mutex::default(),
            rows: AtomicU64::new(0),
            bytes: AtomicU64::new(0),
            cancelled: watch::channel(false).0,
        }
    }
}

impl ImportJob {
    pub fn check(&self) -> Result<(), String> {
        if *self.cancelled.borrow() {
            Err(CANCELLED.into())
        } else {
            Ok(())
        }
    }
    pub fn row(&self, row: u64) {
        self.rows.store(row, Ordering::Relaxed);
    }
    pub fn uploaded(&self, bytes: usize) {
        self.bytes.fetch_add(bytes as u64, Ordering::Relaxed);
    }
    pub fn stage(&self, next: CsvImportStage) -> Result<(), String> {
        let mut stage = self.stage.lock().unwrap();
        self.check()?;
        *stage = next;
        Ok(())
    }
    pub fn cancel(&self) -> bool {
        // The COMMIT can no longer be recalled once it is sent.
        let stage = self.stage.lock().unwrap();
        if *stage != CsvImportStage::Finishing {
            self.cancelled.send_replace(true);
            true
        } else {
            false
        }
    }
    pub async fn cancelled(&self) {
        let mut receiver = self.cancelled.subscribe();
        let _ = receiver.wait_for(|cancel| *cancel).await;
    }
    pub async fn until_cancelled<T>(
        &self,
        operation: impl Future<Output = Result<T, String>>,
    ) -> Result<T, String> {
        tokio::select! {
            biased;
            _ = self.cancelled() => Err(CANCELLED.into()),
            result = operation => result,
        }
    }
    pub fn snapshot(&self) -> CsvImportProgress {
        CsvImportProgress {
            stage: *self.stage.lock().unwrap(),
            rows: self.rows.load(Ordering::Relaxed),
            bytes: self.bytes.load(Ordering::Relaxed),
        }
    }
}

#[derive(Default)]
struct JobSlot {
    attempt: u32,
    active: Option<Arc<ImportJob>>,
    cancelled: Option<u32>,
    released: bool,
}

pub struct Source {
    pub(super) path: PathBuf,
    job: Mutex<JobSlot>,
    preview: Mutex<Arc<AtomicBool>>,
}

impl Source {
    pub(super) fn preview(&self) -> Result<Arc<AtomicBool>, String> {
        let slot = self.job.lock().unwrap();
        if slot.released {
            return Err("Choose the CSV file again.".into());
        }
        let mut lock = self.preview.lock().unwrap();
        lock.store(true, Ordering::Relaxed);
        *lock = Arc::default();
        Ok(lock.clone())
    }
    pub(super) fn start(self: &Arc<Self>, id: u32) -> Result<Attempt, String> {
        let mut slot = self.job.lock().unwrap();
        if slot.released || slot.active.is_some() || id <= slot.attempt {
            return Err("This CSV import attempt is no longer available.".into());
        }
        slot.attempt = id;
        if slot.cancelled.take() == Some(id) {
            return Err(CANCELLED.into());
        }
        let job = Arc::new(ImportJob::default());
        slot.active = Some(job.clone());
        Ok(Attempt {
            job,
            source: self.clone(),
        })
    }
    pub(super) fn cancel(&self, id: u32) -> bool {
        let mut slot = self.job.lock().unwrap();
        if id == slot.attempt {
            slot.active.as_ref().is_some_and(|job| job.cancel())
        } else if id > slot.attempt && !slot.released {
            // A synchronous cancellation can arrive before the import future is polled.
            slot.cancelled = Some(id);
            true
        } else {
            false
        }
    }
    pub(super) fn progress(&self, id: u32) -> Option<CsvImportProgress> {
        let slot = self.job.lock().unwrap();
        (slot.attempt == id)
            .then(|| slot.active.as_ref().map(|job| job.snapshot()))
            .flatten()
    }
    fn release(&self) {
        let mut slot = self.job.lock().unwrap();
        slot.released = true;
        if let Some(job) = &slot.active {
            job.cancel();
        }
        self.preview.lock().unwrap().store(true, Ordering::Relaxed);
    }
}

pub(super) struct Attempt {
    pub job: Arc<ImportJob>,
    source: Arc<Source>,
}
impl Drop for Attempt {
    fn drop(&mut self) {
        self.source.job.lock().unwrap().active = None;
    }
}

#[derive(Default)]
pub struct CsvImportState(Mutex<HashMap<String, Arc<Source>>>);
impl CsvImportState {
    pub(super) fn insert(&self, path: PathBuf) -> String {
        let id = uuid::Uuid::new_v4().to_string();
        self.0.lock().unwrap().insert(
            id.clone(),
            Arc::new(Source {
                path,
                job: Mutex::default(),
                preview: Mutex::default(),
            }),
        );
        id
    }
    pub(super) fn get(&self, id: &str) -> Result<Arc<Source>, String> {
        self.0
            .lock()
            .unwrap()
            .get(id)
            .cloned()
            .ok_or_else(|| "Choose the CSV file again.".into())
    }
    pub(super) fn release(&self, id: &str) {
        if let Some(source) = self.0.lock().unwrap().remove(id) {
            source.release();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn closing_a_source_cancels_only_its_work_and_revokes_the_file_handle() {
        let state = CsvImportState::default();
        let id = state.insert(PathBuf::from("selected.csv"));
        let source = state.get(&id).unwrap();
        let old_preview = source.preview().unwrap();
        let new_preview = source.preview().unwrap();
        assert!(old_preview.load(Ordering::Relaxed));
        let attempt = source.start(1).unwrap();
        assert!(source.start(2).is_err());
        let other_id = state.insert(PathBuf::from("other.csv"));
        state.release(&id);
        assert!(state.get(&id).is_err());
        assert!(source.preview().is_err());
        assert!(new_preview.load(Ordering::Relaxed));
        assert!(attempt
            .job
            .until_cancelled(std::future::pending::<Result<(), String>>())
            .await
            .is_err());
        assert!(state
            .get(&other_id)
            .unwrap()
            .start(1)
            .unwrap()
            .job
            .check()
            .is_ok());
    }

    #[test]
    fn a_cancel_before_dispatch_stops_only_the_matching_attempt() {
        let state = CsvImportState::default();
        let source = state.get(&state.insert("data.csv".into())).unwrap();
        assert!(source.cancel(1));
        assert!(source.start(1).is_err());
        let attempt = source.start(2).unwrap();
        assert!(!source.cancel(1));
        assert!(attempt.job.check().is_ok());
        drop(attempt);
        assert!(!source.cancel(2));
        assert!(source.start(3).unwrap().job.check().is_ok());
    }

    #[test]
    fn cancellation_and_beginning_commit_are_mutually_exclusive() {
        let before_commit = ImportJob::default();
        before_commit.cancel();
        assert!(before_commit.stage(CsvImportStage::Finishing).is_err());
        let committing = ImportJob::default();
        committing.stage(CsvImportStage::Finishing).unwrap();
        committing.cancel();
        assert!(committing.check().is_ok());
    }
}
