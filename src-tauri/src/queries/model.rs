use crate::connections::model::Engine;
use serde::Serialize;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use tokio::sync::Notify;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Activity {
    Idle,
    Connecting,
    Running,
    Cancelling,
    Draining,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Transaction {
    None,
    Active,
    Failed,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Affinity {
    Clean,
    // Reserved by ADR-005; arbitrary SQL is conservatively Unknown in M1.2.
    #[expect(dead_code)]
    Dirty,
    Unknown,
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSnapshot {
    pub profile_id: String,
    pub engine: Engine,
    pub activity: Activity,
    pub transaction: Transaction,
    pub affinity: Affinity,
    pub connected: bool,
    pub query_id: Option<String>,
    pub transaction_started_at: Option<u64>,
    pub capabilities: Vec<String>,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum QueryStatus {
    Completed,
    Cancelled,
    TimedOut,
    Truncated,
    Failed,
}
#[derive(Debug)]
pub struct ExecutionSummary {
    pub status: QueryStatus,
    pub rows_seen: u64,
    pub message: String,
    pub reusable: bool,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryOutcome {
    pub query_id: String,
    pub status: QueryStatus,
    pub elapsed_ms: u64,
    pub rows_seen: String,
    pub message: String,
    pub session: SessionSnapshot,
}
// One control per operation. State is shared with the session's read-only IPC snapshot.
pub struct QueryControl {
    pub state: Arc<Mutex<SessionSnapshot>>,
    cancelled: AtomicBool,
    notify: Notify,
}
impl QueryControl {
    pub fn new(state: Arc<Mutex<SessionSnapshot>>) -> Self {
        Self {
            state,
            cancelled: AtomicBool::new(false),
            notify: Notify::new(),
        }
    }
    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
        self.notify.notify_one();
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
    pub fn activity(&self, activity: Activity) {
        self.state.lock().unwrap().activity = activity;
    }
    pub fn postgres_state(&self, transaction: Transaction, affinity: Affinity) {
        let mut state = self.state.lock().unwrap();
        if transaction == Transaction::None {
            state.transaction_started_at = None;
        } else if state.transaction_started_at.is_none() {
            state.transaction_started_at = Some(
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_millis() as u64,
            );
        }
        state.transaction = transaction;
        state.affinity = affinity;
    }
}
