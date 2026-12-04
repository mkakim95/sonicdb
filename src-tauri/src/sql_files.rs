use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

const MAX_SQL_BYTES: usize = 1024 * 1024;

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum LineEnding {
    Lf,
    Crlf,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct SqlFileBinding {
    path: String,
    disk_revision: String,
    saved_text_hash: String,
    line_ending: LineEnding,
    bom: bool,
}

#[derive(Debug)]
struct OpenedSqlFile {
    text: String,
    file: SqlFileBinding,
    normalization_notice: bool,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum ConflictReason {
    Changed,
    Missing,
    NotRegular,
}

#[derive(Debug, Eq, PartialEq)]
enum SaveError {
    Conflict(ConflictReason),
    OtherOpenTab,
    NotWritable,
    Invalid,
    Io,
}

impl SaveError {
    fn message(&self) -> &'static str {
        match self {
            Self::Conflict(_) => {
                "The SQL file changed on disk. Save As to a different file or cancel."
            }
            Self::OtherOpenTab => "That file is already open in another SQL tab.",
            Self::NotWritable => "The SQL file is not writable. Save As to a different file.",
            Self::Invalid => "Choose a local .sql file and keep its content below 1 MiB.",
            Self::Io => "The SQL file could not be written. The editor draft is unchanged.",
        }
    }
}

#[cfg_attr(not(test), allow(dead_code))]
#[derive(Clone, Copy)]
enum WriteFault {
    BeforeReplace,
}

fn hash_bytes(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn valid_sql_extension(path: &Path) -> bool {
    path.extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| extension.eq_ignore_ascii_case("sql"))
}

fn read_limited(path: &Path) -> Result<Vec<u8>, SaveError> {
    let metadata = fs::metadata(path).map_err(|error| {
        if error.kind() == std::io::ErrorKind::NotFound {
            SaveError::Conflict(ConflictReason::Missing)
        } else {
            SaveError::Io
        }
    })?;
    if !metadata.is_file() {
        return Err(SaveError::Conflict(ConflictReason::NotRegular));
    }
    if metadata.len() > MAX_SQL_BYTES as u64 {
        return Err(SaveError::Invalid);
    }
    let mut bytes = Vec::new();
    File::open(path)
        .map_err(|_| SaveError::Io)?
        .take((MAX_SQL_BYTES + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|_| SaveError::Io)?;
    if bytes.len() > MAX_SQL_BYTES {
        return Err(SaveError::Invalid);
    }
    Ok(bytes)
}

fn read_sql_document(path: &Path) -> Result<OpenedSqlFile, String> {
    if !valid_sql_extension(path) {
        return Err("Choose a .sql file.".into());
    }
    let canonical = fs::canonicalize(path).map_err(|_| "The SQL file could not be opened.")?;
    if !valid_sql_extension(&canonical) || canonical.to_str().is_none() {
        return Err("Choose a .sql file.".into());
    }
    let bytes = read_limited(&canonical).map_err(|error| error.message())?;
    let bom = bytes.starts_with(&[0xef, 0xbb, 0xbf]);
    let body = if bom { &bytes[3..] } else { &bytes[..] };
    let original =
        std::str::from_utf8(body).map_err(|_| "The SQL file must use UTF-8 encoding.")?;
    if original.contains('\0') {
        return Err("The SQL file contains NUL characters.".into());
    }
    let without_crlf = original.replace("\r\n", "");
    if without_crlf.contains('\r') {
        return Err("The SQL file has unsupported line endings.".into());
    }
    let has_crlf = original.contains("\r\n");
    let has_lf = without_crlf.contains('\n');
    let mixed = has_crlf && has_lf;
    let line_ending = if has_crlf && !mixed {
        LineEnding::Crlf
    } else {
        LineEnding::Lf
    };
    let text = original.replace("\r\n", "\n");
    Ok(OpenedSqlFile {
        file: SqlFileBinding {
            path: canonical.to_string_lossy().into_owned(),
            disk_revision: hash_bytes(&bytes),
            saved_text_hash: hash_bytes(text.as_bytes()),
            line_ending,
            bom,
        },
        text,
        normalization_notice: mixed,
    })
}

fn validate_save_as_target(path: &Path, occupied: &[String]) -> Result<PathBuf, SaveError> {
    if !valid_sql_extension(path) {
        return Err(SaveError::Invalid);
    }
    let canonical = if path.exists() {
        fs::canonicalize(path).map_err(|_| SaveError::Io)?
    } else {
        let parent = path.parent().ok_or(SaveError::Invalid)?;
        fs::canonicalize(parent)
            .map_err(|_| SaveError::Io)?
            .join(path.file_name().ok_or(SaveError::Invalid)?)
    };
    if !valid_sql_extension(&canonical) || canonical.to_str().is_none() {
        return Err(SaveError::Invalid);
    }
    if occupied
        .iter()
        .any(|open| open == &canonical.to_string_lossy())
    {
        return Err(SaveError::OtherOpenTab);
    }
    Ok(canonical)
}

fn encode_sql(text: &str, ending: LineEnding, bom: bool) -> Result<Vec<u8>, SaveError> {
    if text.contains('\0') || text.contains('\r') {
        return Err(SaveError::Invalid);
    }
    let mut bytes = Vec::new();
    if bom {
        bytes.extend_from_slice(&[0xef, 0xbb, 0xbf]);
    }
    match ending {
        LineEnding::Lf => bytes.extend_from_slice(text.as_bytes()),
        LineEnding::Crlf => bytes.extend_from_slice(text.replace('\n', "\r\n").as_bytes()),
    }
    if bytes.len() > MAX_SQL_BYTES {
        return Err(SaveError::Invalid);
    }
    Ok(bytes)
}

fn current_revision(path: &Path) -> Result<Option<(String, fs::Metadata)>, SaveError> {
    match fs::symlink_metadata(path) {
        Ok(metadata) => {
            if !metadata.is_file() {
                return Err(SaveError::Conflict(ConflictReason::NotRegular));
            }
            ensure_existing_file_writable(path, &metadata)?;
            let bytes = read_limited(path)?;
            Ok(Some((hash_bytes(&bytes), metadata)))
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err(SaveError::Io),
    }
}

fn ensure_existing_file_writable(path: &Path, metadata: &fs::Metadata) -> Result<(), SaveError> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if metadata.permissions().mode() & 0o222 == 0 {
            return Err(SaveError::NotWritable);
        }
    }
    // Atomic replacement only needs permission on the parent directory. Open
    // the original without truncating it so its own permissions and ACLs still
    // decide whether Save is allowed.
    OpenOptions::new()
        .write(true)
        .open(path)
        .map(|_| ())
        .map_err(|error| match error.kind() {
            std::io::ErrorKind::PermissionDenied => SaveError::NotWritable,
            std::io::ErrorKind::NotFound => SaveError::Conflict(ConflictReason::Missing),
            _ => SaveError::Io,
        })
}

fn write_sql_document(
    path: &Path,
    text: &str,
    previous: Option<&SqlFileBinding>,
    fault: Option<WriteFault>,
) -> Result<SqlFileBinding, SaveError> {
    if !valid_sql_extension(path) {
        return Err(SaveError::Invalid);
    }
    let initial = current_revision(path)?;
    if let Some(previous) = previous {
        match &initial {
            None => return Err(SaveError::Conflict(ConflictReason::Missing)),
            Some((revision, _)) if revision != &previous.disk_revision => {
                return Err(SaveError::Conflict(ConflictReason::Changed));
            }
            _ => {}
        }
    }
    let ending = previous.map_or(LineEnding::Lf, |file| file.line_ending);
    let bom = previous.is_some_and(|file| file.bom);
    let bytes = encode_sql(text, ending, bom)?;
    let parent = path.parent().ok_or(SaveError::Invalid)?;
    let mut temporary = tempfile::NamedTempFile::new_in(parent).map_err(|_| SaveError::Io)?;
    temporary.write_all(&bytes).map_err(|_| SaveError::Io)?;
    if let Some((_, metadata)) = &initial {
        temporary
            .as_file()
            .set_permissions(metadata.permissions())
            .map_err(|_| SaveError::Io)?;
    }
    temporary.as_file().sync_all().map_err(|_| SaveError::Io)?;
    if fault.is_some() {
        return Err(SaveError::Io);
    }
    let latest = current_revision(path)?;
    if initial.as_ref().map(|item| &item.0) != latest.as_ref().map(|item| &item.0) {
        return Err(SaveError::Conflict(if latest.is_none() {
            ConflictReason::Missing
        } else {
            ConflictReason::Changed
        }));
    }
    temporary.persist(path).map_err(|_| SaveError::Io)?;
    Ok(SqlFileBinding {
        path: path.to_string_lossy().into_owned(),
        disk_revision: hash_bytes(&bytes),
        saved_text_hash: hash_bytes(text.as_bytes()),
        line_ending: ending,
        bom,
    })
}

#[derive(Clone, Default)]
pub struct SqlFileState {
    authorized: Arc<Mutex<HashSet<String>>>,
    busy: Arc<Mutex<HashSet<PathBuf>>>,
}
struct BusyPath {
    state: Arc<Mutex<HashSet<PathBuf>>>,
    path: PathBuf,
}
impl Drop for BusyPath {
    fn drop(&mut self) {
        self.state.lock().unwrap().remove(&self.path);
    }
}
impl SqlFileState {
    fn authorize(&self, selected: &str) {
        self.authorized.lock().unwrap().insert(selected.to_owned());
    }
    fn acquire(&self, path: &Path) -> Result<BusyPath, String> {
        let denied = "Choose this SQL file again with Open or Save As before saving.";
        let name = path.to_str().ok_or(denied)?;
        if !valid_sql_extension(path) || !self.authorized.lock().unwrap().contains(name) {
            return Err(denied.into());
        }
        // A directory in a previously selected path may have become a symlink.
        let parent = path.parent().ok_or(denied)?;
        if fs::canonicalize(parent).ok().as_deref() != Some(parent) {
            return Err(denied.into());
        }
        self.reserve(path)
    }
    fn reserve(&self, path: &Path) -> Result<BusyPath, String> {
        let mut busy = self.busy.lock().unwrap();
        if !busy.insert(path.to_path_buf()) {
            return Err("That SQL file is already being saved.".into());
        }
        Ok(BusyPath {
            state: self.busy.clone(),
            path: path.to_path_buf(),
        })
    }
}

#[derive(Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum OpenOutcome {
    Opened {
        text: String,
        file: SqlFileBinding,
        #[serde(rename = "normalizationNotice")]
        normalization_notice: bool,
    },
    AlreadyOpen {
        path: String,
    },
    Cancelled,
}

#[derive(Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum SaveOutcome {
    Saved { file: SqlFileBinding },
    Cancelled,
    Conflict { reason: ConflictReason },
}

#[cfg(target_os = "macos")]
pub(crate) async fn choose_open_path(app: &tauri::AppHandle) -> Result<Option<PathBuf>, String> {
    let (sender, receiver) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        use objc2_app_kit::NSOpenPanel;
        let selected = objc2::MainThreadMarker::new().and_then(|main| {
            let panel = NSOpenPanel::openPanel(main);
            panel.setCanChooseFiles(true);
            panel.setCanChooseDirectories(false);
            panel.setAllowsMultipleSelection(false);
            if panel.runModal() != 1 {
                return None;
            }
            panel
                .URL()
                .and_then(|url| url.path())
                .map(|path| PathBuf::from(path.to_string()))
        });
        let _ = sender.send(selected);
    })
    .map_err(|_| "Could not open native Open dialog.")?;
    receiver
        .await
        .map_err(|_| "Native Open dialog closed unexpectedly.".into())
}
#[cfg(not(target_os = "macos"))]
pub(crate) async fn choose_open_path(_app: &tauri::AppHandle) -> Result<Option<PathBuf>, String> {
    Err("Native SQL file dialogs are available on macOS.".into())
}

#[cfg(target_os = "macos")]
async fn choose_sql_destination(
    app: &tauri::AppHandle,
    suggested: &str,
) -> Result<Option<PathBuf>, String> {
    let (sender, receiver) = tokio::sync::oneshot::channel();
    let suggested = suggested.to_string();
    app.run_on_main_thread(move || {
        use objc2_app_kit::NSSavePanel;
        use objc2_foundation::{NSArray, NSString};
        let selected = objc2::MainThreadMarker::new().and_then(|main| {
            let panel = NSSavePanel::savePanel(main);
            // With an allowed extension, AppKit adds .sql to an extensionless
            // name before its own existing-file confirmation.
            let types = NSArray::from_retained_slice(&[NSString::from_str("sql")]);
            #[allow(deprecated)]
            panel.setAllowedFileTypes(Some(&types));
            panel.setAllowsOtherFileTypes(true);
            panel.setNameFieldStringValue(&NSString::from_str(&suggested));
            if panel.runModal() != 1 {
                return None;
            }
            panel
                .URL()
                .and_then(|url| url.path())
                .map(|path| PathBuf::from(path.to_string()))
        });
        let _ = sender.send(selected);
    })
    .map_err(|_| "Could not open native Save dialog.")?;
    receiver
        .await
        .map_err(|_| "Native Save dialog closed unexpectedly.".into())
}
#[cfg(not(target_os = "macos"))]
async fn choose_sql_destination(
    _app: &tauri::AppHandle,
    _suggested: &str,
) -> Result<Option<PathBuf>, String> {
    Err("Native SQL file dialogs are available on macOS.".into())
}

impl SqlFileState {
    fn open_selected(&self, path: &Path, occupied_paths: &[String]) -> Result<OpenOutcome, String> {
        if !valid_sql_extension(path) {
            return Err("Choose a .sql file.".into());
        }
        let canonical = fs::canonicalize(path).map_err(|_| "The SQL file could not be opened.")?;
        if !valid_sql_extension(&canonical) {
            return Err("Choose a .sql file.".into());
        }
        let canonical_path = canonical
            .to_str()
            .ok_or("Choose a UTF-8 SQL file path.")?
            .to_owned();
        if occupied_paths.iter().any(|open| open == &canonical_path) {
            self.authorize(&canonical_path);
            return Ok(OpenOutcome::AlreadyOpen {
                path: canonical_path,
            });
        }
        let opened = read_sql_document(&canonical)?;
        self.authorize(&opened.file.path);
        Ok(OpenOutcome::Opened {
            text: opened.text,
            file: opened.file,
            normalization_notice: opened.normalization_notice,
        })
    }

    fn save_bound(&self, file: &SqlFileBinding, text: &str) -> Result<SaveOutcome, String> {
        let path = Path::new(&file.path);
        let _guard = self.acquire(path)?;
        save_outcome(write_sql_document(path, text, Some(file), None))
    }

    fn save_selected(
        &self,
        selected: &Path,
        occupied: &[String],
        file: Option<&SqlFileBinding>,
        text: &str,
    ) -> Result<SaveOutcome, String> {
        let path = validate_save_as_target(selected, occupied).map_err(|e| e.message())?;
        let _guard = self.reserve(&path)?;
        let previous = file.filter(|source| Some(source.path.as_str()) == path.to_str());
        let outcome = save_outcome(write_sql_document(&path, text, previous, None))?;
        if let SaveOutcome::Saved { file } = &outcome {
            self.authorize(&file.path);
        }
        Ok(outcome)
    }
}

fn save_outcome(result: Result<SqlFileBinding, SaveError>) -> Result<SaveOutcome, String> {
    match result {
        Ok(file) => Ok(SaveOutcome::Saved { file }),
        Err(SaveError::Conflict(reason)) => Ok(SaveOutcome::Conflict { reason }),
        Err(error) => Err(error.message().into()),
    }
}

#[tauri::command]
pub async fn open_sql_file(
    app: tauri::AppHandle,
    state: tauri::State<'_, SqlFileState>,
    occupied_paths: Vec<String>,
) -> Result<OpenOutcome, String> {
    let Some(path) = choose_open_path(&app).await? else {
        return Ok(OpenOutcome::Cancelled);
    };
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || state.open_selected(&path, &occupied_paths))
        .await
        .map_err(|_| "The SQL file could not be opened.")?
}

#[tauri::command]
pub async fn save_sql_file(
    state: tauri::State<'_, SqlFileState>,
    file: SqlFileBinding,
    text: String,
) -> Result<SaveOutcome, String> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || state.save_bound(&file, &text))
        .await
        .map_err(|_| "The SQL file could not be saved.")?
}

#[tauri::command]
pub async fn save_sql_file_as(
    app: tauri::AppHandle,
    state: tauri::State<'_, SqlFileState>,
    suggested_name: String,
    text: String,
    file: Option<SqlFileBinding>,
    occupied_paths: Vec<String>,
) -> Result<SaveOutcome, String> {
    let suggested = if suggested_name.to_ascii_lowercase().ends_with(".sql") {
        suggested_name
    } else {
        format!("{suggested_name}.sql")
    };
    let Some(selected) = choose_sql_destination(&app, &suggested).await? else {
        return Ok(SaveOutcome::Cancelled);
    };
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        state.save_selected(&selected, &occupied_paths, file.as_ref(), &text)
    })
    .await
    .map_err(|_| "The SQL file could not be saved.")?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn sql_files_open_serializes_normalization_notice_for_frontend() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("mixed.sql");
        fs::write(&path, b"a\r\nb\n").unwrap();
        let result = SqlFileState::default().open_selected(&path, &[]).unwrap();
        let value = serde_json::to_value(result).unwrap();
        assert_eq!(value["status"], "opened");
        assert_eq!(value["normalizationNotice"], true);
        assert!(value.get("normalization_notice").is_none());
    }

    #[test]
    fn sql_files_open_utf8_bom_endings_and_reject_unsafe_inputs() {
        let dir = tempfile::tempdir().unwrap();
        for (name, bytes, expected, ending, bom, notice) in [
            ("empty.sql", &b""[..], "", LineEnding::Lf, false, false),
            (
                "unicode.SQL",
                "\u{feff}SELECT '中';\r\n".as_bytes(),
                "SELECT '中';\n",
                LineEnding::Crlf,
                true,
                false,
            ),
            (
                "mixed.sql",
                &b"a\r\nb\n"[..],
                "a\nb\n",
                LineEnding::Lf,
                false,
                true,
            ),
        ] {
            let path = dir.path().join(name);
            fs::write(&path, bytes).unwrap();
            let opened = read_sql_document(&path).unwrap();
            assert_eq!(opened.text, expected);
            assert_eq!(opened.file.line_ending, ending);
            assert_eq!(opened.file.bom, bom);
            assert_eq!(opened.normalization_notice, notice);
            assert_eq!(
                opened.file.path,
                fs::canonicalize(&path).unwrap().to_string_lossy()
            );
        }
        for (name, bytes) in [
            ("invalid.sql", &b"\xff"[..]),
            ("utf16.sql", &b"\xff\xfeS\0"[..]),
            ("nul.sql", &b"a\0b"[..]),
            ("cr.sql", &b"a\rb"[..]),
        ] {
            let path = dir.path().join(name);
            fs::write(&path, bytes).unwrap();
            assert!(read_sql_document(&path).is_err(), "{name}");
        }
        let large = dir.path().join("large.sql");
        fs::write(&large, vec![b'x'; MAX_SQL_BYTES + 1]).unwrap();
        assert!(read_sql_document(&large).is_err());
        let directory = dir.path().join("directory.sql");
        fs::create_dir(&directory).unwrap();
        assert!(read_sql_document(&directory).is_err());
        #[cfg(unix)]
        {
            let fifo = dir.path().join("fifo.sql");
            assert!(std::process::Command::new("mkfifo")
                .arg(&fifo)
                .status()
                .unwrap()
                .success());
            assert!(read_sql_document(&fifo).is_err());
        }
        let wrong = dir.path().join("wrong.txt");
        fs::write(&wrong, b"select 1").unwrap();
        assert!(read_sql_document(&wrong).is_err());
    }

    #[test]
    fn sql_files_save_preserves_format_and_detects_external_changes() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("draft.sql");
        fs::write(&path, b"\xef\xbb\xbfSELECT 1;\r\n").unwrap();
        let opened = read_sql_document(&path).unwrap();
        let saved = write_sql_document(&path, "SELECT 2;\n", Some(&opened.file), None).unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"\xef\xbb\xbfSELECT 2;\r\n");
        assert_eq!(saved.saved_text_hash, hash_bytes(b"SELECT 2;\n"));

        fs::write(&path, b"external\n").unwrap();
        assert_eq!(
            write_sql_document(&path, "local\n", Some(&saved), None).unwrap_err(),
            SaveError::Conflict(ConflictReason::Changed)
        );
        assert_eq!(fs::read(&path).unwrap(), b"external\n");
        fs::remove_file(&path).unwrap();
        assert_eq!(
            write_sql_document(&path, "local\n", Some(&saved), None).unwrap_err(),
            SaveError::Conflict(ConflictReason::Missing)
        );
    }

    #[test]
    fn sql_files_write_failure_leaves_source_and_rejects_other_open_target() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("source.sql");
        fs::write(&path, b"original").unwrap();
        let opened = read_sql_document(&path).unwrap();
        assert!(write_sql_document(
            &path,
            "changed",
            Some(&opened.file),
            Some(WriteFault::BeforeReplace)
        )
        .is_err());
        assert_eq!(fs::read(&path).unwrap(), b"original");
        let other = dir.path().join("other.sql");
        fs::write(&other, b"other").unwrap();
        assert_eq!(
            validate_save_as_target(
                &other,
                &[fs::canonicalize(&other)
                    .unwrap()
                    .to_string_lossy()
                    .to_string()]
            )
            .unwrap_err(),
            SaveError::OtherOpenTab
        );
        assert_eq!(fs::read(&other).unwrap(), b"other");
    }

    #[test]
    fn security_unselected_sql_file_has_no_save_permission() {
        let state = SqlFileState::default();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("unselected.sql");
        assert!(state.acquire(&path).is_err());
        fs::write(&path, b"").unwrap();
        assert!(state.acquire(&path).is_err());
    }

    #[test]
    fn security_picker_grants_bound_saves_and_restored_tabs_require_reselection() {
        let state = SqlFileState::default();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("draft.sql");
        let SaveOutcome::Saved { file } = state.save_selected(&path, &[], None, "one").unwrap()
        else {
            panic!("expected saved binding")
        };
        let SaveOutcome::Saved { file } = state.save_bound(&file, "two").unwrap() else {
            panic!("expected bound save")
        };
        let restarted = SqlFileState::default();
        assert!(restarted.save_bound(&file, "three").is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), "two");
        assert!(matches!(
            restarted
                .open_selected(&path, std::slice::from_ref(&file.path))
                .unwrap(),
            OpenOutcome::AlreadyOpen { .. }
        ));
        assert!(matches!(
            restarted.save_bound(&file, "three").unwrap(),
            SaveOutcome::Saved { .. }
        ));
        let reopened = SqlFileState::default();
        let OpenOutcome::Opened { file, .. } = reopened.open_selected(&path, &[]).unwrap() else {
            panic!("expected opened binding")
        };
        assert!(matches!(
            reopened.save_bound(&file, "four").unwrap(),
            SaveOutcome::Saved { .. }
        ));
        assert_eq!(fs::read_to_string(&path).unwrap(), "four");
    }

    #[test]
    fn sql_files_busy_path_is_released_after_each_operation() {
        let state = SqlFileState::default();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().canonicalize().unwrap().join("selected.sql");
        let path = path.as_path();
        state.authorize(path.to_str().unwrap());
        let first = state.acquire(path).unwrap();
        assert!(state.acquire(path).is_err());
        drop(first);
        assert!(state.acquire(path).is_ok());
    }

    #[test]
    fn sql_files_reopening_an_occupied_path_does_not_read_over_its_draft() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("draft.sql");
        fs::write(&path, b"SELECT 1").unwrap();
        let original = read_sql_document(&path).unwrap();
        fs::write(&path, b"\xff").unwrap();
        let result = SqlFileState::default()
            .open_selected(&path, std::slice::from_ref(&original.file.path))
            .unwrap();
        assert!(
            matches!(result, OpenOutcome::AlreadyOpen { path: reopened } if reopened == original.file.path)
        );
    }

    #[cfg(unix)]
    #[test]
    fn sql_files_symlink_binds_to_target_and_readonly_is_not_bypassed() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("target.sql");
        let link = dir.path().join("link.sql");
        fs::write(&target, b"before").unwrap();
        symlink(&target, &link).unwrap();
        let opened = read_sql_document(&link).unwrap();
        assert_eq!(
            opened.file.path,
            fs::canonicalize(&target).unwrap().to_string_lossy()
        );
        write_sql_document(&target, "after", Some(&opened.file), None).unwrap();
        assert!(link.symlink_metadata().unwrap().file_type().is_symlink());
        assert_eq!(fs::read(&link).unwrap(), b"after");

        let text_target = dir.path().join("other.txt");
        let sql_link = dir.path().join("alias.sql");
        fs::write(&text_target, b"SELECT 1").unwrap();
        symlink(&text_target, &sql_link).unwrap();
        assert!(read_sql_document(&sql_link).is_err());
        assert!(validate_save_as_target(&sql_link, &[]).is_err());
        assert_eq!(fs::read(&text_target).unwrap(), b"SELECT 1");

        fs::set_permissions(&target, fs::Permissions::from_mode(0o444)).unwrap();
        let mut readonly = read_sql_document(&target).unwrap();
        readonly.file.disk_revision.clear();
        assert_eq!(
            write_sql_document(&target, "no", Some(&readonly.file), None).unwrap_err(),
            SaveError::NotWritable
        );
        assert_eq!(fs::read(&target).unwrap(), b"after");

        // The owner cannot write even though another class has a write bit.
        fs::set_permissions(&target, fs::Permissions::from_mode(0o460)).unwrap();
        let readonly = read_sql_document(&target).unwrap();
        assert_eq!(
            write_sql_document(&target, "no", Some(&readonly.file), None).unwrap_err(),
            SaveError::NotWritable
        );
        assert_eq!(fs::read(&target).unwrap(), b"after");
    }
}
