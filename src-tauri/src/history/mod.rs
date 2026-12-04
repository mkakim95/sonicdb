//! Query history: every submission the session manager accepted, kept in the
//! application-private data directory and disabled per connection.

#[cfg(test)]
mod live_tests;
mod store;
#[cfg(test)]
mod wiring_tests;

pub use store::HistoryPage;

use crate::{connections::ConnectionsState, queries::model::QueryOutcome};
use std::{
    sync::{Arc, Mutex},
    time::SystemTime,
};
use tauri::Manager;

/// Opening the app initializes only a lock. SQLite runs lazily on blocking
/// workers, and every history operation is serialized in this process.
#[derive(Default)]
pub struct HistoryState(Arc<Mutex<()>>);

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

async fn with_history<R: tauri::Runtime, T: Send + 'static>(
    app: tauri::AppHandle<R>,
    gate: Arc<Mutex<()>>,
    action: impl FnOnce(&store::HistoryStore) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = gate.lock().map_err(|_| store::STORAGE_ERROR)?;
        let directory = app
            .path()
            .app_data_dir()
            .map_err(|_| "Application data directory is unavailable.")?
            .join("history");
        let store = store::HistoryStore::open(&directory, now_ms())?;
        action(&store)
    })
    .await
    .map_err(|_| "Could not complete the query history operation.")?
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
    let connections = app.state::<ConnectionsState>();
    // The switch is read at record time, not from the session: a session that
    // connected an hour ago never saw it being turned off. The database is the
    // opposite case and is not taken from here, see below.
    let draft =
        crate::connections::profile_target(app.clone(), &connections, profile_id.to_string())
            .await?;
    if !draft.history_enabled {
        return Ok(());
    }
    // The server received the original submission; only the durable recall copy
    // is cleaned, so a history secret can never change what was executed.
    let (sql, has_parameters) = match sql {
        RecordedSql::Original(sql) => (sql, false),
        RecordedSql::Parameterized(sql) => (sql, true),
    };
    let sql = crate::queries::redact::for_history(&sql, &outcome.session.engine);
    // A credential failure can precede the session learning its engine. With
    // no reached database, a differing saved engine is also cleaned rather
    // than trusting either account of a submission that never connected.
    let sql = if database.is_none() && draft.engine != outcome.session.engine {
        crate::queries::redact::for_history(&sql, &draft.engine)
    } else {
        sql
    };
    let entry = store::NewEntry {
        profile: profile_id.to_string(),
        target_key,
        // Where the statement ran, not where the profile now points: editing a
        // profile from A to B leaves an open session on A, and an entry naming
        // B would send someone looking for a statement that never ran there.
        // Only a submission that never connected falls back to the profile,
        // which is then the best statement of what it was aiming at.
        database: database.unwrap_or(draft.database),
        sql,
        started_at_ms,
        duration_ms: outcome.elapsed_ms,
        status: outcome.status.name(),
        // The outcome carries the count as decimal text so JavaScript cannot
        // round it; reading it back is exact.
        rows_seen: outcome.rows_seen.parse().unwrap_or_default(),
        // Only a failure has a summary worth keeping: every other status
        // explains itself, while a server's message does not repeat.
        error_summary: matches!(outcome.status, crate::queries::model::QueryStatus::Failed).then(
            || {
                if has_parameters {
                    "Parameterized query failed.".into()
                } else {
                    outcome.message.clone()
                }
            },
        ),
    };
    let state = app.state::<HistoryState>();
    with_history(app.clone(), state.0.clone(), move |store| {
        store.append(entry)
    })
    .await
}

/// Forget one profile's history when the profile itself is deleted.
pub(crate) async fn forget_profile<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    profile_id: String,
) -> Result<usize, String> {
    let state = app.state::<HistoryState>();
    with_history(app.clone(), state.0.clone(), move |store| {
        store.clear(Some(&profile_id))
    })
    .await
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
    with_history(app, state.0.clone(), move |store| {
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
    with_history(app, state.0.clone(), move |store| store.sql(id)).await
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
    with_history(app, state.0.clone(), move |store| {
        store.clear(profile_id.as_deref())
    })
    .await
}
