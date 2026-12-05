#[cfg(test)]
mod acceptance_tests;
mod clickhouse;
mod commands;
mod completion;
pub(crate) mod csv_import;
pub(crate) mod csv_import_job;
pub use commands::*;
#[cfg(test)]
use completion::{cache_verdict, CacheVerdict};
pub mod export;
mod full_export;
pub(crate) mod identity;
pub mod model;
mod postgres;
mod read_only;
pub(crate) mod redact;
pub(crate) mod redshift_data;
#[cfg(test)]
mod resilience_tests;
pub mod results;
mod safety;
mod simple_select;
mod sql_scan;
mod table_read;
#[cfg(test)]
mod tests;

use crate::connections::model::{validate_id, validate_identity, ConnectionDraft, Engine};
use model::*;
use std::{
    collections::{HashMap, VecDeque},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};
use tokio::sync::{Mutex as AsyncMutex, Notify};

/// What a session needs before it can connect: the profile, its secret, and the
/// tunnel to open when the profile is reached through a bastion.
type Credentials = (ConnectionDraft, String, Option<crate::ssh::TunnelRequest>);
/// Context for analysis on a separate PostgreSQL or Redshift connection:
/// the statement itself and the search path the session had confirmed.
type WireAnalysisTarget = (String, ConnectionDraft, String, Option<Vec<String>>);

enum Adapter {
    Postgres(Box<postgres::PostgresSession>),
    ClickHouse(Box<clickhouse::ClickHouseSession>),
    RedshiftData(Box<redshift_data::Session>),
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
    analysis_targets: Mutex<VecDeque<AnalysisTarget>>,
}

struct AnalysisTarget {
    query_id: String,
    sql: String,
    database: String,
    started_at_s: u64,
    search_path: Option<Vec<String>>,
}

const ANALYSIS_TARGET_LIMIT_BYTES: usize = 32 * 1024 * 1024;

fn prune_analysis_targets(targets: &mut VecDeque<AnalysisTarget>, results: &results::ResultStore) {
    let latest = targets.back().map(|target| target.query_id.clone());
    targets.retain(|target| {
        latest.as_deref() == Some(target.query_id.as_str()) || results.contains(&target.query_id)
    });
    let mut bytes: usize = targets.iter().map(|target| target.sql.len()).sum();
    while bytes > ANALYSIS_TARGET_LIMIT_BYTES {
        if let Some(removed) = targets.pop_front() {
            bytes -= removed.sql.len();
        }
    }
}
#[derive(Default, Clone)]
pub struct SessionManager {
    export_busy: Arc<AtomicBool>,
    active_export: full_export::ActiveExport,
    last_export: Arc<Mutex<Option<(String, std::path::PathBuf)>>>,
    sessions: Arc<Mutex<HashMap<String, Arc<SessionSlot>>>>,
    results: Arc<Mutex<results::ResultStore>>,
    result_search: Arc<results::ResultSearch>,
    known_servers: Arc<Mutex<identity::KnownServers>>,
}

/// How often idle sessions on a forwarded route are pinged. AWS NLBs drop
/// idle flows after 350 seconds and SSM sessions idle out after 20 minutes.
const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(60);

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
        self.reserve_inner(tab, profile, database, query, Some(sql))
    }
    fn reserve_connection(
        &self,
        tab: &str,
        profile: &str,
        database: &str,
        query: &str,
    ) -> Result<(Arc<SessionSlot>, Arc<QueryControl>, bool), String> {
        self.reserve_inner(tab, profile, database, query, None)
    }
    fn reserve_inner(
        &self,
        tab: &str,
        profile: &str,
        database: &str,
        query: &str,
        sql: Option<&str>,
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
        if sql.is_some_and(|sql| {
            sql.trim().is_empty() || sql.len() > 1024 * 1024 || sql.contains('\0')
        }) {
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
                        search_path: None,
                        current_database: None,
                        server: None,
                        server_warning: None,
                    })),
                    adapter: AsyncMutex::new(None),
                    control: Mutex::new(None),
                    closing: AtomicBool::new(false),
                    done: Notify::new(),
                    uncommitted_schema_change: AtomicBool::new(false),
                    requested_database: Mutex::new(database.into()),
                    database: Mutex::new(None),
                    target: Mutex::new(None),
                    analysis_targets: Mutex::new(VecDeque::new()),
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
            return Err("Session was lost. Use Reconnect before starting a new session; prior session state cannot be restored.".into());
        }
        if sql.is_some() {
            if let Err(error) = self.results.lock().unwrap().begin(tab, query) {
                drop(state);
                if new {
                    sessions.remove(tab);
                }
                return Err(error);
            }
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

    pub async fn analyze_clickhouse(
        &self,
        tab: &str,
        query: &str,
    ) -> Result<ClickHouseAnalysis, String> {
        validate_id(query)?;
        let slot = self
            .sessions
            .lock()
            .unwrap()
            .get(tab)
            .cloned()
            .ok_or("Analysis is no longer available. Run the query again.")?;
        if slot.closing.load(Ordering::SeqCst)
            || slot.state.lock().unwrap().activity != Activity::Idle
        {
            return Err("Wait for the current query to finish before opening analysis.".into());
        }
        let target = slot
            .analysis_targets
            .lock()
            .unwrap()
            .iter()
            .find(|target| target.query_id == query)
            .map(|target| {
                (
                    target.sql.clone(),
                    target.database.clone(),
                    target.started_at_s,
                )
            })
            .ok_or("Analysis is no longer available. Run the query again.")?;
        let transport = {
            let adapter = slot.adapter.lock().await;
            match adapter.as_ref() {
                Some(Adapter::ClickHouse(ch)) => ch.diagnostic_transport(),
                _ => {
                    return Err(
                        "ClickHouse connection is no longer available. Run the query again.".into(),
                    )
                }
            }
        };
        Ok(transport
            .diagnostics(query, &target.0, &target.1, target.2)
            .await)
    }
    fn wire_analysis_target(
        &self,
        tab: &str,
        query: &str,
        engine: &Engine,
    ) -> Result<WireAnalysisTarget, String> {
        validate_id(query)?;
        let slot = self
            .sessions
            .lock()
            .unwrap()
            .get(tab)
            .cloned()
            .ok_or("Analysis is no longer available. Run the query again.")?;
        let state = slot.state.lock().unwrap();
        if slot.closing.load(Ordering::SeqCst)
            || !state.connected
            || &state.engine != engine
            || state.activity != Activity::Idle
        {
            return Err(format!(
                "Connect {} and finish the current query before analysis.",
                engine.display_name()
            ));
        }
        let profile = state.profile_id.clone();
        drop(state);
        let draft = slot
            .target
            .lock()
            .unwrap()
            .clone()
            .ok_or("The connection is no longer available.")?;
        let (sql, search_path) = slot
            .analysis_targets
            .lock()
            .unwrap()
            .iter()
            .find(|target| target.query_id == query)
            .map(|target| (target.sql.clone(), target.search_path.clone()))
            .ok_or("Analysis is no longer available. Run the query again.")?;
        Ok((profile, draft, sql, search_path))
    }
    pub fn session_policy_mismatch(
        &self,
        tab: &str,
        current: &ConnectionDraft,
    ) -> Option<&'static str> {
        self.sessions.lock().unwrap().get(tab).and_then(|slot| {
            let guard = slot.target.lock().unwrap();
            let previous = guard.as_ref()?;
            if previous.read_only != current.read_only {
                Some("The connection mode changed. Disconnect this tab and run it again.")
            } else {
                let mut expected = current.clone();
                let requested = slot.requested_database.lock().unwrap();
                if !requested.is_empty() {
                    expected.database = requested.clone();
                }
                (!previous.same_target(&expected)).then_some(
                    "The connection profile changed. Disconnect this tab and run it again.",
                )
            }
        })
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
        self.run_internal(slot, control, query, sql, load, false)
            .await
    }
    async fn run_connect<F>(
        &self,
        slot: Arc<SessionSlot>,
        control: Arc<QueryControl>,
        query: String,
        load: F,
    ) -> QueryOutcome
    where
        F: std::future::Future<Output = Result<Credentials, String>>,
    {
        self.run_internal(slot, control, query, String::new(), load, true)
            .await
    }
    async fn run_internal<F>(
        &self,
        slot: Arc<SessionSlot>,
        control: Arc<QueryControl>,
        query: String,
        sql: String,
        load: F,
        connect_only: bool,
    ) -> QueryOutcome
    where
        F: std::future::Future<Output = Result<Credentials, String>>,
    {
        let started = Instant::now();
        let started_at_s = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs();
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
                if let Some(read) = control.table_read.lock().unwrap().as_ref() {
                    if draft.engine != Engine::PostgreSql || read.database != draft.database {
                        return summary(
                            QueryStatus::Failed,
                            "Open Data relation does not match this PostgreSQL database.",
                            false,
                        );
                    }
                }
                {
                    let mut state = slot.state.lock().unwrap();
                    state.engine = draft.engine.clone();
                    state.search_path = None;
                    state.current_database = None;
                    state.capabilities = vec!["sessionState".into(), "cancellation".into()];
                    if draft.uses_redshift_data_api() {
                        state.capabilities = vec!["redshiftDataApi".into(), "cancellation".into()];
                    } else if draft.engine.is_postgres_wire() {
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
                        Engine::PostgreSql | Engine::Redshift => {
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
                let connection = if draft.uses_redshift_data_api() {
                    redshift_data::Session::connect(&draft, &control)
                        .await
                        .map(|session| Adapter::RedshiftData(Box::new(session)))
                } else {
                    tokio::select! {
                        result = tokio::time::timeout(Duration::from_secs(draft.connect_timeout_seconds), connect) => {
                            result.unwrap_or_else(|_| Err(draft.connect_timeout_message(
                                "Connection timed out. Check host, network and TLS settings.",
                            ))).map_err(|error| summary(QueryStatus::Failed, &error, false))
                        },
                        _=control.cancelled()=>return summary(QueryStatus::Cancelled,"Cancelled while connecting.",false),
                    }
                };
                match connection {
                    Ok(value) => {
                        let server = match &value {
                            Adapter::Postgres(pg) => pg.identity().cloned(),
                            Adapter::ClickHouse(_) | Adapter::RedshiftData(_) => None,
                        };
                        let warning = server.as_ref().and_then(|server| {
                            // Every database of a profile is one server, so
                            // tabs on different databases compare with each
                            // other rather than replacing each other.
                            let mut target = draft.clone();
                            target.database.clear();
                            let profile = slot.state.lock().unwrap().profile_id.clone();
                            self.known_servers.lock().unwrap().observe(
                                &profile,
                                &target.target_key(),
                                server,
                            )
                        });
                        *adapter = Some(value);
                        *slot.database.lock().unwrap() = Some(draft.database.clone());
                        {
                            let mut state = slot.state.lock().unwrap();
                            state.connected = true;
                            state.affinity = Affinity::Clean;
                            state.server = server;
                            state.server_warning = warning.clone();
                        }
                        // A statement that arrived with the connection would
                        // otherwise run before anyone saw the warning.
                        if let Some(warning) = warning.filter(|_| !connect_only) {
                            return summary(
                                QueryStatus::Failed,
                                &format!("{warning} Nothing was run. Check that this is the server you expect, then run the statement again."),
                                true,
                            );
                        }
                    }
                    Err(outcome) => return outcome,
                }
            }
            if control.is_cancelled() {
                return summary(QueryStatus::Cancelled, "Cancelled before execution.", true);
            }
            if connect_only {
                if let Some(Adapter::ClickHouse(ch)) = adapter.as_mut() {
                    if let Err(outcome) = ch.establish(&control).await {
                        return outcome;
                    }
                    slot.state.lock().unwrap().current_database = ch.current_database();
                }
                return summary(QueryStatus::Completed, "Connection restored.", true);
            }
            if let Some(read) = control.table_read.lock().unwrap().as_ref() {
                if slot.state.lock().unwrap().engine != Engine::PostgreSql
                    || slot.database.lock().unwrap().as_deref() != Some(read.database.as_str())
                {
                    return summary(
                        QueryStatus::Failed,
                        "Open Data relation does not match this PostgreSQL database.",
                        true,
                    );
                }
            }
            control.activity(Activity::Running);
            // Pessimistic until the statement is known to have finished: a
            // panic or a lost connection mid-statement leaves it Unknown.
            let stays_clean = {
                let mut state = slot.state.lock().unwrap();
                let clean = matches!(adapter.as_ref(), Some(Adapter::RedshiftData(_)))
                    || state.affinity == Affinity::Clean
                        && read_only::leaves_session_clean(&sql, &state.engine);
                state.affinity = Affinity::Unknown;
                clean
            };
            let result = match adapter.as_mut().unwrap() {
                Adapter::Postgres(pg) => pg.execute(&sql, control.clone()).await,
                Adapter::RedshiftData(data) => data.execute(&sql, &control).await,
                Adapter::ClickHouse(ch) => {
                    // A ClickHouse session can be moved by `USE`, so where a
                    // statement ran is the adapter's answer and not the database
                    // the session was opened on. A statement that does the
                    // moving is recorded where it ran, not where it landed.
                    let result = ch.execute(&sql, &query, control.clone()).await;
                    *slot.database.lock().unwrap() = ch.ran_in();
                    // Where the session is now, which completion resolves
                    // unqualified names in — apart from where this ran.
                    slot.state.lock().unwrap().current_database = ch.current_database();
                    result
                }
            };
            if stays_clean {
                slot.state.lock().unwrap().affinity = Affinity::Clean;
            }
            result
        };
        // Keep terminal cleanup even if an adapter unexpectedly panics; no detached busy slot.
        use futures_util::FutureExt;
        let result = std::panic::AssertUnwindSafe(execution)
            .catch_unwind()
            .await
            .unwrap_or_else(|_| {
                summary(
                    QueryStatus::Failed,
                    "Query session failed unexpectedly. Use Reconnect before retrying.",
                    false,
                )
            });
        if !result.reusable {
            adapter.take();
        }
        let (engine, search_path, data_api) = {
            let state = slot.state.lock().unwrap();
            (
                state.engine.clone(),
                state.search_path.clone(),
                matches!(adapter.as_ref(), Some(Adapter::RedshiftData(_))),
            )
        };
        let analysis_available = !connect_only
            && !data_api
            && result.reusable
            && matches!(
                result.status,
                QueryStatus::Completed | QueryStatus::Truncated
            )
            && ((engine == Engine::ClickHouse
                && sql_scan::split_statements(&sql, &engine)
                    .is_ok_and(|statements| statements.len() == 1))
                || (engine == Engine::PostgreSql && postgres::prepare_explain_sql(&sql).is_ok())
                || (engine == Engine::Redshift
                    && postgres::prepare_redshift_explain(&sql).is_ok()));
        if analysis_available {
            if let Some(database) = slot.database.lock().unwrap().clone() {
                let results = self.results.lock().unwrap();
                let mut targets = slot.analysis_targets.lock().unwrap();
                targets.push_back(AnalysisTarget {
                    query_id: query.clone(),
                    sql: sql.clone(),
                    database,
                    started_at_s,
                    search_path,
                });
                prune_analysis_targets(&mut targets, &results);
            }
        }
        let descriptor = if connect_only {
            results::ResultDescriptor {
                result_id: query.clone(),
                status: result.status.into(),
                sets: Vec::new(),
                rows_retained: 0,
                retained_bytes: 0,
                limit_reason: None,
                table_node_id: None,
            }
        } else {
            let mut results = self.results.lock().unwrap();
            results.finish(&query, result.status.name());
            results.descriptor(&query).unwrap()
        };
        let snapshot = {
            let mut state = slot.state.lock().unwrap();
            state.connected = result.reusable && adapter.is_some();
            if !state.connected {
                state.search_path = None;
                state.current_database = None;
            }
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
            analysis_available,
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
        self.close_with_results(tab, false).await
    }

    pub fn forget_server(&self, profile: &str) {
        self.known_servers.lock().unwrap().forget(profile);
    }

    pub fn start_heartbeat<R: tauri::Runtime>(self, app: tauri::AppHandle<R>) {
        use tauri::Emitter;
        tauri::async_runtime::spawn(async move {
            let mut ticker = tokio::time::interval(HEARTBEAT_INTERVAL);
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            ticker.tick().await;
            loop {
                ticker.tick().await;
                for tab in self.heartbeat().await {
                    let _ = app.emit("query-session-lost", &tab);
                }
            }
        });
    }

    /// Ping idle PostgreSQL sessions on forwarded routes. Moving bytes keeps
    /// the forward's remote leg from idling out, and a failed ping marks the
    /// session lost now rather than when the user next runs SQL. Sessions in
    /// a transaction are left alone so the server's idle-in-transaction
    /// timeout keeps working. Returns the tabs whose session was lost.
    async fn heartbeat(&self) -> Vec<String> {
        let slots: Vec<(String, Arc<SessionSlot>)> = self
            .sessions
            .lock()
            .unwrap()
            .iter()
            .map(|(tab, slot)| (tab.clone(), slot.clone()))
            .collect();
        let idle = |slot: &SessionSlot| {
            let state = slot.state.lock().unwrap();
            !slot.closing.load(Ordering::SeqCst)
                && state.connected
                && state.activity == Activity::Idle
                && state.transaction == Transaction::None
        };
        let mut lost = Vec::new();
        for (tab, slot) in slots {
            if !idle(&slot) {
                continue;
            }
            let Ok(mut adapter) = slot.adapter.try_lock() else {
                continue;
            };
            let Some(Adapter::Postgres(pg)) = adapter.as_ref() else {
                continue;
            };
            if !pg.forwarded() || pg.ping().await {
                continue;
            }
            // A run reserves the tab under this lock before it waits for the
            // adapter. Such a run finds the dead client itself; only a tab
            // that is still idle is marked lost here.
            let mut state = slot.state.lock().unwrap();
            if state.activity == Activity::Idle && !slot.closing.load(Ordering::SeqCst) {
                adapter.take();
                state.connected = false;
                state.search_path = None;
                state.current_database = None;
                lost.push(tab);
            }
        }
        lost
    }
    pub async fn close_with_results(&self, tab: &str, keep_results: bool) -> Result<(), String> {
        let slot = {
            let sessions = self.sessions.lock().unwrap();
            let Some(slot) = sessions.get(tab) else {
                if !keep_results {
                    self.results.lock().unwrap().close(tab);
                }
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
            if !keep_results {
                self.results.lock().unwrap().close(tab);
            }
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

    pub async fn close_profile(&self, profile: &str) -> Result<(), String> {
        let tabs: Vec<String> = self
            .sessions
            .lock()
            .unwrap()
            .iter()
            .filter(|(_, slot)| slot.state.lock().unwrap().profile_id == profile)
            .map(|(tab, _)| tab.clone())
            .collect();
        for tab in tabs {
            self.close_with_results(&tab, true).await?;
        }
        Ok(())
    }
}
/// What a finished submission means for the profile's cached metadata.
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
