//! Import data from the old application identifier before any stores open.
//! The source is retained so an interrupted import can be retried safely.

use rusqlite::{Connection, OpenFlags, MAIN_DB};
#[cfg(debug_assertions)]
use std::io::Write;
use std::{collections::HashMap, fs, path::Path, time::Duration};
use tauri::Manager;

const OLD_ID: &str = "com.nimbledb.app";
const NEW_ID: &str = "com.sonicdb.app";
const DATABASES: &[(&str, &str)] = &[
    ("connections", "profiles.sqlite3"),
    ("history", "history.sqlite3"),
    ("metadata", "metadata.sqlite3"),
];
const UI_KEYS: &[&str] = &[
    "nimbledb:workbench-layout:v1",
    "sidebar-folders",
    "transaction-warning-seconds",
];

#[tauri::command]
pub async fn previous_ui_settings<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
) -> Result<HashMap<String, String>, String> {
    if app.config().identifier != NEW_ID {
        return Ok(HashMap::new());
    }
    #[cfg(target_os = "macos")]
    {
        let webkit = app
            .path()
            .home_dir()
            .map_err(|error| format!("Could not locate previous UI settings: {error}"))?
            .join("Library/WebKit");
        tauri::async_runtime::spawn_blocking(move || {
            let mut settings = read_previous_webkit_settings(
                &webkit.join("com.nimbledb.app/WebsiteData/Default"),
            )?;
            // Development builds used the product name as WebKit's data
            // directory. Those settings are the freshest for a local user.
            settings.extend(read_previous_webkit_settings(
                &webkit.join("nimbledb/WebsiteData/Default"),
            )?);
            Ok(settings)
        })
        .await
        .map_err(|error| format!("Could not read previous UI settings: {error}"))?
    }
    #[cfg(not(target_os = "macos"))]
    Ok(HashMap::new())
}

#[cfg(target_os = "macos")]
fn read_previous_webkit_settings(root: &Path) -> Result<HashMap<String, String>, String> {
    let mut settings = HashMap::new();
    let Ok(groups) = fs::read_dir(root) else {
        return Ok(settings);
    };
    for group in groups.flatten() {
        let Ok(origins) = fs::read_dir(group.path()) else {
            continue;
        };
        for origin in origins.flatten() {
            let path = origin.path();
            let Ok(identity) = fs::read(path.join("origin")) else {
                continue;
            };
            if !identity
                .windows(b"tauri".len())
                .any(|part| part == b"tauri")
                || !identity
                    .windows(b"localhost".len())
                    .any(|part| part == b"localhost")
            {
                continue;
            }
            let database = path.join("LocalStorage/localstorage.sqlite3");
            if !database.is_file() {
                continue;
            }
            let connection =
                Connection::open_with_flags(database, OpenFlags::SQLITE_OPEN_READ_ONLY)
                    .map_err(|error| format!("Could not open previous UI settings: {error}"))?;
            for &key in UI_KEYS {
                let result = connection.query_row(
                    "SELECT value FROM ItemTable WHERE key = ?1",
                    [key],
                    |row| row.get::<_, Vec<u8>>(0),
                );
                let bytes = match result {
                    Ok(bytes) => bytes,
                    Err(rusqlite::Error::QueryReturnedNoRows) => continue,
                    Err(error) => {
                        return Err(format!("Could not read previous UI settings: {error}"))
                    }
                };
                if bytes.len() > 64 * 1024 || bytes.len() % 2 != 0 {
                    continue;
                }
                let units = bytes
                    .chunks_exact(2)
                    .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
                    .collect::<Vec<_>>();
                if let Ok(value) = String::from_utf16(&units) {
                    settings.insert(key.to_string(), value);
                }
            }
        }
    }
    Ok(settings)
}

pub fn import_previous_data<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> Result<(), String> {
    // Mock apps have unique identifiers; they must never touch the real data.
    if app.config().identifier != NEW_ID {
        return Ok(());
    }
    let current = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("Could not locate SonicDB data: {error}"))?;
    let parent = current
        .parent()
        .ok_or("Could not locate the previous application data directory")?;
    import_directories(&parent.join(OLD_ID), &current)
}

fn import_directories(previous: &Path, current: &Path) -> Result<(), String> {
    if !previous.is_dir() {
        return Ok(());
    }
    for &(folder, name) in DATABASES {
        import_database(
            &previous.join(folder).join(name),
            &current.join(folder).join(name),
        )?;
    }
    #[cfg(debug_assertions)]
    import_file(
        &previous.join("connections/dev-credentials.json"),
        &current.join("connections/dev-credentials.json"),
    )?;
    Ok(())
}

fn import_database(previous: &Path, current: &Path) -> Result<(), String> {
    if current.exists() {
        ensure_private_directory(current.parent().ok_or("Invalid SonicDB data path")?)?;
        return Ok(());
    }
    if !previous.exists() {
        return Ok(());
    }
    let directory = current.parent().ok_or("Invalid SonicDB data path")?;
    ensure_private_directory(directory)?;
    let temporary = directory.join(format!(
        ".{}.import-{}",
        current.file_name().unwrap().to_string_lossy(),
        uuid::Uuid::new_v4()
    ));
    let result = (|| {
        let source = Connection::open_with_flags(previous, OpenFlags::SQLITE_OPEN_READ_ONLY)
            .map_err(|error| {
                format!(
                    "Could not read previous database {}: {error}",
                    previous.display()
                )
            })?;
        source
            .busy_timeout(Duration::from_secs(5))
            .map_err(|error| error.to_string())?;
        // SQLite's online backup includes committed WAL pages while the old app is open.
        source.backup(MAIN_DB, &temporary, None).map_err(|error| {
            format!(
                "Could not import previous database {}: {error}",
                previous.display()
            )
        })?;
        let copied = Connection::open_with_flags(&temporary, OpenFlags::SQLITE_OPEN_READ_ONLY)
            .map_err(|error| error.to_string())?;
        let check: String = copied
            .query_row("PRAGMA quick_check", [], |row| row.get(0))
            .map_err(|error| error.to_string())?;
        if check != "ok" {
            return Err(format!(
                "The imported database {} did not pass integrity check",
                previous.display()
            ));
        }
        drop(copied);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&temporary, fs::Permissions::from_mode(0o600))
                .map_err(|error| error.to_string())?;
        }
        // A new profile/history file always wins. hard_link publishes the
        // complete snapshot without replacing a file another instance made.
        match fs::hard_link(&temporary, current) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => Ok(()),
            Err(error) => Err(format!(
                "Could not install SonicDB data {}: {error}",
                current.display()
            )),
        }
    })();
    let _ = fs::remove_file(&temporary);
    result
}

#[cfg(debug_assertions)]
fn import_file(previous: &Path, current: &Path) -> Result<(), String> {
    if !previous.exists() || current.exists() {
        return Ok(());
    }
    ensure_private_directory(current.parent().ok_or("Invalid SonicDB data path")?)?;
    let bytes = fs::read(previous)
        .map_err(|error| format!("Could not read previous development credentials: {error}"))?;
    let temporary =
        current.with_file_name(format!(".dev-credentials.import-{}", uuid::Uuid::new_v4()));
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let result = (|| {
        let mut file = options.open(&temporary).map_err(|error| {
            format!("Could not create SonicDB development credentials: {error}")
        })?;
        file.write_all(&bytes)
            .and_then(|_| file.sync_all())
            .map_err(|error| {
                format!("Could not import previous development credentials: {error}")
            })?;
        drop(file);
        match fs::hard_link(&temporary, current) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => Ok(()),
            Err(error) => Err(format!(
                "Could not install SonicDB development credentials: {error}"
            )),
        }
    })();
    let _ = fs::remove_file(&temporary);
    result
}

fn ensure_private_directory(directory: &Path) -> Result<(), String> {
    fs::create_dir_all(directory)
        .map_err(|error| format!("Could not create SonicDB data directory: {error}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(directory, fs::Permissions::from_mode(0o700))
            .map_err(|error| format!("Could not protect SonicDB data directory: {error}"))?;
    }
    Ok(())
}
