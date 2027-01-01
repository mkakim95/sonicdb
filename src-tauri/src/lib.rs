mod aws;
mod connections;
mod diagnostics;
mod diagram;
mod history;
mod kube;
mod lifecycle;
mod metadata;
mod queries;
mod saved_queries;
mod sql_files;
mod ssh;
mod ssm;
#[cfg(test)]
mod test_app;
mod update_support;

trait StartupWindow {
    type Error;

    fn show_window(&self) -> Result<(), Self::Error>;
    fn focus_window(&self) -> Result<(), Self::Error>;
}

impl<R: tauri::Runtime> StartupWindow for tauri::WebviewWindow<R> {
    type Error = tauri::Error;

    fn show_window(&self) -> Result<(), Self::Error> {
        self.show()
    }

    fn focus_window(&self) -> Result<(), Self::Error> {
        self.set_focus()
    }
}

fn show_startup_window<W: StartupWindow>(window: &W) -> Result<(), W::Error> {
    window.show_window()?;
    window.focus_window()
}

#[cfg(test)]
mod tests {
    use super::{show_startup_window, StartupWindow};
    use std::cell::RefCell;

    struct RecordingWindow {
        calls: RefCell<Vec<&'static str>>,
    }

    impl StartupWindow for RecordingWindow {
        type Error = ();

        fn show_window(&self) -> Result<(), Self::Error> {
            self.calls.borrow_mut().push("show");
            Ok(())
        }

        fn focus_window(&self) -> Result<(), Self::Error> {
            self.calls.borrow_mut().push("focus");
            Ok(())
        }
    }

    #[test]
    fn startup_window_is_shown_before_it_is_focused() {
        let window = RecordingWindow {
            calls: RefCell::new(Vec::new()),
        };
        show_startup_window(&window).expect("startup window should open");
        assert_eq!(*window.calls.borrow(), ["show", "focus"]);
    }
}

use diagnostics::{
    build_snapshot, measure_process_memory, snapshot_without_memory, DiagnosticSnapshot,
    DiagnosticsState,
};
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant, SystemTime};
use tauri::Manager;

#[tauri::command]
fn app_updates_enabled() -> bool {
    cfg!(target_os = "macos")
        && !cfg!(debug_assertions)
        && std::env::current_exe().is_ok_and(|path| update_support::is_macos_app_executable(&path))
}

#[tauri::command]
async fn diagnostics_snapshot(
    state: tauri::State<'_, DiagnosticsState>,
    tab_count: u32,
) -> Result<DiagnosticSnapshot, String> {
    if !state.mode.diagnostic_enabled {
        return Err("diagnostics are disabled in this release build".into());
    }
    let memory = tauri::async_runtime::spawn_blocking(measure_process_memory)
        .await
        .map_err(|error| format!("memory sampling task failed: {error}"))??;
    Ok(build_snapshot(state.inner(), tab_count, memory))
}

#[tauri::command]
async fn editor_ready(
    app: tauri::AppHandle,
    state: tauri::State<'_, DiagnosticsState>,
    tab_count: u32,
) -> Result<DiagnosticSnapshot, String> {
    state.lifecycle.mark_editor_ready(Instant::now());
    if state.mode.benchmark_output.is_some() {
        eprintln!("[sonicdb-benchmark] editor_ready command received");
    }
    schedule_benchmark_report(&app, state.inner(), tab_count);

    if !state.mode.diagnostic_enabled {
        return Ok(snapshot_without_memory(state.inner(), tab_count));
    }
    let memory = tauri::async_runtime::spawn_blocking(measure_process_memory)
        .await
        .map_err(|error| format!("memory sampling task failed: {error}"))??;
    Ok(build_snapshot(state.inner(), tab_count, memory))
}

fn schedule_benchmark_report(app: &tauri::AppHandle, state: &DiagnosticsState, tab_count: u32) {
    let Some(output_path) = state.mode.benchmark_output.clone() else {
        return;
    };
    if state.benchmark_scheduled.swap(true, Ordering::AcqRel) {
        return;
    }

    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        std::thread::sleep(Duration::from_secs(2));
        let state = app.state::<DiagnosticsState>();
        let result = (|| {
            let memory = measure_process_memory()?;
            let snapshot = build_snapshot(state.inner(), tab_count, memory);
            let json = serde_json::to_vec_pretty(&snapshot)
                .map_err(|error| format!("failed to serialize benchmark report: {error}"))?;
            std::fs::write(&output_path, json)
                .map_err(|error| format!("failed to write benchmark report: {error}"))
        })();

        app.state::<lifecycle::CloseGuard>().confirm();
        match result {
            Ok(()) => {
                eprintln!(
                    "[sonicdb-benchmark] report written to {}",
                    output_path.display()
                );
                app.exit(0);
            }
            Err(error) => {
                eprintln!("SonicDB benchmark failed: {error}");
                app.exit(2);
            }
        }
    });
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    run_with_native_main_start(Instant::now(), SystemTime::now());
}

pub fn run_with_native_main_start(
    native_main_started_at: Instant,
    native_main_started_wall_clock: SystemTime,
) {
    let diagnostics = DiagnosticsState::new(native_main_started_at, native_main_started_wall_clock);
    if diagnostics.mode.benchmark_output.is_some() {
        // The harness cannot always learn this process's identity from the
        // outside: LaunchServices launches are not its children, and macOS
        // hides another process's environment. Announcing it here lets a
        // timed-out run be ended precisely instead of by matching the
        // executable path, which would also hit instances a person opened.
        eprintln!("[sonicdb-benchmark] pid {}", std::process::id());
    }
    let builder = tauri::Builder::default()
        .manage(diagnostics)
        .manage(lifecycle::CloseGuard::default())
        .manage(connections::ConnectionsState::default())
        .manage(queries::SessionManager::default())
        .manage(queries::csv_import_job::CsvImportState::default())
        .manage(metadata::MetadataManager::default())
        .manage(history::HistoryState::default())
        .manage(saved_queries::SavedQueriesState::default())
        .manage(ssh::SshManager::default())
        .manage(sql_files::SqlFileState::default());
    let builder = if app_updates_enabled() {
        builder.plugin(tauri_plugin_updater::Builder::new().build())
    } else {
        builder
    };
    #[cfg(target_os = "macos")]
    let builder = builder.menu(lifecycle::create_protected_menu);
    let app = builder
        .invoke_handler(tauri::generate_handler![
            editor_ready,
            diagnostics_snapshot,
            lifecycle::confirm_app_close,
            lifecycle::confirm_app_restart,
            app_updates_enabled,
            connections::list_connections,
            connections::set_connection_folder,
            connections::import_connection_profiles,
            connections::export_connection_profiles,
            aws::config::list_aws_profiles,
            aws::sso::aws_sso_status,
            aws::sso::sign_in_aws_sso,
            aws::discovery::discover_aws_databases,
            aws::discovery::discover_ssm_nodes,
            kube::list_kube_contexts,
            connections::read_ca_certificate_file,
            connections::save_connection,
            connections::delete_connection,
            connections::duplicate_connection,
            connections::test_connection,
            connections::cancel_connection_test,
            connections::list_databases,
            connections::choose_ssh_private_key,
            connections::choose_client_tls_file,
            connections::choose_connection_path,
            queries::execute_query,
            queries::explain_query,
            queries::reconnect_session,
            queries::query_safety,
            queries::analyze_clickhouse_query,
            queries::analyze_postgres_query,
            queries::analyze_redshift_query,
            queries::result_descriptor,
            queries::result_progress,
            queries::result_row_version,
            queries::result_edit_rows,
            queries::result_viewport,
            queries::sort_result_rows,
            queries::result_cell,
            queries::result_copy_cell,
            queries::result_copy_range,
            queries::result_find,
            queries::export_result_csv,
            diagram::export_er_diagram,
            queries::export_result_json,
            queries::export_query,
            queries::csv_import::prepare_csv_import,
            queries::csv_import::preview_csv_import,
            queries::csv_import::release_csv_import,
            queries::csv_import::csv_import_progress,
            queries::csv_import::cancel_csv_import,
            queries::csv_import::import_csv,
            queries::query_export_progress,
            queries::reveal_query_export,
            queries::cancel_query_export,
            queries::set_result_active,
            queries::release_result,
            queries::set_result_limits,
            queries::cancel_query,
            queries::session_snapshot,
            queries::close_session,
            queries::close_session_keep_results,
            queries::close_all_sessions,
            metadata::metadata_children,
            metadata::monitor::list_active_queries,
            metadata::diagnostics::database_diagnostics,
            metadata::monitor::cancel_active_query,
            metadata::monitor::terminate_session,
            metadata::metadata_refresh,
            metadata::metadata_search,
            metadata::metadata_search_path,
            metadata::metadata_ddl,
            metadata::metadata_object_definition,
            metadata::metadata_object_sql,
            metadata::metadata_relation,
            metadata::metadata_enum_labels,
            metadata::metadata_table_structure,
            metadata::metadata_column_types,
            metadata::metadata_disconnect,
            history::query_history_page,
            history::query_history_sql,
            history::query_history_retention,
            history::query_history_clear,
            saved_queries::saved_query_list,
            saved_queries::saved_query_sql,
            saved_queries::saved_query_save,
            saved_queries::saved_query_delete,
            sql_files::open_sql_file,
            sql_files::save_sql_file,
            sql_files::save_sql_file_as
        ])
        .setup(|app| {
            lifecycle::install(app.handle())?;
            // Browsing connections expire on their own, so a closed panel stops
            // holding one open rather than waiting for the next expansion.
            app.state::<metadata::MetadataManager>()
                .inner()
                .clone()
                .start_idle_sweeper();
            // A bastion session nobody is using expires the same way, so a
            // closed tab stops holding a login open.
            app.state::<ssh::SshManager>()
                .inner()
                .clone()
                .start_idle_sweeper();
            // Forwarded sessions are pinged so an idle forward is not dropped
            // by a load balancer, and a dead one is reported while idle.
            app.state::<queries::SessionManager>()
                .inner()
                .clone()
                .start_heartbeat(app.handle().clone());
            let window = app
                .get_webview_window("main")
                .ok_or("main webview window is missing")?;
            show_startup_window(&window)?;
            let state = app.state::<DiagnosticsState>();
            let window_shown_ms = state.lifecycle.mark_window_shown(Instant::now());
            if state.mode.benchmark_output.is_some() {
                eprintln!("[sonicdb-benchmark] native window shown at {window_shown_ms} ms");
            }
            Ok(())
        })
        .build({
            let mut context = tauri::generate_context!();
            if cfg!(debug_assertions) {
                context.config_mut().identifier = "com.sonicdb.app.dev".into();
            }
            context
        })
        .expect("error while building tauri application");

    app.run(lifecycle::handle_event);
}
