mod clickhouse;
pub mod model;
mod postgres;
#[cfg(test)]
mod tests;

use crate::connections::{
    self,
    model::{validate_id, ConnectionDraft, Engine},
};
use model::*;
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};
use tauri::Manager;
use tokio::sync::{Mutex as AsyncMutex, Notify};

enum Adapter {
    Postgres(Box<postgres::PostgresSession>),
    ClickHouse(Box<clickhouse::ClickHouseSession>),
}
struct SessionSlot {
    state: Arc<Mutex<SessionSnapshot>>,
    adapter: AsyncMutex<Option<Adapter>>,
    control: Mutex<Option<Arc<QueryControl>>>,
    closing: AtomicBool,
    done: Notify,
}
#[derive(Default, Clone)]
pub struct SessionManager {
    sessions: Arc<Mutex<HashMap<String, Arc<SessionSlot>>>>,
}

impl SessionManager {
    fn reserve(
        &self,
        tab: &str,
        profile: &str,
        query: &str,
        sql: &str,
    ) -> Result<(Arc<SessionSlot>, Arc<QueryControl>, bool), String> {
        validate_id(profile)?;
        validate_id(query)?;
        if tab.is_empty()
            || tab.len() > 128
            || !tab
                .bytes()
                .all(|x| x.is_ascii_alphanumeric() || b"-_".contains(&x))
        {
            return Err("Invalid editor tab identifier.".into());
        }
        if sql.trim().is_empty() || sql.len() > 1024 * 1024 || sql.contains('\0') {
            return Err(
                "SQL must contain between 1 byte and 1 MiB, without NUL characters.".into(),
            );
        }
        let mut sessions = self.sessions.lock().unwrap();
        let new = !sessions.contains_key(tab);
        if new && sessions.len() >= 32 {
            return Err("At most 32 query sessions may be open. Disconnect an unused tab.".into());
        }
        let slot = sessions
            .entry(tab.into())
            .or_insert_with(|| {
                Arc::new(SessionSlot {
                    state: Arc::new(Mutex::new(SessionSnapshot {
                        profile_id: profile.into(),
                        engine: Engine::PostgreSql,
                        activity: Activity::Idle,
                        transaction: Transaction::None,
                        affinity: Affinity::Clean,
                        connected: false,
                        query_id: None,
                        transaction_started_at: None,
                        capabilities: vec![],
                    })),
                    adapter: AsyncMutex::new(None),
                    control: Mutex::new(None),
                    closing: AtomicBool::new(false),
                    done: Notify::new(),
                })
            })
            .clone();
        let mut state = slot.state.lock().unwrap();
        if slot.closing.load(Ordering::SeqCst) {
            return Err("Session is closing. Wait for cleanup.".into());
        }
        if state.activity != Activity::Idle {
            return Err("This tab already has a running operation.".into());
        }
        if state.profile_id != profile {
            return Err("Disconnect this tab before changing its connection profile.".into());
        }
        if !new && !state.connected {
            return Err("Session was lost. Disconnect explicitly before starting a new session; prior session state cannot be restored.".into());
        }
        state.activity = if new {
            Activity::Connecting
        } else {
            Activity::Running
        };
        state.query_id = Some(query.into());
        let control = Arc::new(QueryControl::new(slot.state.clone()));
        *slot.control.lock().unwrap() = Some(control.clone());
        drop(state);
        Ok((slot, control, new))
    }
    pub fn snapshot(&self, tab: &str) -> Option<SessionSnapshot> {
        self.sessions
            .lock()
            .unwrap()
            .get(tab)
            .map(|slot| slot.state.lock().unwrap().clone())
    }
    fn cancel(&self, tab: &str, query: &str) -> Result<(), String> {
        let sessions = self.sessions.lock().unwrap();
        if let Some(slot) = sessions.get(tab) {
            let mut state = slot.state.lock().unwrap();
            if state.query_id.as_deref() == Some(query) && state.activity != Activity::Idle {
                if let Some(control) = slot.control.lock().unwrap().as_ref() {
                    control.cancel();
                    state.activity = Activity::Cancelling;
                }
            }
        }
        Ok(())
    }
    async fn run<F>(
        &self,
        slot: Arc<SessionSlot>,
        control: Arc<QueryControl>,
        query: String,
        sql: String,
        load: F,
    ) -> QueryOutcome
    where
        F: std::future::Future<Output = Result<(ConnectionDraft, String), String>>,
    {
        let started = Instant::now();
        let mut adapter = slot.adapter.lock().await;
        let execution = async {
            if control.is_cancelled() {
                return summary(QueryStatus::Cancelled, "Cancelled before execution.", false);
            }
            if adapter.is_none() {
                let credentials = tokio::select! {
                    result=load=>result,
                    _=control.cancelled()=>return summary(QueryStatus::Cancelled,"Cancelled before connection.",false),
                };
                let (draft, password) = match credentials {
                    Ok(value) => value,
                    Err(error) => return summary(QueryStatus::Failed, &error, false),
                };
                {
                    let mut state = slot.state.lock().unwrap();
                    state.engine = draft.engine.clone();
                    state.capabilities = vec!["sessionState".into(), "cancellation".into()];
                    if draft.engine == Engine::PostgreSql {
                        state.capabilities.push("manualTransactions".into());
                    }
                }
                let connect = async {
                    match draft.engine {
                        Engine::PostgreSql => postgres::PostgresSession::connect(&draft, &password)
                            .await
                            .map(|session| Adapter::Postgres(Box::new(session))),
                        Engine::ClickHouse => {
                            clickhouse::ClickHouseSession::connect(&draft, &password)
                                .await
                                .map(|session| Adapter::ClickHouse(Box::new(session)))
                        }
                    }
                };
                let connection = tokio::select! {
                    result=tokio::time::timeout(Duration::from_secs(draft.connect_timeout_seconds),connect)=>match result {Ok(result)=>result,Err(_)=>Err("Connection timed out. Check host, network and TLS settings.".into())},
                    _=control.cancelled()=>return summary(QueryStatus::Cancelled,"Cancelled while connecting.",false),
                };
                match connection {
                    Ok(value) => {
                        *adapter = Some(value);
                        slot.state.lock().unwrap().connected = true;
                    }
                    Err(error) => return summary(QueryStatus::Failed, &error, false),
                }
            }
            if control.is_cancelled() {
                return summary(QueryStatus::Cancelled, "Cancelled before execution.", true);
            }
            control.activity(Activity::Running);
            match adapter.as_mut().unwrap() {
                Adapter::Postgres(pg) => pg.execute(&sql, control.clone()).await,
                Adapter::ClickHouse(ch) => ch.execute(&sql, &query, control.clone()).await,
            }
        };
        // Keep terminal cleanup even if an adapter unexpectedly panics; no detached busy slot.
        use futures_util::FutureExt;
        let result = std::panic::AssertUnwindSafe(execution)
            .catch_unwind()
            .await
            .unwrap_or_else(|_| {
                summary(
                    QueryStatus::Failed,
                    "Query session failed unexpectedly. Disconnect before retrying.",
                    false,
                )
            });
        if !result.reusable {
            adapter.take();
        }
        let snapshot = {
            let mut state = slot.state.lock().unwrap();
            state.connected = result.reusable && adapter.is_some();
            *slot.control.lock().unwrap() = None;
            state.activity = Activity::Idle;
            state.query_id = None;
            state.clone()
        };
        slot.done.notify_waiters();
        QueryOutcome {
            query_id: query,
            status: result.status,
            elapsed_ms: started.elapsed().as_millis() as u64,
            rows_seen: result.rows_seen.to_string(),
            message: result.message,
            session: snapshot,
        }
    }
    pub async fn close(&self, tab: &str) -> Result<(), String> {
        let slot = {
            let sessions = self.sessions.lock().unwrap();
            let Some(slot) = sessions.get(tab) else {
                return Ok(());
            };
            slot.closing.store(true, Ordering::SeqCst);
            if let Some(control) = slot.control.lock().unwrap().as_ref() {
                control.cancel();
            }
            slot.clone()
        };
        let cleanup = async {
            loop {
                let notified = slot.done.notified();
                // Register before checking, avoiding the completion/wait race.
                tokio::pin!(notified);
                notified.as_mut().enable();
                if slot.state.lock().unwrap().activity == Activity::Idle {
                    break;
                }
                notified.await;
            }
            slot.adapter.lock().await.take();
        };
        tokio::time::timeout(Duration::from_secs(12), cleanup)
            .await
            .map_err(|_| {
                "Session cleanup is still pending. Retry Disconnect before closing this tab."
            })?;
        let mut sessions = self.sessions.lock().unwrap();
        if sessions
            .get(tab)
            .is_some_and(|current| Arc::ptr_eq(current, &slot))
        {
            sessions.remove(tab);
        }
        Ok(())
    }
    pub async fn close_all(&self) -> Result<(), String> {
        let tabs: Vec<String> = self.sessions.lock().unwrap().keys().cloned().collect();
        for tab in tabs {
            self.close(&tab).await?;
        }
        Ok(())
    }
}
fn summary(status: QueryStatus, message: &str, reusable: bool) -> ExecutionSummary {
    ExecutionSummary {
        status,
        rows_seen: 0,
        message: message.into(),
        reusable,
    }
}

#[tauri::command]
pub async fn execute_query(
    app: tauri::AppHandle,
    state: tauri::State<'_, SessionManager>,
    tab_id: String,
    profile_id: String,
    query_id: String,
    sql: String,
) -> Result<QueryOutcome, String> {
    let (slot, control, _) = state.reserve(&tab_id, &profile_id, &query_id, &sql)?;
    let manager = state.inner().clone();
    // The worker owns cleanup even if the IPC caller disappears.
    tauri::async_runtime::spawn(async move {
        let connection_state = app.state::<connections::ConnectionsState>();
        let credentials =
            connections::session_credentials(app.clone(), connection_state.inner(), profile_id);
        manager.run(slot, control, query_id, sql, credentials).await
    })
    .await
    .map_err(|_| "Query worker could not complete.".into())
}
#[tauri::command]
pub async fn cancel_query(
    state: tauri::State<'_, SessionManager>,
    tab_id: String,
    query_id: String,
) -> Result<(), String> {
    state.cancel(&tab_id, &query_id)
}
#[tauri::command]
pub fn session_snapshot(
    state: tauri::State<'_, SessionManager>,
    tab_id: String,
) -> Option<SessionSnapshot> {
    state.snapshot(&tab_id)
}
#[tauri::command]
pub async fn close_session(
    state: tauri::State<'_, SessionManager>,
    tab_id: String,
) -> Result<(), String> {
    state.close(&tab_id).await
}
#[tauri::command]
pub async fn close_all_sessions(state: tauri::State<'_, SessionManager>) -> Result<(), String> {
    state.close_all().await
}
