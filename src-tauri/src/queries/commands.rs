//! Tauri IPC boundary.
use super::full_export::{formats::ExportOptions, ExportWriter};
use super::{completion::complete_query, export, full_export, model::*, results, SessionManager};
use crate::connections;
use crate::connections::model::{validate_id, validate_identity, Engine};
use std::sync::Arc;
use tauri::{Emitter, Manager};

const EXPLAIN_PREFIX: &str = "EXPLAIN ";

fn plan_sql(sql: &str, engine: &Engine) -> Result<String, String> {
    use super::sql_scan::{parenthesis_closures, scan, scan_with_string_mode, Token};
    if sql.len() > 1024 * 1024 - EXPLAIN_PREFIX.len() || sql.contains('\0') {
        return Err("SQL must be at most 1 MiB, without NUL characters.".into());
    }
    let supported = |tokens: Vec<Token<'_>>| {
        let body = match tokens.as_slice() {
            [body @ .., Token::Symbol(b';')] => body,
            body => body,
        };
        let command = body
            .iter()
            .find(|token| !matches!(token, Token::Symbol(b'(')));
        parenthesis_closures(body).is_ok()
            && !body
                .iter()
                .any(|token| matches!(token, Token::Symbol(b';')))
            && command.is_some_and(|token| {
                token.is_word("SELECT")
                    || token.is_word("WITH")
                    || (*engine == Engine::PostgreSql
                        && ["VALUES", "TABLE", "INSERT", "UPDATE", "DELETE", "MERGE"]
                            .iter()
                            .any(|verb| token.is_word(verb)))
            })
    };
    let standard = scan(sql, engine).ok().map(supported);
    // A PostgreSQL session can interpret backslashes in ordinary strings.
    // Reject an extra statement in either interpretation that can parse.
    let legacy = (*engine == Engine::PostgreSql && sql.contains('\\'))
        .then(|| scan_with_string_mode(sql, engine, true).ok().map(supported))
        .flatten();
    if standard.or(legacy) != Some(true) || legacy == Some(false) {
        return Err("EXPLAIN needs one supported statement. Select a single query without EXPLAIN and try again.".into());
    }
    Ok(format!("{EXPLAIN_PREFIX}{sql}"))
}

#[tauri::command]
pub async fn query_safety<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    profile_id: String,
    sql: String,
) -> Result<Vec<super::safety::Warning>, String> {
    let (read_only, engine) = connections::connection_query_policy(
        app.clone(),
        app.state::<connections::ConnectionsState>().inner(),
        profile_id,
    )
    .await?;
    // Read-only writes are refused by execution; never suggest that confirming
    // a warning could grant this connection write access.
    if read_only {
        return Ok(vec![]);
    }
    super::safety::warnings(&sql, &engine)
}

#[allow(clippy::too_many_arguments)]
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
    table_read: Option<super::table_read::TableReadRequest>,
    dangerous_confirmed: Option<bool>,
    history_sql: Option<String>,
    private_session: Option<bool>,
) -> Result<QueryOutcome, String> {
    execute_sql(
        app,
        state,
        tab_id,
        profile_id,
        query_id,
        sql,
        database,
        table_read,
        dangerous_confirmed,
        history_sql,
        private_session,
        false,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn explain_query<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: tauri::State<'_, SessionManager>,
    tab_id: String,
    profile_id: String,
    query_id: String,
    sql: String,
    database: Option<String>,
    history_sql: Option<String>,
    private_session: Option<bool>,
) -> Result<QueryOutcome, String> {
    execute_sql(
        app,
        state,
        tab_id,
        profile_id,
        query_id,
        sql,
        database,
        None,
        None,
        history_sql.map(|sql| format!("{EXPLAIN_PREFIX}{sql}")),
        private_session,
        true,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn execute_sql<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: tauri::State<'_, SessionManager>,
    tab_id: String,
    profile_id: String,
    query_id: String,
    sql: String,
    database: Option<String>,
    table_read: Option<super::table_read::TableReadRequest>,
    dangerous_confirmed: Option<bool>,
    history_sql: Option<String>,
    private_session: Option<bool>,
    explain: bool,
) -> Result<QueryOutcome, String> {
    let current_draft = connections::profile_target(
        app.clone(),
        app.state::<connections::ConnectionsState>().inner(),
        profile_id.clone(),
    )
    .await?;
    let read_only = current_draft.read_only;
    let engine = current_draft.engine.clone();
    let sql = if explain {
        plan_sql(&sql, &engine)?
    } else {
        sql
    };
    if read_only && !super::read_only::allows_sql_for_engine(&sql, &engine) {
        return Err(super::read_only::REFUSAL.into());
    }
    if dangerous_confirmed != Some(true) && !super::safety::warnings(&sql, &engine)?.is_empty() {
        return Err(super::safety::REFUSAL.into());
    }
    if let Some(reason) = state.session_policy_mismatch(&tab_id, &current_draft) {
        return Err(reason.into());
    }
    let wanted = database.unwrap_or_default();
    // A context that cannot be matched to this statement only costs the row
    // versions: the page is still read as the ordinary SQL it is, and the
    // grid stays read-only because the result carries no versions.
    let read =
        table_read.and_then(|request| super::table_read::TableRead::validate(request, &sql).ok());
    // Kept for history, which records what was submitted whatever becomes of
    // it. The submission is already bounded at 1 MiB by `reserve`.
    use crate::history::RecordedSql;
    let submitted = if private_session == Some(true)
        || current_draft.private_session == Some(true)
        || !current_draft.history_enabled
    {
        None
    } else {
        Some(match history_sql {
            Some(template) if template.len() <= 1024 * 1024 => RecordedSql::Parameterized(template),
            Some(_) => return Err("The SQL template must fit within 1 MiB.".into()),
            None => RecordedSql::Original(sql.clone()),
        })
    };
    let (slot, control, _) = state.reserve(&tab_id, &profile_id, &wanted, &query_id, &sql)?;
    *control.table_read.lock().unwrap() = read;
    let session = slot.clone();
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
            let (mut draft, password, tunnel) =
                connections::session_credentials(app.clone(), connection_state.inner(), profile_id)
                    .await?;
            if explain && (!current_draft.same_target(&draft) || read_only != draft.read_only) {
                return Err(
                    "The connection changed while preparing the EXPLAIN plan. Try again.".into(),
                );
            }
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
    complete_query(
        &host,
        &session,
        &profile,
        submitted,
        started_at_ms,
        may_change_schema,
        &outcome,
    )
    .await;
    Ok(outcome)
}

#[tauri::command]
pub async fn reconnect_session<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: tauri::State<'_, SessionManager>,
    tab_id: String,
    profile_id: String,
    database: String,
) -> Result<SessionSnapshot, String> {
    let previous = state
        .snapshot(&tab_id)
        .ok_or("This tab has no lost session to reconnect.")?;
    if previous.connected || previous.profile_id != profile_id {
        return Err("This tab has no lost session on the selected connection.".into());
    }
    close_session_inner(app.clone(), state.clone(), tab_id.clone(), true).await?;
    let query_id = uuid::Uuid::new_v4().to_string();
    // Reserve a worker and its cancellation control without a result slot or SQL.
    let (slot, control, _) =
        state.reserve_connection(&tab_id, &profile_id, &database, &query_id)?;
    let manager = state.inner().clone();
    let host = app.clone();
    let connection = tauri::async_runtime::spawn(async move {
        let credentials = async move {
            let connection_state = app.state::<connections::ConnectionsState>();
            let (mut draft, password, tunnel) =
                connections::session_credentials(app.clone(), connection_state.inner(), profile_id)
                    .await?;
            if !database.is_empty() {
                draft.database = database;
            }
            Ok((draft, password, tunnel))
        };
        manager
            .run_connect(slot, control, query_id, credentials)
            .await
    })
    .await
    .map_err(|_| "Reconnect worker could not complete.".to_string())?;
    if !connection.session.connected {
        let message = connection.message;
        let _ = close_session_inner(host, state.clone(), tab_id, true).await;
        return Err(message);
    }
    Ok(connection.session)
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
pub async fn analyze_clickhouse_query(
    state: tauri::State<'_, SessionManager>,
    tab_id: String,
    query_id: String,
) -> Result<ClickHouseAnalysis, String> {
    state.analyze_clickhouse(&tab_id, &query_id).await
}
#[tauri::command]
pub async fn analyze_postgres_query<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: tauri::State<'_, SessionManager>,
    tab_id: String,
    query_id: String,
) -> Result<serde_json::Value, String> {
    let target = state.wire_analysis_target(&tab_id, &query_id, &Engine::PostgreSql)?;
    super::postgres::prepare_explain_sql(&target.2)?;
    let (session, sql, search_path) = open_wire_analysis(app, target).await?;
    session.explain_json_in_path(&sql, &search_path).await
}

#[tauri::command]
pub async fn analyze_redshift_query<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: tauri::State<'_, SessionManager>,
    tab_id: String,
    query_id: String,
) -> Result<Vec<String>, String> {
    let target = state.wire_analysis_target(&tab_id, &query_id, &Engine::Redshift)?;
    super::postgres::prepare_redshift_explain(&target.2)?;
    let (session, sql, search_path) = open_wire_analysis(app, target).await?;
    session.explain_redshift(&sql, &search_path).await
}

async fn open_wire_analysis<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    (profile_id, bound, sql, search_path): super::WireAnalysisTarget,
) -> Result<(super::postgres::PostgresSession, String, Vec<String>), String> {
    let connection_state = app.state::<connections::ConnectionsState>();
    let (mut draft, password, tunnel) =
        connections::session_credentials(app.clone(), connection_state.inner(), profile_id).await?;
    draft.database = bound.database.clone();
    if !draft.same_target(&bound) {
        return Err("The connection changed. Run the query again before analysis.".into());
    }
    draft.connect_timeout_seconds = bound.connect_timeout_seconds.min(15);
    draft.query_timeout_seconds = bound.query_timeout_seconds.min(30);
    let tunnel = match tunnel {
        Some(request) => Some(
            tokio::time::timeout(std::time::Duration::from_secs(15), request.open())
                .await
                .map_err(|_| "The analysis tunnel timed out.")??,
        ),
        None => None,
    };
    let session = super::postgres::PostgresSession::connect(&draft, &password, tunnel).await?;
    Ok((session, sql, search_path.unwrap_or_default()))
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
    close_session_inner(app, state, tab_id, false).await
}

#[tauri::command]
pub async fn close_session_keep_results<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: tauri::State<'_, SessionManager>,
    tab_id: String,
) -> Result<(), String> {
    close_session_inner(app, state, tab_id, true).await
}

async fn close_session_inner<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: tauri::State<'_, SessionManager>,
    tab_id: String,
    keep_results: bool,
) -> Result<(), String> {
    let profile = state.snapshot(&tab_id).map(|snapshot| snapshot.profile_id);
    state.close_with_results(&tab_id, keep_results).await?;
    if let Some(profile) = profile.filter(|id| !state.has_live_profile(id)) {
        app.state::<crate::metadata::MetadataManager>()
            .forget(&profile);
        app.state::<crate::ssh::SshManager>().forget(&profile);
        crate::ssm::forget(&profile);
        crate::kube::forget(&profile);
        crate::aws::forget(&profile);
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
    let result = state.close_all().await;
    crate::ssm::clear().await;
    crate::kube::clear();
    crate::aws::clear();
    result
}

#[tauri::command]
pub fn result_descriptor(
    state: tauri::State<'_, SessionManager>,
    result_id: String,
) -> Result<results::ResultDescriptor, String> {
    state.results.lock().unwrap().descriptor(&result_id)
}
#[tauri::command]
pub fn result_progress(
    state: tauri::State<'_, SessionManager>,
    result_id: String,
) -> Result<results::ResultProgress, String> {
    state.results.lock().unwrap().progress(&result_id)
}
#[tauri::command]
pub fn result_row_version(
    state: tauri::State<'_, SessionManager>,
    tab_id: String,
    result_id: String,
    node_id: String,
    row: usize,
) -> Result<Option<results::RowVersion>, String> {
    state
        .results
        .lock()
        .unwrap()
        .row_version(&result_id, &tab_id, &node_id, row)
}
#[tauri::command]
pub fn result_edit_rows(
    state: tauri::State<'_, SessionManager>,
    tab_id: String,
    result_id: String,
    node_id: String,
    rows: Vec<usize>,
    columns: Vec<usize>,
) -> Result<Vec<results::EditRow>, String> {
    state
        .results
        .lock()
        .unwrap()
        .edit_rows(&result_id, &tab_id, &node_id, &rows, &columns)
}
#[tauri::command]
pub async fn sort_result_rows(
    state: tauri::State<'_, SessionManager>,
    result_id: String,
    set_index: usize,
    column: Option<usize>,
    descending: bool,
) -> Result<(), String> {
    let store = state.results.clone();
    tauri::async_runtime::spawn_blocking(move || {
        results::sort_result(&store, &result_id, set_index, column, descending)
    })
    .await
    .map_err(|_| "Could not sort result rows.")?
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
    let retired = state.results.lock().unwrap().release(&result_id)?;
    if let Some(retired) = retired {
        tauri::async_runtime::spawn_blocking(move || drop(retired));
    }
    Ok(())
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
#[allow(clippy::too_many_arguments)]
pub fn result_copy_range(
    state: tauri::State<'_, SessionManager>,
    result_id: String,
    set: usize,
    row_start: usize,
    row_end: usize,
    column_start: usize,
    column_end: usize,
) -> Result<Vec<Vec<results::CopyCell>>, String> {
    state.results.lock().unwrap().copy_range(
        &result_id,
        set,
        row_start,
        row_end,
        column_start,
        column_end,
    )
}
/// Off the main thread: it reads every retained cell of the set.
#[tauri::command]
pub async fn result_find(
    state: tauri::State<'_, SessionManager>,
    result_id: String,
    set: usize,
    term: String,
    start: i64,
    backward: bool,
) -> Result<Option<results::FoundCell>, String> {
    let search = state.result_search.clone();
    let store = state.results.clone();
    let token = search.request();
    tauri::async_runtime::spawn_blocking(move || {
        search.find(&store, token, &result_id, set, &term, start, backward)
    })
    .await
    .map_err(|_| "Could not search this result.".to_string())?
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

/// Re-executes the selected statement on a separate read-only connection and
/// writes its complete formatted response to a sibling temporary file. It never
/// reads or changes the retained grid result.
#[allow(clippy::too_many_arguments)] // The IPC boundary also receives the native app and session manager.
#[tauri::command]
pub async fn export_query(
    app: tauri::AppHandle,
    state: tauri::State<'_, SessionManager>,
    export_id: String,
    profile_id: String,
    target_key: String,
    database: Option<String>,
    sql: String,
    options: ExportOptions,
) -> Result<full_export::FullExportOutcome, String> {
    options.validate()?;
    validate_id(&export_id)?;
    validate_id(&profile_id)?;
    let database = database.unwrap_or_default();
    if !database.is_empty() {
        validate_identity("Database", &database, 256)?;
    }
    if sql.trim().is_empty() || sql.len() > 1024 * 1024 || sql.contains('\0') {
        return Err("SQL must contain between 1 byte and 1 MiB, without NUL characters.".into());
    }
    let current = connections::profile_target(
        app.clone(),
        app.state::<connections::ConnectionsState>().inner(),
        profile_id.clone(),
    )
    .await?;
    if current.uses_redshift_data_api() {
        return Err("For complete results over Redshift Data API, use UNLOAD to S3. You can also export the rows already loaded.".into());
    }
    let guard = export::ExportGuard::acquire(state.export_busy.clone())?;
    let progress = Arc::new(full_export::Progress::default());
    let registration = full_export::Registration::new(
        state.active_export.clone(),
        export_id.clone(),
        progress.clone(),
    )?;
    let Some(path) =
        export::choose_destination(&app, &format!("query.{}", options.format.extension())).await?
    else {
        return Ok(full_export::FullExportOutcome {
            status: export::ExportStatus::Cancelled,
            rows_exported: 0,
        });
    };
    let destination = (export_id.clone(), path.clone());
    let cancellation = progress.clone();
    let worker = tauri::async_runtime::spawn(async move {
        let _guard = guard;
        let _registration = registration;
        if progress.is_cancelled() {
            return Ok(full_export::FullExportOutcome {
                status: export::ExportStatus::Cancelled,
                rows_exported: 0,
            });
        }
        progress.stage(1);
        let credentials = async {
            let connection_state = app.state::<connections::ConnectionsState>();
            connections::session_credentials(app.clone(), connection_state.inner(), profile_id)
                .await
        };
        let (mut draft, password, tunnel) = tokio::select! {
            _ = progress.cancelled() => return Ok(full_export::FullExportOutcome { status: export::ExportStatus::Cancelled, rows_exported: 0 }),
            result = credentials => result?,
        };
        if draft.target_key() != target_key {
            return Err("The connection route changed. Choose the intended connection and run the query again before exporting.".into());
        }
        if draft.uses_redshift_data_api() {
            return Err("For complete results over Redshift Data API, use UNLOAD to S3.".into());
        }
        let wire_query = match draft.engine {
            Engine::PostgreSql | Engine::Redshift => {
                Some(super::postgres::ExportQuery::prepare(&sql, &draft.engine)?)
            }
            Engine::ClickHouse => None,
        };
        if !database.is_empty() {
            draft.database = database;
        }
        // Full exports get a one-hour server budget; the ordinary interactive
        // query timeout remains unchanged. The user can stop an export at any time.
        draft.query_timeout_seconds = 3600;
        let tunnel = tokio::select! {
            _ = progress.cancelled() => return Ok(full_export::FullExportOutcome { status: export::ExportStatus::Cancelled, rows_exported: 0 }),
            result = async { match tunnel { Some(request) => request.open().await.map(Some), None => Ok(None) } } => result?,
        };
        let mut writer =
            ExportWriter::start(path, draft.engine.clone(), options, progress.clone()).await?;
        let streamed = async {
            match wire_query {
                Some(query) => {
                    let session = tokio::select! {
                        _ = progress.cancelled() => return Ok(()),
                        result = super::postgres::PostgresSession::connect(&draft, &password, tunnel) => result?,
                    };
                    progress.stage(2);
                    let result = tokio::select! {
                        _ = progress.cancelled() => Ok(0),
                        _ = writer.stopped() => Err("The export writer stopped.".into()),
                        result = session.export_csv(query, &mut writer) => result,
                    };
                    if progress.is_cancelled() || writer.is_stopped() {
                        session.cancel_export().await;
                    }
                    result?;
                }
                None => {
                    let session = tokio::select! {
                        _ = progress.cancelled() => return Ok(()),
                        result = super::clickhouse::ClickHouseSession::connect_with_tunnel(&draft, &password, tunnel) => result?,
                    };
                    progress.stage(2);
                    let result = tokio::select! {
                        _ = progress.cancelled() => Ok(0),
                        _ = writer.stopped() => Err("The export writer stopped.".into()),
                        result = session.export_csv(&sql, &export_id, &mut writer) => result,
                    };
                    if progress.is_cancelled() || writer.is_stopped() {
                        session.cancel_export(&export_id).await;
                    }
                    result?;
                }
            }
            Ok::<(), String>(())
        }.await;
        let publish = streamed.is_ok() && !progress.is_cancelled();
        if publish {
            progress.stage(3);
        }
        let written = writer.finish(publish).await;
        if let Ok(Some(saved)) = written {
            return Ok(saved);
        }
        if progress.is_cancelled() {
            return Ok(full_export::FullExportOutcome {
                status: export::ExportStatus::Cancelled,
                rows_exported: 0,
            });
        }
        written?;
        streamed?;
        Err("Full query export could not finish writing the file.".into())
    });
    let result = worker
        .await
        .map_err(|_| "Full query export task could not finish.".to_string())?;
    if result
        .as_ref()
        .is_ok_and(|r| matches!(r.status, export::ExportStatus::Saved))
    {
        *state.last_export.lock().unwrap() = Some(destination);
    }
    match result {
        Err(_) if cancellation.is_cancelled() => Ok(full_export::FullExportOutcome {
            status: export::ExportStatus::Cancelled,
            rows_exported: 0,
        }),
        result => result,
    }
}

/// Only the native Save panel can authorize the path revealed by this command.
#[tauri::command]
pub async fn reveal_query_export(
    state: tauri::State<'_, SessionManager>,
    export_id: String,
) -> Result<(), String> {
    let path = state
        .last_export
        .lock()
        .unwrap()
        .as_ref()
        .filter(|(id, _)| id == &export_id)
        .map(|(_, p)| p.clone())
        .ok_or("This export is no longer available.")?;
    #[cfg(target_os = "macos")]
    {
        let status = tokio::process::Command::new("/usr/bin/open")
            .arg("-R")
            .arg(&path)
            .status()
            .await
            .map_err(|_| "Could not reveal the exported file in Finder.")?;
        if status.success() {
            Ok(())
        } else {
            Err("Could not reveal the exported file in Finder.".into())
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = path;
        Err("Reveal in Finder is available on macOS.".into())
    }
}

#[tauri::command]
pub fn query_export_progress(
    state: tauri::State<'_, SessionManager>,
    export_id: String,
) -> Option<full_export::ProgressSnapshot> {
    state
        .active_export
        .lock()
        .unwrap()
        .as_ref()
        .and_then(|(id, progress)| (id == &export_id).then(|| progress.snapshot()))
}

#[tauri::command]
pub fn cancel_query_export(state: tauri::State<'_, SessionManager>, export_id: String) {
    if let Some((id, progress)) = state.active_export.lock().unwrap().as_ref() {
        if id == &export_id {
            progress.cancel();
        }
    }
}

#[cfg(test)]
mod explain_tests {
    use super::*;

    #[test]
    fn explain_wraps_one_statement_without_analyze() {
        for engine in [Engine::PostgreSql, Engine::Redshift, Engine::ClickHouse] {
            let sql = "-- Comment\nSELECT 'value; with semicolon';";
            assert_eq!(plan_sql(sql, &engine).unwrap(), format!("EXPLAIN {sql}"));
        }
        assert_eq!(
            plan_sql("DELETE FROM fixture", &Engine::PostgreSql).unwrap(),
            "EXPLAIN DELETE FROM fixture"
        );
    }

    #[test]
    fn explain_rejects_extra_statements_and_existing_explain() {
        for engine in [Engine::PostgreSql, Engine::Redshift, Engine::ClickHouse] {
            for sql in [
                "EXPLAIN ANALYZE SELECT 1",
                "SELECT 1; DELETE FROM fixture",
                ";SELECT 1",
                "SELECT (1; DELETE FROM fixture)",
            ] {
                assert!(plan_sql(sql, &engine).is_err(), "{engine:?} {sql}");
            }
        }
    }
}
