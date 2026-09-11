mod diagnostics;

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::protected_quit_menu_spec;

    #[test]
    fn protected_macos_quit_is_a_normal_menu_event() {
        let spec = protected_quit_menu_spec();
        assert_eq!(spec.id, "nimbledb.quit");
        assert_eq!(spec.accelerator, "CmdOrCtrl+Q");
    }
}

use diagnostics::{
    build_snapshot, measure_process_memory, snapshot_without_memory, DiagnosticSnapshot,
    DiagnosticsState,
};
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant, SystemTime};
use tauri::{Emitter, Manager};

#[cfg(target_os = "macos")]
struct ProtectedQuitMenuSpec {
    id: &'static str,
    accelerator: &'static str,
}

#[cfg(target_os = "macos")]
const fn protected_quit_menu_spec() -> ProtectedQuitMenuSpec {
    ProtectedQuitMenuSpec {
        id: "nimbledb.quit",
        accelerator: "CmdOrCtrl+Q",
    }
}

#[cfg(target_os = "macos")]
fn create_protected_menu<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
) -> tauri::Result<tauri::menu::Menu<R>> {
    use tauri::menu::{Menu, MenuItem, MenuItemKind};

    let quit_spec = protected_quit_menu_spec();
    let menu = Menu::default(app)?;
    let app_menu = menu
        .items()?
        .into_iter()
        .next()
        .and_then(|item| item.as_submenu().cloned())
        .ok_or_else(|| std::io::Error::other("default macOS application menu is missing"))?;
    let last_index = app_menu
        .items()?
        .len()
        .checked_sub(1)
        .ok_or_else(|| std::io::Error::other("default macOS application menu is empty"))?;
    let removed = app_menu
        .remove_at(last_index)?
        .ok_or_else(|| std::io::Error::other("default macOS Quit item is missing"))?;
    if !matches!(removed, MenuItemKind::Predefined(_)) {
        return Err(std::io::Error::other("default macOS Quit item changed type").into());
    }

    let quit = MenuItem::with_id(
        app,
        quit_spec.id,
        format!("Quit {}", app.package_info().name),
        true,
        Some(quit_spec.accelerator),
    )?;
    app_menu.append(&quit)?;
    Ok(menu)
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
        eprintln!("[nimbledb-benchmark] editor_ready command received");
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

#[tauri::command]
fn confirm_app_close(app: tauri::AppHandle, state: tauri::State<'_, DiagnosticsState>) {
    state.close_guard.confirm();
    app.exit(0);
}

fn request_app_close(app: &tauri::AppHandle) {
    let state = app.state::<DiagnosticsState>();
    if state.close_guard.begin_close_request() {
        let _ = app.emit("request-app-close", ());
    }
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
            Ok(()) => {
                eprintln!(
                    "[nimbledb-benchmark] report written to {}",
                    output_path.display()
                );
                app.exit(0);
            }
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
    let builder = tauri::Builder::default()
        .manage(DiagnosticsState::new(
            native_main_started_at,
            native_main_started_wall_clock,
        ))
        .plugin(tauri_plugin_opener::init());
    #[cfg(target_os = "macos")]
    let builder = builder.menu(create_protected_menu);
    let app = builder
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
            let state = app.state::<DiagnosticsState>();
            let window_shown_ms = state.lifecycle.mark_window_shown(Instant::now());
            if state.mode.benchmark_output.is_some() {
                eprintln!("[nimbledb-benchmark] native window shown at {window_shown_ms} ms");
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    app.run(|app_handle, event| match event {
        #[cfg(target_os = "macos")]
        tauri::RunEvent::MenuEvent(event)
            if event.id().as_ref() == protected_quit_menu_spec().id =>
        {
            request_app_close(app_handle);
        }
        tauri::RunEvent::WindowEvent {
            event: tauri::WindowEvent::CloseRequested { api, .. },
            ..
        } if !app_handle
            .state::<DiagnosticsState>()
            .close_guard
            .exit_allowed() =>
        {
            api.prevent_close();
            request_app_close(app_handle);
        }
        tauri::RunEvent::ExitRequested { api, .. }
            if !app_handle
                .state::<DiagnosticsState>()
                .close_guard
                .exit_allowed() =>
        {
            api.prevent_exit();
            request_app_close(app_handle);
        }
        _ => {}
    });
}
