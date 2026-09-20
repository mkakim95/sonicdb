#[cfg(test)]
mod acceptance_tests;
mod clickhouse;
pub mod export;
pub mod model;
mod postgres;
pub mod results;
#[cfg(test)]
mod tests;

use crate::connections::{
    self,
    model::{validate_id, validate_identity, ConnectionDraft, Engine},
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
use tauri::{Emitter, Manager};
use tokio::sync::{Mutex as AsyncMutex, Notify};

/// What a session needs before it can connect: the profile, its secret, and the
/// tunnel to open when the profile is reached through a bastion.
type Credentials = (ConnectionDraft, String, Option<crate::ssh::TunnelRequest>);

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
    // A schema change made inside this session's open transaction, which the
    // metadata connection cannot see until the transaction ends. It dies with
    // the session, whose transaction the server rolls back with it.
    uncommitted_schema_change: AtomicBool,
    // The database this tab was asked to run in, empty for the one the profile
    // itself names. A PostgreSQL session stays where it connected, so the tree
    // can open a table from any database of the server only if the tab that
    // opens it connects to that database; this is what it connects with, and
    // it binds with the profile until the tab disconnects.
    requested_database: Mutex<String>,
    // The database this session's connection actually reached. Editing the
    // profile does not move an open session, so history asks here rather than
    // asking the profile, which may already point elsewhere. `None` means the
    // current execution never established a connection.
    database: Mutex<Option<String>>,
    target: Mutex<Option<ConnectionDraft>>,
}
#[derive(Default, Clone)]
pub struct SessionManager {
    export_busy: Arc<AtomicBool>,
    sessions: Arc<Mutex<HashMap<String, Arc<SessionSlot>>>>,
    results: Arc<Mutex<results::ResultStore>>,
}

impl SessionManager {
    /// The store a live test exports from. Production reaches it through the
    /// export commands, which need the native Save panel.
    #[cfg(test)]
    pub(crate) fn result_store(&self) -> Arc<Mutex<results::ResultStore>> {
        self.results.clone()
    }
    fn reserve(
        &self,
        tab: &str,
        profile: &str,
        database: &str,
        query: &str,
        sql: &str,
    ) -> Result<(Arc<SessionSlot>, Arc<QueryControl>, bool), String> {
        validate_id(profile)?;
        validate_id(query)?;
        // Empty is the profile's own database, which is the ordinary case and
        // the only one that existed before the tree could open a table.
        if !database.is_empty() {
            validate_identity("Database", database, 256)?;
        }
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
                    uncommitted_schema_change: AtomicBool::new(false),
                    requested_database: Mutex::new(database.into()),
                    database: Mutex::new(None),
                    target: Mutex::new(None),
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
        // A connection is already open on one database and `run` only connects
        // when it has no adapter, so a second database asked for here would be
        // silently ignored and its statement would run in the first one.
        if *slot.requested_database.lock().unwrap() != database {
            return Err("Disconnect this tab before changing its database.".into());
        }
        if !new && !state.connected {
            return Err("Session was lost. Disconnect explicitly before starting a new session; prior session state cannot be restored.".into());
        }
        if let Err(error) = self.results.lock().unwrap().begin(tab, query) {
            drop(state);
            if new {
                sessions.remove(tab);
            }
            return Err(error);
        }
        state.activity = if new {
            Activity::Connecting
        } else {
            Activity::Running
        };
        state.query_id = Some(query.into());
        let mut control = QueryControl::new(slot.state.clone());
        control.results = self.results.clone();
        control.result_id = query.into();
        let control = Arc::new(control);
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
    fn has_live_profile(&self, profile: &str) -> bool {
        self.sessions.lock().unwrap().values().any(|slot| {
            let state = slot.state.lock().unwrap();
            state.profile_id == profile && (state.connected || state.activity != Activity::Idle)
        })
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
        F: std::future::Future<Output = Result<Credentials, String>>,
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
                let (draft, password, tunnel) = match credentials {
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
                *slot.target.lock().unwrap() = Some(draft.clone());
                // A connection is being made: whatever a previous one reached
                // is not where this execution runs. Cleared before the attempt
                // so a failure cannot leave the last database looking current.
                *slot.database.lock().unwrap() = None;
                let connect = async {
                    // Opened inside the connect budget, not beside it: a
                    // tunnelled connection waits as long as the user configured
                    // for reaching the database, not twice as long.
                    let tunnel = match &tunnel {
                        Some(request) => Some(request.open().await?),
                        None => None,
                    };
                    match draft.engine {
                        Engine::PostgreSql => {
                            postgres::PostgresSession::connect(&draft, &password, tunnel)
                                .await
                                .map(|session| Adapter::Postgres(Box::new(session)))
                        }
                        Engine::ClickHouse => clickhouse::ClickHouseSession::connect_with_tunnel(
                            &draft, &password, tunnel,
                        )
                        .await
                        .map(|session| Adapter::ClickHouse(Box::new(session))),
                    }
                };
                let connection = tokio::select! {
                    result=tokio::time::timeout(Duration::from_secs(draft.connect_timeout_seconds),connect)=>match result {Ok(result)=>result,Err(_)=>Err("Connection timed out. Check host, network and TLS settings.".into())},
                    _=control.cancelled()=>return summary(QueryStatus::Cancelled,"Cancelled while connecting.",false),
                };
                match connection {
                    Ok(value) => {
                        *adapter = Some(value);
                        *slot.database.lock().unwrap() = Some(draft.database.clone());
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
                Adapter::ClickHouse(ch) => {
                    // A ClickHouse session can be moved by `USE`, so where a
                    // statement ran is the adapter's answer and not the database
                    // the session was opened on. A statement that does the
                    // moving is recorded where it ran, not where it landed.
                    let result = ch.execute(&sql, &query, control.clone()).await;
                    *slot.database.lock().unwrap() = ch.ran_in();
                    result
                }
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
        let descriptor = {
            let mut results = self.results.lock().unwrap();
            results.finish(&query, result.status.name());
            results.descriptor(&query).unwrap()
        };
        let snapshot = {
            let mut state = slot.state.lock().unwrap();
            state.connected = result.reusable && adapter.is_some();
            *slot.control.lock().unwrap() = None;
            state.activity = Activity::Idle;
            state.query_id = None;
            state.clone()
        };
        slot.done.notify_waiters();

        let messages = std::mem::take(&mut *control.messages.lock().unwrap());
        QueryOutcome {
            messages: messages.items,
            messages_truncated: messages.truncated,
            result: descriptor,
            query_id: query,
            status: result.status,
            elapsed_ms: started.elapsed().as_millis() as u64,
            rows_seen: result.rows_seen.to_string(),
            message: result.message,
            session: snapshot,
            committed: result.committed,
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
            self.results.lock().unwrap().close(tab);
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
/// What a finished submission means for the profile's cached metadata.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct CacheVerdict {
    /// Discard the profile's cached tree now.
    invalidate: bool,
    /// A change is waiting on a transaction that has not ended. It replaces the
    /// session's previous flag, and settles the next time the session reports
    /// no open transaction.
    pending: bool,
}

/// Objects are browsed over the metadata connection, which is a separate
/// session: a change made inside an open transaction stays invisible to it
/// until that transaction ends. The statement text cannot say when that
/// happens — `COMMIT` may arrive in a later submission, and `END` or a
/// `ROLLBACK` on a failed transaction end one just as well — so the server is
/// asked instead, in two ways. `committed` is a commit the server reported
/// while the submission ran, and the session state is what it was left in.
/// Both are needed: `COMMIT; BEGIN` leaves a transaction open again, so the
/// end state alone would hide the commit that happened in between.
fn cache_verdict(
    may_change_schema: bool,
    status: QueryStatus,
    session: &SessionSnapshot,
    committed: bool,
    pending: bool,
) -> CacheVerdict {
    // A later failure cannot undo an explicit COMMIT earlier in the same
    // submission. Conservatively retain any schema change around that commit.
    let changed = may_change_schema
        && (committed || matches!(status, QueryStatus::Completed | QueryStatus::Truncated));
    // A lost session takes its transaction with it, so nothing stays open on
    // it. ClickHouse never reports a transaction, and so always settles at once.
    let open = session.transaction != Transaction::None && session.connected;
    // A statement the server refused is not proof that the submission's change
    // is gone. An error does not undo what ran before it, it only poisons the
    // transaction, and `ROLLBACK TO SAVEPOINT` recovers that transaction to a
    // point the change is still in — which the next `COMMIT` then persists.
    // So a change refused with a transaction left open is owed rather than
    // dropped; it is invisible to the metadata connection until that
    // transaction ends, so nothing is discarded now.
    let rescuable = may_change_schema && open && !changed;
    // The change this submission owed is no longer owed once the transaction
    // holding it ended, either by committing or by leaving nothing open.
    let settled = pending && (committed || !open);
    CacheVerdict {
        // A transaction that ended by rolling back discarded its change, and a
        // lost session never committed one, but neither is worth telling apart
        // here: reloading once beats serving a tree that is missing a table.
        invalidate: changed || settled,
        // A change made in this submission is owed whenever a transaction is
        // still open, even next to a commit: nothing here says whether it came
        // before that commit or after it.
        pending: open && (changed || rescuable || (pending && !committed)),
    }
}

fn summary(status: QueryStatus, message: &str, reusable: bool) -> ExecutionSummary {
    ExecutionSummary {
        status,
        rows_seen: 0,
        message: message.into(),
        reusable,
        // A submission that never reached the server committed nothing.
        committed: false,
    }
}

#[tauri::command]
pub async fn execute_query<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: tauri::State<'_, SessionManager>,
    tab_id: String,
    profile_id: String,
    query_id: String,
    sql: String,
    // The database to run in, when it is not the one the profile names. The
    // tree browses a whole server, so a table opened from it may live
    // elsewhere; `None` and an empty string both mean the profile's own.
    database: Option<String>,
) -> Result<QueryOutcome, String> {
    let wanted = database.unwrap_or_default();
    let (slot, control, _) = state.reserve(&tab_id, &profile_id, &wanted, &query_id, &sql)?;
    let session = slot.clone();
    // Kept for history, which records what was submitted whatever becomes of
    // it. The submission is already bounded at 1 MiB by `reserve`.
    let submitted = sql.clone();
    let started_at_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;
    let manager = state.inner().clone();
    // Decided before the SQL moves into the worker, and acted on only after the
    // server accepted it.
    let may_change_schema = crate::metadata::touches_schema(&sql);
    let profile = profile_id.clone();
    let host = app.clone();
    // The worker owns cleanup even if the IPC caller disappears.
    let outcome = tauri::async_runtime::spawn(async move {
        let credentials = async move {
            let connection_state = app.state::<connections::ConnectionsState>();
            let (mut draft, password, tunnel) = connections::session_credentials(
                app.clone(),
                connection_state.inner(),
                profile_id,
            )
            .await?;
            // Moved after the secret was resolved, never before: the password
            // belongs to a role on a server, and its stored entry is found by
            // the profile's own target. Reaching another database of that same
            // server must not go looking for a different entry — which is the
            // same thing the metadata tree already does to browse them.
            if !wanted.is_empty() {
                draft.database = wanted;
            }
            Ok((draft, password, tunnel))
        };
        manager.run(slot, control, query_id, sql, credentials).await
    })
    .await
    .map_err(|_| "Query worker could not complete.".to_string())?;
    let verdict = cache_verdict(
        may_change_schema,
        outcome.status,
        &outcome.session,
        outcome.committed,
        session.uncommitted_schema_change.load(Ordering::SeqCst),
    );
    session
        .uncommitted_schema_change
        .store(verdict.pending, Ordering::SeqCst);
    if verdict.invalidate {
        let _ = host
            .state::<crate::metadata::MetadataManager>()
            .inner()
            .clone()
            .invalidate(&host, &profile)
            .await;
        // Even a failed SQLite discard retires old reads and bypasses the
        // cache. The in-memory browser must retire its copy as well.
        let _ = host.emit("metadata-invalidated", &profile);
    }
    // History is written after the result exists and its failure is dropped
    // here on purpose: losing an entry is not losing a query result. An
    // unusable store is reported when the user opens their history.
    // The database comes from the session, which an edit to the profile does
    // not move; only the history switch is read from the profile, and it is
    // read at record time on purpose.
    let database = session.database.lock().unwrap().clone();
    let target_key = database.as_ref().and_then(|database| {
        session.target.lock().unwrap().clone().map(|mut draft| {
            draft.database = database.clone();
            draft.target_key()
        })
    });
    let _ = crate::history::record(
        &host,
        &profile,
        submitted,
        started_at_ms,
        &outcome,
        database,
        target_key,
    )
    .await;
    Ok(outcome)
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
pub async fn close_session<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: tauri::State<'_, SessionManager>,
    tab_id: String,
) -> Result<(), String> {
    let profile = state.snapshot(&tab_id).map(|snapshot| snapshot.profile_id);
    state.close(&tab_id).await?;
    if let Some(profile) = profile.filter(|id| !state.has_live_profile(id)) {
        app.state::<crate::metadata::MetadataManager>()
            .forget(&profile);
        app.state::<crate::ssh::SshManager>().forget(&profile);
        // Stop the browser's TTL timer from reopening the connection the user
        // just closed. Other tabs on the profile keep their shared resources.
        let _ = app.emit("metadata-disconnected", &profile);
    }
    Ok(())
}
#[tauri::command]
pub async fn close_all_sessions(
    state: tauri::State<'_, SessionManager>,
    metadata: tauri::State<'_, crate::metadata::MetadataManager>,
    ssh: tauri::State<'_, crate::ssh::SshManager>,
) -> Result<(), String> {
    metadata.close_all();
    // Sessions are closed after the registry is emptied, so a bastion login
    // cannot outlive the connections it was opened for.
    ssh.close_all();
    state.close_all().await
}

#[tauri::command]
pub fn result_descriptor(
    state: tauri::State<'_, SessionManager>,
    result_id: String,
) -> Result<results::ResultDescriptor, String> {
    state.results.lock().unwrap().descriptor(&result_id)
}
#[tauri::command]
pub fn result_viewport(
    state: tauri::State<'_, SessionManager>,
    result_id: String,
    set_index: usize,
    row_start: usize,
    row_count: usize,
    column_start: usize,
    column_count: usize,
) -> Result<results::Viewport, String> {
    state.results.lock().unwrap().viewport(
        &result_id,
        set_index,
        row_start,
        row_count,
        column_start,
        column_count,
    )
}
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn result_cell(
    state: tauri::State<'_, SessionManager>,
    result_id: String,
    set_index: usize,
    row_index: usize,
    column_index: usize,
    offset: usize,
    max_bytes: usize,
) -> Result<results::ExactCell, String> {
    state.results.lock().unwrap().cell(
        &result_id,
        set_index,
        row_index,
        column_index,
        offset,
        max_bytes,
    )
}
#[tauri::command]
pub fn set_result_active(
    state: tauri::State<'_, SessionManager>,
    result_id: String,
    active: bool,
) -> Result<(), String> {
    state.results.lock().unwrap().set_active(&result_id, active)
}
#[tauri::command]
pub fn release_result(
    state: tauri::State<'_, SessionManager>,
    result_id: String,
) -> Result<(), String> {
    state.results.lock().unwrap().release(&result_id)
}
#[tauri::command]
pub fn set_result_limits(
    state: tauri::State<'_, SessionManager>,
    limits: results::ResultLimits,
) -> Result<(), String> {
    state.results.lock().unwrap().set_limits(limits)
}

#[tauri::command]
pub fn result_copy_cell(
    state: tauri::State<'_, SessionManager>,
    result_id: String,
    set: usize,
    row: usize,
    column: usize,
) -> Result<results::ExactCell, String> {
    state
        .results
        .lock()
        .unwrap()
        .copy_cell(&result_id, set, row, column)
}
#[tauri::command]
pub async fn export_result_csv(
    app: tauri::AppHandle,
    state: tauri::State<'_, SessionManager>,
    result_id: String,
    set: usize,
) -> Result<export::ExportOutcome, String> {
    let guard = export::ExportGuard::acquire(state.export_busy.clone())?;
    let plan = export::ExportPlan::new(&state.results, &result_id, set)?;
    let Some(path) = export::choose_destination(&app, "result.csv").await? else {
        return Ok(plan.outcome(false, 0));
    };
    let store = state.results.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = guard;
        export::save_csv(&store, &plan, &path)?;
        Ok(plan.outcome(true, 0))
    })
    .await
    .map_err(|_| "CSV export task could not finish.".to_string())?
}
#[tauri::command]
pub async fn export_result_json(
    app: tauri::AppHandle,
    state: tauri::State<'_, SessionManager>,
    result_id: String,
    set: usize,
) -> Result<export::ExportOutcome, String> {
    // One guard for both formats: the native panel is modal and a single
    // streaming write at a time is what the result store is bounded for.
    let guard = export::ExportGuard::acquire(state.export_busy.clone())?;
    let plan = export::ExportPlan::new(&state.results, &result_id, set)?;
    let Some(path) = export::choose_destination(&app, "result.json").await? else {
        return Ok(plan.outcome(false, 0));
    };
    let store = state.results.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = guard;
        let renamed = export::save_json(&store, &plan, &path)?;
        Ok(plan.outcome(true, renamed))
    })
    .await
    .map_err(|_| "JSON export task could not finish.".to_string())?
}
