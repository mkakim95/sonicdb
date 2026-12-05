use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{Emitter, Manager};

#[derive(Default)]
pub struct CloseGuard {
    exit_allowed: AtomicBool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NativeTerminationDecision {
    Cancel,
    Proceed,
}

impl CloseGuard {
    pub fn begin_close_request(&self) -> bool {
        !self.exit_allowed()
    }

    pub fn confirm(&self) {
        self.exit_allowed.store(true, Ordering::Release);
    }

    pub fn exit_allowed(&self) -> bool {
        self.exit_allowed.load(Ordering::Acquire)
    }

    pub fn native_termination_decision(&self) -> NativeTerminationDecision {
        if self.exit_allowed() {
            NativeTerminationDecision::Proceed
        } else {
            NativeTerminationDecision::Cancel
        }
    }
}

#[cfg(target_os = "macos")]
mod macos_termination {
    use super::{request_app_close, CloseGuard, NativeTerminationDecision};
    use objc2::{
        runtime::{AnyObject, ClassBuilder, Sel},
        sel,
    };
    use objc2_app_kit::{NSApplication, NSApplicationTerminateReply};
    use std::sync::OnceLock;
    use tauri::Manager;

    static APP_HANDLE: OnceLock<tauri::AppHandle<tauri::Wry>> = OnceLock::new();

    pub fn install(app: &tauri::AppHandle<tauri::Wry>) -> Result<(), String> {
        APP_HANDLE
            .set(app.clone())
            .map_err(|_| "macOS termination guard was installed more than once".to_string())?;

        let main_thread = objc2::MainThreadMarker::new().ok_or_else(|| {
            "macOS termination guard must be installed on the main thread".to_string()
        })?;
        let application = NSApplication::sharedApplication(main_thread);
        let delegate = application
            .delegate()
            .ok_or_else(|| "Tao macOS application delegate is missing".to_string())?;
        let delegate_object = AsRef::<AnyObject>::as_ref(&*delegate);
        let tao_delegate_class = delegate_object.class();
        let mut subclass = ClassBuilder::new(c"SonicDBTaoAppDelegate", tao_delegate_class)
            .ok_or_else(|| "SonicDB macOS delegate subclass already exists".to_string())?;
        unsafe {
            subclass.add_method(
                sel!(applicationShouldTerminate:),
                application_should_terminate
                    as extern "C-unwind" fn(_, _, _) -> NSApplicationTerminateReply,
            );
        }
        let subclass = subclass.register();
        let previous_class = unsafe { AnyObject::set_class(delegate_object, subclass) };
        if previous_class != tao_delegate_class {
            return Err("macOS application delegate changed during guard installation".into());
        }
        // AppKit may cache which optional delegate selectors are implemented when the
        // delegate is assigned. Reassign the same retained Tao delegate after changing
        // its runtime class so Dock Quit observes applicationShouldTerminate:.
        application.setDelegate(Some(&delegate));
        Ok(())
    }

    extern "C-unwind" fn application_should_terminate(
        _delegate: &AnyObject,
        _selector: Sel,
        _application: &NSApplication,
    ) -> NSApplicationTerminateReply {
        let Some(app) = APP_HANDLE.get() else {
            return NSApplicationTerminateReply::TerminateCancel;
        };
        match app.state::<CloseGuard>().native_termination_decision() {
            NativeTerminationDecision::Proceed => NSApplicationTerminateReply::TerminateNow,
            NativeTerminationDecision::Cancel => {
                request_app_close(app);
                NSApplicationTerminateReply::TerminateCancel
            }
        }
    }
}

#[cfg(target_os = "macos")]
struct ProtectedQuitMenuSpec {
    id: &'static str,
    accelerator: &'static str,
}

#[cfg(target_os = "macos")]
const fn protected_quit_menu_spec() -> ProtectedQuitMenuSpec {
    ProtectedQuitMenuSpec {
        id: "sonicdb.quit",
        accelerator: "CmdOrCtrl+Q",
    }
}

#[cfg(target_os = "macos")]
fn sql_file_action_for_menu_id(id: &str) -> Option<&'static str> {
    match id {
        "sonicdb.file.open" => Some("open"),
        "sonicdb.file.save" => Some("save"),
        "sonicdb.file.save-as" => Some("saveAs"),
        _ => None,
    }
}

#[cfg(target_os = "macos")]
pub fn create_protected_menu<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
) -> tauri::Result<tauri::menu::Menu<R>> {
    use tauri::menu::{Menu, MenuItem, MenuItemKind, Submenu};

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
    let file_menu = menu
        .items()?
        .into_iter()
        .nth(1)
        .and_then(|item| item.as_submenu().cloned())
        .ok_or_else(|| std::io::Error::other("default macOS File menu is missing"))?;
    let open = MenuItem::with_id(
        app,
        "sonicdb.file.open",
        "Open SQL File…",
        true,
        Some("CmdOrCtrl+Shift+O"),
    )?;
    let save = MenuItem::with_id(
        app,
        "sonicdb.file.save",
        "Save SQL File",
        true,
        Some("CmdOrCtrl+S"),
    )?;
    let save_as = MenuItem::with_id(
        app,
        "sonicdb.file.save-as",
        "Save SQL File As…",
        true,
        Some("CmdOrCtrl+Shift+S"),
    )?;
    let command = |id: &str, label: &str, key: Option<&str>| {
        MenuItem::with_id(app, format!("sonicdb.workbench.{id}"), label, true, key)
    };
    app_menu.insert(
        &command("settings", "Settings…", Some("CmdOrCtrl+Comma"))?,
        2,
    )?;
    let new_tab = command("newTab", "New SQL Tab", Some("CmdOrCtrl+T"))?;
    file_menu.insert_items(&[&new_tab, &open, &save, &save_as], 0)?;
    let view = menu
        .items()?
        .into_iter()
        .nth(3)
        .and_then(|item| item.as_submenu().cloned())
        .ok_or_else(|| std::io::Error::other("default macOS View menu is missing"))?;
    view.insert(
        &command(
            "toggleTree",
            "Toggle Connection Tree",
            Some("CmdOrCtrl+Shift+B"),
        )?,
        0,
    )?;
    view.insert(&command("palette", "Command Palette…", None)?, 1)?;
    let query = Submenu::new(app, "Query", true)?;
    // Keep Enter with the webview, where it can also apply edits and submit fields.
    for (id, label, key) in [
        ("run", "Run Current Query or Selection", None),
        ("runAll", "Run Entire Script", None),
        ("cancel", "Stop Query", None),
        ("format", "Format SQL", Some("Alt+CmdOrCtrl+L")),
        ("queryHistory", "Query History…", Some("Alt+CmdOrCtrl+Y")),
        ("savedQueries", "Saved Queries…", Some("Alt+CmdOrCtrl+S")),
    ] {
        query.append(&command(id, label, key)?)?;
    }
    let go = Submenu::new(app, "Go", true)?;
    for (id, label, key) in [
        (
            "previousTab",
            "Previous Tab",
            Some("Shift+CmdOrCtrl+BracketLeft"),
        ),
        ("nextTab", "Next Tab", Some("Shift+CmdOrCtrl+BracketRight")),
        ("recentTabs", "Recent Tabs…", None),
        ("goToTable", "Go to Table…", Some("CmdOrCtrl+O")),
        (
            "focusSidebarSearch",
            "Focus Explorer Search",
            Some("CmdOrCtrl+Shift+F"),
        ),
    ] {
        go.append(&command(id, label, key)?)?;
    }
    menu.insert_items(&[&query, &go], 4)?;
    Ok(menu)
}

#[tauri::command]
pub async fn confirm_app_close(app: tauri::AppHandle) {
    let _ = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        crate::history::flush_pending(&app),
    )
    .await;
    crate::ssm::kill_all_children();
    crate::kube::kill_all_children();
    app.state::<CloseGuard>().confirm();
    app.exit(0);
}

#[tauri::command]
pub async fn confirm_app_restart(app: tauri::AppHandle) {
    let _ = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        crate::history::flush_pending(&app),
    )
    .await;
    crate::ssm::kill_all_children();
    crate::kube::kill_all_children();
    app.state::<CloseGuard>().confirm();
    app.restart();
}

fn request_app_close(app: &tauri::AppHandle) {
    let state = app.state::<CloseGuard>();
    if state.begin_close_request() {
        let _ = app.emit("request-app-close", ());
    }
}

pub fn install(app: &tauri::AppHandle) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    macos_termination::install(app)?;
    #[cfg(not(target_os = "macos"))]
    let _ = app;
    Ok(())
}

pub fn handle_event(app_handle: &tauri::AppHandle, event: tauri::RunEvent) {
    match event {
        #[cfg(target_os = "macos")]
        tauri::RunEvent::MenuEvent(event)
            if event.id().as_ref() == protected_quit_menu_spec().id =>
        {
            request_app_close(app_handle);
        }
        #[cfg(target_os = "macos")]
        tauri::RunEvent::MenuEvent(event)
            if sql_file_action_for_menu_id(event.id().as_ref()).is_some() =>
        {
            let _ = app_handle.emit(
                "sql-file-action",
                sql_file_action_for_menu_id(event.id().as_ref()).unwrap(),
            );
        }
        #[cfg(target_os = "macos")]
        tauri::RunEvent::MenuEvent(event) => {
            if let Some(action) = event.id().as_ref().strip_prefix("sonicdb.workbench.") {
                let _ = app_handle.emit("workbench-action", action);
            }
        }
        tauri::RunEvent::WindowEvent {
            event: tauri::WindowEvent::CloseRequested { api, .. },
            ..
        } if !app_handle.state::<CloseGuard>().exit_allowed() => {
            api.prevent_close();
            request_app_close(app_handle);
        }
        tauri::RunEvent::ExitRequested { api, .. }
            if !app_handle.state::<CloseGuard>().exit_allowed() =>
        {
            api.prevent_exit();
            request_app_close(app_handle);
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::{CloseGuard, NativeTerminationDecision};

    #[test]
    fn close_confirmation_is_idempotent_and_unconfirmed_requests_can_repeat() {
        let guard = CloseGuard::default();
        assert!(!guard.exit_allowed());
        assert_eq!(
            guard.native_termination_decision(),
            NativeTerminationDecision::Cancel
        );
        assert!(guard.begin_close_request());
        assert!(guard.begin_close_request());

        guard.confirm();
        guard.confirm();
        assert!(guard.exit_allowed());
        assert_eq!(
            guard.native_termination_decision(),
            NativeTerminationDecision::Proceed
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn protected_macos_quit_is_a_normal_menu_event() {
        use super::protected_quit_menu_spec;

        let spec = protected_quit_menu_spec();
        assert_eq!(spec.id, "sonicdb.quit");
        assert_eq!(spec.accelerator, "CmdOrCtrl+Q");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn sql_file_menu_ids_have_distinct_actions() {
        use super::sql_file_action_for_menu_id;
        assert_eq!(
            sql_file_action_for_menu_id("sonicdb.file.open"),
            Some("open")
        );
        assert_eq!(
            sql_file_action_for_menu_id("sonicdb.file.save"),
            Some("save")
        );
        assert_eq!(
            sql_file_action_for_menu_id("sonicdb.file.save-as"),
            Some("saveAs")
        );
        assert_eq!(sql_file_action_for_menu_id("sonicdb.quit"), None);
    }
}
