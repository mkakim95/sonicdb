//! The private key is chosen by its path and read at connect time, so the
//! form needs a real path — something a web `<input type="file">` cannot give
//! it, since the File interface carries a name and bytes but never a location.
//! The panel is driven with the same AppKit binding the CSV export already
//! uses, so this costs no new dependency.

/// Ask the user for the private key. `None` means the panel was cancelled,
/// which is not an error.
#[cfg(target_os = "macos")]
async fn choose_file(
    app: &tauri::AppHandle,
    message: &'static str,
    start: Option<std::path::PathBuf>,
) -> Result<Option<String>, String> {
    let (sender, receiver) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        use objc2_app_kit::NSOpenPanel;
        use objc2_foundation::{NSString, NSURL};
        let path = objc2::MainThreadMarker::new().and_then(|main| {
            let panel = NSOpenPanel::openPanel(main);
            panel.setCanChooseFiles(true);
            panel.setCanChooseDirectories(false);
            panel.setAllowsMultipleSelection(false);
            // Keys live in `~/.ssh`, a dot-directory the panel hides by
            // default, so a picker that cannot show it is a picker that cannot
            // reach the usual key.
            panel.setShowsHiddenFiles(true);
            panel.setMessage(Some(&NSString::from_str(message)));
            panel.setPrompt(Some(&NSString::from_str("Choose")));
            if let Some(start) = start {
                if start.is_dir() {
                    let url = NSURL::fileURLWithPath_isDirectory(
                        &NSString::from_str(&start.to_string_lossy()),
                        true,
                    );
                    panel.setDirectoryURL(Some(&url));
                }
            }
            // AppKit's OK response is 1; anything else is a cancel.
            if panel.runModal() != 1 {
                return None;
            }
            panel
                .URL()
                .and_then(|url| url.path())
                .map(|path| path.to_string())
        });
        let _ = sender.send(path);
    })
    .map_err(|_| "Could not open the native file chooser.")?;
    receiver
        .await
        .map_err(|_| "The native file chooser was closed unexpectedly.".into())
}

#[cfg(not(target_os = "macos"))]
async fn choose_file(
    _app: &tauri::AppHandle,
    _message: &'static str,
    _start: Option<std::path::PathBuf>,
) -> Result<Option<String>, String> {
    Err("Choosing files is currently available on macOS. Type the full path instead.".into())
}

pub async fn choose_private_key(app: &tauri::AppHandle) -> Result<Option<String>, String> {
    choose_file(
        app,
        "Choose the SSH private key. It is read when connecting and never copied.",
        std::env::var_os("HOME").map(|home| std::path::PathBuf::from(home).join(".ssh")),
    )
    .await
}
pub async fn choose_tls_file(app: &tauri::AppHandle) -> Result<Option<String>, String> {
    choose_file(
        app,
        "Choose the client certificate or key. It is read when connecting and never copied.",
        std::env::var_os("HOME").map(|home| std::path::PathBuf::from(home).join(".postgresql")),
    )
    .await
}

pub async fn choose_ca_file(app: &tauri::AppHandle) -> Result<Option<String>, String> {
    choose_file(
        app,
        "Choose a PEM CA certificate or certificate bundle (.pem, .crt, or .cer).",
        None,
    )
    .await
}
