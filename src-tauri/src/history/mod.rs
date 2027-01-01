//! Query history: every submission the session manager accepted, kept in the
//! application-private data directory and disabled per connection.

#[cfg(test)]
mod live_tests;
mod store;
#[cfg(test)]
mod wiring_tests;

pub use store::HistoryPage;

use crate::{connections::ConnectionsState, queries::model::QueryOutcome};
use futures_util::future::BoxFuture;
use std::{path::PathBuf, sync::Mutex, time::SystemTime};
use tauri::Manager;
use tokio::sync::{mpsc, oneshot};

type Action = Box<dyn FnOnce(Result<&store::HistoryStore, String>) + Send>;
type Job = BoxFuture<'static, Option<Action>>;

/// Read, clear and append share a bounded FIFO. A query can return once its
/// record is queued, while a subsequent history command waits for earlier jobs.
#[derive(Default)]
pub struct HistoryState(Mutex<Option<mpsc::Sender<Job>>>);

impl HistoryState {
    fn sender<R: tauri::Runtime>(
        &self,
        app: &tauri::AppHandle<R>,
    ) -> Result<mpsc::Sender<Job>, String> {
        let mut queue = self.0.lock().map_err(|_| store::STORAGE_ERROR)?;
        if let Some(sender) = queue.as_ref().filter(|sender| !sender.is_closed()) {
            return Ok(sender.clone());
        }
        let directory = app
            .path()
            .app_data_dir()
            .map_err(|_| "Application data directory is unavailable.")?
            .join("history");
        let (sender, receiver) = mpsc::channel(32);
        tauri::async_runtime::spawn(run_jobs(directory, receiver));
        *queue = Some(sender.clone());
        Ok(sender)
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

async fn run_jobs(directory: PathBuf, mut receiver: mpsc::Receiver<Job>) {
    let mut store: Option<store::HistoryStore> = None;
    while let Some(job) = receiver.recv().await {
        let Some(action) = job.await else { continue };
        let directory = directory.clone();
        store = tauri::async_runtime::spawn_blocking(move || {
            let now = now_ms();
            let ready = match store.as_mut() {
                Some(store) => store.sweep(now),
                None => {
                    store::HistoryStore::open(&directory, now).map(|opened| store = Some(opened))
                }
            };
            action(ready.map(|()| store.as_ref().unwrap()));
            store
        })
        .await
        .unwrap_or(None);
    }
}

async fn with_history<R: tauri::Runtime, T: Send + 'static>(
    app: &tauri::AppHandle<R>,
    state: &HistoryState,
    action: impl FnOnce(&store::HistoryStore) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let (reply, result) = oneshot::channel();
    let action: Action = Box::new(move |store| {
        let _ = reply.send(store.and_then(action));
    });
    state
        .sender(app)?
        .send(Box::pin(async { Some(action) }))
        .await
        .map_err(|_| store::STORAGE_ERROR)?;
    result
        .await
        .map_err(|_| "Could not complete the query history operation.")?
}

/// Wait for records already accepted before acknowledging a normal quit.
pub(crate) async fn flush_pending<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    let state = app.state::<HistoryState>();
    let sender = state.0.lock().ok().and_then(|queue| queue.clone());
    if let Some(sender) = sender {
        let (reply, result) = oneshot::channel();
        let barrier: Job = Box::pin(async move {
            let _ = reply.send(());
            None
        });
        if sender.send(barrier).await.is_ok() {
            let _ = result.await;
        }
    }
}

pub(crate) enum RecordedSql {
    Original(String),
    Parameterized(String),
}

/// Record one submission. Called after the outcome exists, so a storage failure
/// can lose an entry but never a result: the caller ignores what this returns.
///
/// `database` is the one the session's connection actually reached, and `None`
/// when no connection was established — a submission that failed on the way to
/// the server, which history keeps too.
pub(crate) async fn record<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    profile_id: &str,
    sql: RecordedSql,
    started_at_ms: u64,
    outcome: &QueryOutcome,
    database: Option<String>,
    target_key: Option<String>,
) -> Result<(), String> {
    // Capture the user's recording preference at completion. A delayed write
    // must never record SQL from a period in which history was disabled.
    let connections = app.state::<ConnectionsState>();
    let draft =
        crate::connections::profile_target(app.clone(), &connections, profile_id.to_owned())
            .await?;
    if !draft.history_enabled || draft.private_session == Some(true) {
        return Ok(());
    }
    let state = app.state::<HistoryState>();
    let sender = state.sender(app)?;
    let app = app.clone();
    let profile = profile_id.to_owned();
    let engine = outcome.session.engine.clone();
    let duration_ms = outcome.elapsed_ms;
    let status = outcome.status.name();
    let rows_seen = outcome.rows_seen.parse().unwrap_or_default();
    let error_summary =
        matches!(outcome.status, crate::queries::model::QueryStatus::Failed).then(|| match &sql {
            // Server errors can echo literals, including credentials.
            RecordedSql::Original(_) => "Query failed.".into(),
            RecordedSql::Parameterized(_) => "Parameterized query failed.".into(),
        });

    let job: Job = Box::pin(async move {
        // A record that raced with profile deletion must not recreate its
        // history after the ordered clear has run.
        let connections = app.state::<ConnectionsState>();
        if !crate::connections::profile_exists(app.clone(), &connections, profile.clone())
            .await
            .ok()?
        {
            return None;
        }
        let action: Action = Box::new(move |store| {
            let Ok(store) = store else { return };
            let (RecordedSql::Original(sql) | RecordedSql::Parameterized(sql)) = sql;
            let sql = crate::queries::redact::for_history(&sql, &engine);
            // A failed connection may predate the session learning its engine.
            let sql = if database.is_none() && draft.engine != engine {
                crate::queries::redact::for_history(&sql, &draft.engine)
            } else {
                sql
            };
            let _ = store.append(store::NewEntry {
                profile,
                target_key,
                database: database.unwrap_or(draft.database),
                sql,
                started_at_ms,
                duration_ms,
                status,
                rows_seen,
                error_summary,
            });
        });
        Some(action)
    });
    sender
        .send(job)
        .await
        .map_err(|_| store::STORAGE_ERROR.into())
}

/// Forget one profile's history when the profile itself is deleted.
pub(crate) async fn forget_profile<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    profile_id: String,
) -> Result<usize, String> {
    let state = app.state::<HistoryState>();
    with_history(app, &state, move |store| store.clear(Some(&profile_id))).await
}

#[tauri::command]
pub async fn query_history_page<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: tauri::State<'_, HistoryState>,
    profile_id: Option<String>,
    filter: Option<String>,
    before: Option<i64>,
    status: Option<String>,
) -> Result<HistoryPage, String> {
    if let Some(id) = &profile_id {
        crate::connections::model::validate_id(id)?;
    }
    with_history(&app, &state, move |store| {
        store.filtered_page(
            profile_id.as_deref(),
            filter.as_deref().unwrap_or(""),
            before,
            status.as_deref(),
        )
    })
    .await
}

#[tauri::command]
pub async fn query_history_sql<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: tauri::State<'_, HistoryState>,
    id: i64,
) -> Result<String, String> {
    with_history(&app, &state, move |store| store.sql(id)).await
}

#[tauri::command]
pub async fn query_history_retention<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: tauri::State<'_, HistoryState>,
    days: Option<u32>,
) -> Result<u32, String> {
    with_history(&app, &state, move |store| {
        if let Some(days) = days {
            store.set_retention(days, now_ms())?;
        }
        store.retention_days()
    })
    .await
}

#[tauri::command]
pub async fn query_history_clear<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: tauri::State<'_, HistoryState>,
    profile_id: Option<String>,
) -> Result<usize, String> {
    if let Some(id) = &profile_id {
        crate::connections::model::validate_id(id)?;
    }
    with_history(&app, &state, move |store| {
        store.clear(profile_id.as_deref())
    })
    .await
}
