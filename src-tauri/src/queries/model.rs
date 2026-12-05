use crate::connections::model::Engine;
use serde::Serialize;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use tokio::sync::Notify;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum Activity {
    Idle,
    Connecting,
    Running,
    Cancelling,
    Draining,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum Transaction {
    None,
    Active,
    Failed,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum Affinity {
    Clean,
    // Reserved by ADR-005; arbitrary SQL is conservatively Unknown in M1.2.
    #[expect(dead_code)]
    Dirty,
    Unknown,
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct SessionSnapshot {
    pub profile_id: String,
    pub engine: Engine,
    pub activity: Activity,
    pub transaction: Transaction,
    pub affinity: Affinity,
    pub connected: bool,
    pub query_id: Option<String>,
    // Serde sends a JSON number, which is exact below 2^53; this is a Unix
    // time in milliseconds, so the frontend reads it as a number, not a bigint.
    #[cfg_attr(test, ts(type = "number | null"))]
    pub transaction_started_at: Option<u64>,
    pub capabilities: Vec<String>,
    /** Effective PostgreSQL lookup path on this exact SQL session. */
    pub search_path: Option<Vec<String>>,
    /// The ClickHouse session's current database as the server last
    /// confirmed it: where the session opened, or where a `USE` moved it,
    /// read back after the statement. `None` before the session is open,
    /// after it is lost or closed, when the read-back failed, and always on
    /// PostgreSQL. Not where a statement ran — history keeps that apart.
    pub current_database: Option<String>,
    /// The PostgreSQL server this session reached, shown so a forwarded
    /// `localhost` still says which cluster and role it is.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub server: Option<super::identity::ServerIdentity>,
    /// Set when this session reached a different server than the same
    /// connection reached earlier in this run of the app.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub server_warning: Option<String>,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum QueryStatus {
    Completed,
    Cancelled,
    TimedOut,
    Truncated,
    Failed,
}
impl QueryStatus {
    /// One spelling for the result store, the IPC boundary and query history.
    pub fn name(self) -> &'static str {
        match self {
            Self::Completed => "completed",
            Self::Cancelled => "cancelled",
            Self::TimedOut => "timedOut",
            Self::Truncated => "truncated",
            Self::Failed => "failed",
        }
    }
}
#[derive(Debug)]
pub struct ExecutionSummary {
    pub status: QueryStatus,
    pub rows_seen: u64,
    pub message: String,
    pub reusable: bool,
    // Whether the server reported a transaction committing during this
    // submission. Only PostgreSQL reports one.
    pub committed: bool,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct QueryOutcome {
    pub messages: Vec<QueryMessage>,
    pub messages_truncated: bool,
    pub query_id: String,
    pub status: QueryStatus,
    // Query durations are JSON numbers, well below the 2^53 exact-integer limit.
    #[cfg_attr(test, ts(type = "number"))]
    pub elapsed_ms: u64,
    pub rows_seen: String,
    pub message: String,
    pub session: SessionSnapshot,
    pub result: super::results::ResultDescriptor,
    pub analysis_available: bool,
    // Read by the command to decide what the submission did to the metadata
    // cache. The editor has no use for it.
    #[serde(skip)]
    pub committed: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct ClickHouseMetrics {
    pub duration_ms: String,
    pub read_rows: String,
    pub read_bytes: String,
    pub memory_bytes: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct ClickHouseAnalysis {
    pub metrics: Option<ClickHouseMetrics>,
    pub metrics_pending: bool,
    pub metrics_note: Option<String>,
    pub plan: Option<String>,
    pub plan_note: Option<String>,
}
// One control per operation. State is shared with the session's read-only IPC snapshot.
pub struct QueryControl {
    pub messages: Mutex<MessageLog>,
    pub state: Arc<Mutex<SessionSnapshot>>,
    pub results: Arc<Mutex<super::results::ResultStore>>,
    pub result_id: String,
    pub table_read: Mutex<Option<super::table_read::TableRead>>,
    cancelled: AtomicBool,
    notify: Notify,
    limited: AtomicBool,
    limit_notify: Notify,
}
impl QueryControl {
    pub fn new(state: Arc<Mutex<SessionSnapshot>>) -> Self {
        let results = Arc::new(Mutex::new(super::results::ResultStore::default()));
        results.lock().unwrap().begin("test", "test").unwrap();
        Self {
            messages: Mutex::new(MessageLog::default()),
            results,
            result_id: "test".into(),
            table_read: Mutex::new(None),
            state,
            cancelled: AtomicBool::new(false),
            notify: Notify::new(),
            limited: AtomicBool::new(false),
            limit_notify: Notify::new(),
        }
    }
    pub fn columns(&self, columns: Vec<super::results::ColumnDescriptor>) -> bool {
        self.results
            .lock()
            .unwrap()
            .columns(&self.result_id, columns)
    }
    pub fn table_columns(
        &self,
        columns: Vec<super::results::ColumnDescriptor>,
        node_id: &str,
    ) -> bool {
        self.results
            .lock()
            .unwrap()
            .columns_versioned(&self.result_id, columns, node_id)
    }
    /// Returns whether the engine should continue decoding after this row.
    pub fn retain_row(
        &self,
        row: &super::results::RowBuilder,
        version: Option<Option<super::results::RowVersion>>,
        stop_reason: &str,
    ) -> bool {
        self.results
            .lock()
            .unwrap()
            .retain_stream_row(&self.result_id, row, version, stop_reason)
    }
    pub fn limit(&self, reason: &str) {
        self.results.lock().unwrap().limit(&self.result_id, reason)
    }
    pub fn stop_at_limit(&self) {
        self.limited.store(true, Ordering::SeqCst);
        self.limit_notify.notify_one();
    }
    pub fn is_limited(&self) -> bool {
        self.limited.load(Ordering::SeqCst)
    }
    pub async fn limited(&self) {
        loop {
            let notified = self.limit_notify.notified();
            if self.is_limited() {
                return;
            }
            notified.await;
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
    pub fn postgres_state(
        &self,
        transaction: Transaction,
        affinity: Affinity,
        started_at: Option<u64>,
    ) {
        let mut state = self.state.lock().unwrap();
        state.transaction_started_at = if transaction == Transaction::None {
            None
        } else {
            started_at
        };
        state.transaction = transaction;
        state.affinity = affinity;
    }
}

// Server content remains in memory, bounded independently of row retention.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum MessageKind {
    Notice,
    Error,
    Command,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct QueryMessage {
    pub kind: MessageKind,
    pub text: String,
    pub sql_state: Option<String>,
    pub position: Option<u32>,
    pub truncated: bool,
}
#[derive(Default)]
pub struct MessageLog {
    pub items: Vec<QueryMessage>,
    pub truncated: bool,
    bytes: usize,
}
impl MessageLog {
    pub fn push(&mut self, mut message: QueryMessage) {
        // Keep the terminal server error navigable even after a notice flood.
        if message.kind == crate::queries::model::MessageKind::Error {
            while self.items.len() >= 128
                || 65536usize.saturating_sub(self.bytes) < message.text.len().min(8192)
            {
                let Some(removed) = self.items.pop() else {
                    break;
                };
                self.bytes -= removed.text.len();
                self.truncated = true;
            }
        }
        let available = (65536usize.saturating_sub(self.bytes)).min(8192);
        if self.items.len() == 128 || available == 0 {
            self.truncated = true;
            return;
        }
        if message.text.len() > available {
            let mut end = available;
            while !message.text.is_char_boundary(end) {
                end -= 1;
            }
            message.text.truncate(end);
            message.truncated = true;
        }
        self.truncated |= message.truncated;
        self.bytes += message.text.len();
        self.items.push(message);
    }
}

#[cfg(test)]
mod message_bound_tests {
    use super::*;
    #[test]
    fn error_metadata_survives_notice_flood() {
        let mut log = MessageLog::default();
        for _ in 0..200 {
            log.push(QueryMessage {
                kind: crate::queries::model::MessageKind::Notice,
                text: "n".repeat(8192),
                sql_state: None,
                position: None,
                truncated: false,
            });
        }
        log.push(QueryMessage {
            kind: crate::queries::model::MessageKind::Error,
            text: "syntax error".into(),
            sql_state: Some("42601".into()),
            position: Some(12),
            truncated: false,
        });
        let last = log.items.last().unwrap();
        assert_eq!(last.kind, MessageKind::Error);
        assert_eq!(last.position, Some(12));
        assert!(log.items.iter().map(|m| m.text.len()).sum::<usize>() <= 65536);
    }
}
