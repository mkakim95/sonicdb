mod diagnostics;

use diagnostics::{
    build_snapshot, measure_process_memory, snapshot_without_memory, DiagnosticSnapshot,
    DiagnosticsState,
};
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant, SystemTime};
use tauri::{Emitter, Manager};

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
    schedule_benchmark_report(&app, state.inner(), tab_count);

    if !state.mode.diagnostic_enabled {
        return Ok(snapshot_without_memory(state.inner(), tab_count));
    }
    let memory = tauri::async_runtime::spawn_blocking(measure_process_memory)
        .await
        .map_err(|error| format!("memory sampling task failed: {error}"))??;
    Ok(build_snapshot(state.inner(), tab_count, memory))
}

#[tauri::command]
fn confirm_app_close(app: tauri::AppHandle, state: tauri::State<'_, DiagnosticsState>) {
    state.close_guard.confirm();
    app.exit(0);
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

        state.close_guard.confirm();
        match result {
            Ok(()) => app.exit(0),
            Err(error) => {
                eprintln!("NimbleDB benchmark failed: {error}");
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
    let app = tauri::Builder::default()
        .manage(DiagnosticsState::new(
            native_main_started_at,
            native_main_started_wall_clock,
        ))
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![
            editor_ready,
            diagnostics_snapshot,
            confirm_app_close
        ])
        .setup(|app| {
            let window = app
                .get_webview_window("main")
                .ok_or("main webview window is missing")?;
            window.show()?;
            app.state::<DiagnosticsState>()
                .lifecycle
                .mark_window_shown(Instant::now());
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    app.run(|app_handle, event| {
        if let tauri::RunEvent::ExitRequested { api, .. } = event {
            let state = app_handle.state::<DiagnosticsState>();
            if !state.close_guard.exit_allowed() {
                api.prevent_exit();
                if state.close_guard.begin_close_request() {
                    let _ = app_handle.emit("request-app-close", ());
                }
            }
        }
    });
}
