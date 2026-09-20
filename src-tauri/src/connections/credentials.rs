pub trait CredentialStore: Send + Sync {
    fn get(&self, reference: &str) -> Result<String, String>;
    fn set(&self, reference: &str, password: &str) -> Result<(), String>;
    fn delete(&self, reference: &str) -> Result<(), String>;
}

pub struct OsCredentialStore;

/// What the user is told when nothing is saved for a connection. Shared, so
/// the development store and the keychain cannot drift apart on it.
#[cfg(any(target_os = "macos", debug_assertions))]
const MISSING_PASSWORD: &str = "No password is saved for this connection. Enter it again.";

#[cfg(target_os = "macos")]
const SERVICE: &str = "com.nimbledb.app.connections";

/// How long a read may stand in front of the system's Keychain confirmation
/// dialog. The dialog outlives the wait, so an answer given after it still
/// reaches the entry's access list and the next read finds it there.
#[cfg(target_os = "macos")]
const CONFIRMATION_WAIT: std::time::Duration = std::time::Duration::from_secs(20);

/// The macOS Security statuses this module has to tell apart, because each one
/// leaves the user with something different to do.
#[cfg(target_os = "macos")]
mod status {
    pub const USER_CANCELED: i32 = -128;
    pub const AUTH_FAILED: i32 = -25293;
    pub const ITEM_NOT_FOUND: i32 = -25300;
    pub const INTERACTION_NOT_ALLOWED: i32 = -25308;
}

#[cfg(target_os = "macos")]
static GATE: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[cfg(target_os = "macos")]
fn gate() -> Result<std::sync::MutexGuard<'static, ()>, String> {
    GATE.lock()
        .map_err(|_| "Keychain access is unavailable. Restart NimbleDB.".into())
}

#[cfg(target_os = "macos")]
fn with_keychain<T>(action: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
    use security_framework::os::macos::keychain::SecKeychain;
    let _gate = gate()?;
    // This is a process-local API policy, not a change to Keychain ACLs or
    // system trust. Denied/locked credentials must return an error rather than
    // pinning a blocking worker behind an unseen authentication dialog.
    let previously_allowed = SecKeychain::user_interaction_allowed()
        .map_err(|_| "Could not determine Keychain access policy.")?;
    let _restore = if previously_allowed {
        Some(
            SecKeychain::disable_user_interaction()
                .map_err(|_| "Could not initialize non-interactive Keychain access.")?,
        )
    } else {
        None
    };
    action()
}
#[cfg(target_os = "macos")]
fn entry(reference: &str) -> Result<keyring::Entry, String> {
    super::model::validate_id(reference)?;
    keyring::Entry::new(SERVICE, reference)
        .map_err(|_| "Could not open macOS Keychain. Unlock it and try again.".into())
}

/// Why a saved password did not come back. The system's status is kept as the
/// number it is, because what the user can do about it differs per code.
#[cfg(target_os = "macos")]
enum ReadFailure {
    Status(i32),
    NotText,
}

#[cfg(target_os = "macos")]
fn read(reference: &str) -> Result<String, ReadFailure> {
    use security_framework::os::macos::keychain::{SecKeychain, SecPreferencesDomain};
    use security_framework::os::macos::passwords::find_generic_password;
    // The keychain and the call `set` writes through, so a read cannot miss an
    // entry this app created, and reports the system's own status rather than
    // collapsing every cause into a single message.
    let keychain = SecKeychain::default_for_domain(SecPreferencesDomain::User)
        .map_err(|error| ReadFailure::Status(error.code()))?;
    let (secret, _item) = find_generic_password(Some(&[keychain]), SERVICE, reference)
        .map_err(|error| ReadFailure::Status(error.code()))?;
    String::from_utf8(secret.to_vec()).map_err(|_| ReadFailure::NotText)
}

/// Whether the system would settle this refusal by asking the user. The entry
/// exists, but this process is not on its access list — which every ad-hoc
/// developer rebuild produces, since Keychain identifies an unsigned build by
/// its contents — or the Keychain is locked. A non-interactive read cannot tell
/// those apart, and the same dialog covers both.
#[cfg(target_os = "macos")]
fn needs_confirmation(failure: &ReadFailure) -> bool {
    matches!(
        failure,
        ReadFailure::Status(status::INTERACTION_NOT_ALLOWED | status::AUTH_FAILED)
    )
}

/// Read once more with the system dialog allowed: off the non-interactive
/// policy, and off this thread, so a dialog nobody answers cannot hold the
/// caller for longer than `CONFIRMATION_WAIT`.
#[cfg(target_os = "macos")]
fn read_with_confirmation(reference: &str) -> Result<String, String> {
    let _gate = gate()?;
    let (answer, wait) = std::sync::mpsc::channel();
    let wanted = reference.to_string();
    std::thread::Builder::new()
        .name("keychain-confirmation".into())
        .spawn(move || {
            let _ = answer.send(read(&wanted));
        })
        .map_err(|_| "Could not ask macOS for access to the saved password.")?;
    match wait.recv_timeout(CONFIRMATION_WAIT) {
        Ok(Ok(secret)) => Ok(secret),
        Ok(Err(failure)) => Err(explain(failure)),
        Err(_) => Err("macOS asked whether NimbleDB may use the saved password and the request is still unanswered. Answer it — Always Allow settles it for this build — or enter the password again.".into()),
    }
}

#[cfg(target_os = "macos")]
fn explain(failure: ReadFailure) -> String {
    match failure {
        ReadFailure::Status(status::ITEM_NOT_FOUND) => MISSING_PASSWORD.into(),
        ReadFailure::Status(status::USER_CANCELED | status::AUTH_FAILED) => {
            "macOS did not allow NimbleDB to use the saved password. Try again and allow it, or enter the password again.".into()
        }
        ReadFailure::Status(code) => format!(
            "macOS Keychain did not return the saved password (error {code}). Unlock the Keychain and try again, or enter the password again."
        ),
        ReadFailure::NotText => {
            "The saved password is not stored as text and cannot be used. Enter it again.".into()
        }
    }
}

#[cfg(target_os = "macos")]
impl CredentialStore for OsCredentialStore {
    fn get(&self, reference: &str) -> Result<String, String> {
        super::model::validate_id(reference)?;
        match with_keychain(|| Ok(read(reference)))? {
            Ok(secret) => Ok(secret),
            // The password is there, and the system has a question about it
            // worth putting to the user: answered once, a saved password
            // survives the rebuild that invalidated this build's access, where
            // a prompt-free refusal sent them back to the password field after
            // every rebuild.
            Err(failure) if needs_confirmation(&failure) => read_with_confirmation(reference),
            Err(failure) => Err(explain(failure)),
        }
    }
    fn set(&self, reference: &str, password: &str) -> Result<(), String> {
        with_keychain(|| {
            entry(reference)?.set_password(password).map_err(|_| {
                "Could not save the password in macOS Keychain. Unlock it and try again.".into()
            })
        })
    }
    fn delete(&self, reference: &str) -> Result<(), String> {
        super::model::validate_id(reference)?;
        with_keychain(|| {
            // Delete by attributes; keyring's legacy delete first reads the
            // password, which needlessly requests access to its secret data.
            match security_framework::passwords::delete_generic_password(SERVICE, reference) {
                Ok(()) => Ok(()),
                Err(error) if error.code() == status::ITEM_NOT_FOUND => Ok(()),
                Err(_) => Err("Could not remove the password from macOS Keychain.".into()),
            }
        })
    }
}

#[cfg(not(target_os = "macos"))]
impl CredentialStore for OsCredentialStore {
    fn get(&self, _: &str) -> Result<String, String> {
        Err("Credential storage is currently supported on macOS only.".into())
    }
    fn set(&self, _: &str, _: &str) -> Result<(), String> {
        Err("Credential storage is currently supported on macOS only.".into())
    }
    fn delete(&self, _: &str) -> Result<(), String> {
        Err("Credential storage is currently supported on macOS only.".into())
    }
}

/// Where a development build keeps connection passwords instead of the OS
/// keychain.
///
/// An ad-hoc developer build has no stable code identity — macOS knows it by
/// the hash of the binary — so every rebuild reads as a different application
/// and the system asks again for access to entries the previous build saved.
/// A debug build therefore keeps its passwords beside the profiles instead,
/// where a rebuild costs nothing. The code is compiled only into debug builds,
/// because the secrets are plain text behind nothing but file permissions.
#[cfg(debug_assertions)]
pub struct DevCredentialStore {
    file: std::path::PathBuf,
}

#[cfg(debug_assertions)]
const DEV_WARNING: &str =
    "NimbleDB development build. These passwords are plain text, not keychain entries.";

#[cfg(debug_assertions)]
const DEV_UNAVAILABLE: &str = "Could not reach the development credential file.";

#[cfg(debug_assertions)]
#[derive(Default, serde::Serialize, serde::Deserialize)]
struct DevSecrets {
    // Carried in the file itself, so opening it says what it is without a
    // reader having to find this module first.
    warning: String,
    secrets: std::collections::BTreeMap<String, String>,
}

#[cfg(debug_assertions)]
impl DevCredentialStore {
    pub fn new(directory: &std::path::Path) -> Self {
        Self {
            file: directory.join("dev-credentials.json"),
        }
    }

    fn load(&self) -> Result<DevSecrets, String> {
        match std::fs::read(&self.file) {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(|_| {
                format!(
                    "The development credential file at {} cannot be read. Delete it and enter the passwords again.",
                    self.file.display()
                )
            }),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(DevSecrets::default()),
            Err(_) => Err(DEV_UNAVAILABLE.into()),
        }
    }

    /// Write through a temporary name, so an interrupted save cannot leave a
    /// half-written file where every saved password used to be.
    fn save(&self, secrets: &DevSecrets) -> Result<(), String> {
        use std::io::Write;
        let directory = self.file.parent().ok_or(DEV_UNAVAILABLE)?;
        std::fs::create_dir_all(directory).map_err(|_| DEV_UNAVAILABLE)?;
        let json = serde_json::to_vec_pretty(secrets).map_err(|_| DEV_UNAVAILABLE)?;
        let temporary = self.file.with_extension("json.tmp");
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&temporary).map_err(|_| DEV_UNAVAILABLE)?;
        file.write_all(&json).map_err(|_| DEV_UNAVAILABLE)?;
        file.sync_all().map_err(|_| DEV_UNAVAILABLE)?;
        drop(file);
        // A file that already exists keeps its own mode, and the rename below
        // carries the replacement's: set it there, not on the final name.
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&temporary, std::fs::Permissions::from_mode(0o600))
                .map_err(|_| DEV_UNAVAILABLE)?;
        }
        std::fs::rename(&temporary, &self.file).map_err(|_| DEV_UNAVAILABLE.into())
    }
}

#[cfg(debug_assertions)]
impl CredentialStore for DevCredentialStore {
    fn get(&self, reference: &str) -> Result<String, String> {
        super::model::validate_id(reference)?;
        self.load()?
            .secrets
            .get(reference)
            .cloned()
            .ok_or_else(|| MISSING_PASSWORD.into())
    }
    fn set(&self, reference: &str, password: &str) -> Result<(), String> {
        super::model::validate_id(reference)?;
        let mut stored = self.load()?;
        stored.warning = DEV_WARNING.into();
        stored
            .secrets
            .insert(reference.to_string(), password.to_string());
        self.save(&stored)
    }
    fn delete(&self, reference: &str) -> Result<(), String> {
        super::model::validate_id(reference)?;
        let mut stored = self.load()?;
        // A password that is already gone is not a failure, which is what the
        // keychain store reports for an entry it cannot find.
        if stored.secrets.remove(reference).is_none() {
            return Ok(());
        }
        stored.warning = DEV_WARNING.into();
        self.save(&stored)
    }
}

/// Whether this build should use the OS keychain although it is a development
/// build. The real path has to stay reachable without a release build, since
/// that is the only way to exercise it by hand.
#[cfg(debug_assertions)]
fn keychain_requested(setting: Option<&std::ffi::OsStr>) -> bool {
    setting.is_some_and(|value| !value.is_empty() && value != "0")
}

#[cfg(debug_assertions)]
fn announce_once(file: &std::path::Path) {
    static ANNOUNCED: std::sync::Once = std::sync::Once::new();
    ANNOUNCED.call_once(|| {
        eprintln!(
            "NimbleDB development build: connection passwords are stored as plain text in {} instead of the OS keychain. Set NIMBLEDB_KEYCHAIN=1 to use the keychain.",
            file.display()
        );
    });
}

/// The credential store this build uses.
#[cfg(debug_assertions)]
pub(super) fn vault(directory: &std::path::Path) -> std::sync::Arc<dyn CredentialStore> {
    if keychain_requested(std::env::var_os("NIMBLEDB_KEYCHAIN").as_deref()) {
        return std::sync::Arc::new(OsCredentialStore);
    }
    let store = DevCredentialStore::new(directory);
    announce_once(&store.file);
    std::sync::Arc::new(store)
}

/// A shipped build has a stable code identity and stores passwords where they
/// belong; the development store is not compiled into it at all.
#[cfg(not(debug_assertions))]
pub(super) fn vault(_directory: &std::path::Path) -> std::sync::Arc<dyn CredentialStore> {
    std::sync::Arc::new(OsCredentialStore)
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;

    #[test]
    fn keychain_operations_cannot_wait_for_a_system_prompt_and_restore_policy_on_error() {
        use security_framework::os::macos::keychain::SecKeychain;
        let previous = SecKeychain::user_interaction_allowed().unwrap();
        let result: Result<(), String> = with_keychain(|| {
            assert!(!SecKeychain::user_interaction_allowed().unwrap());
            Err("test operation denied".into())
        });
        assert!(result.is_err());
        assert_eq!(SecKeychain::user_interaction_allowed().unwrap(), previous);
    }
    // Only a refusal the system can still put to the user is worth a dialog.
    // Everything else has already been decided and must come back as a message.
    #[test]
    fn a_dialog_is_asked_for_only_where_it_can_settle_the_refusal() {
        assert!(needs_confirmation(&ReadFailure::Status(
            status::INTERACTION_NOT_ALLOWED
        )));
        assert!(needs_confirmation(&ReadFailure::Status(
            status::AUTH_FAILED
        )));
        assert!(!needs_confirmation(&ReadFailure::Status(
            status::ITEM_NOT_FOUND
        )));
        assert!(!needs_confirmation(&ReadFailure::Status(
            status::USER_CANCELED
        )));
        assert!(!needs_confirmation(&ReadFailure::NotText));
    }
    #[test]
    fn a_missing_password_a_refused_one_and_an_unknown_status_each_say_their_own_thing() {
        let missing = explain(ReadFailure::Status(status::ITEM_NOT_FOUND));
        let refused = explain(ReadFailure::Status(status::USER_CANCELED));
        let unknown = explain(ReadFailure::Status(-25291));
        // A password that is gone is not a locked Keychain, and must not send
        // the user off to unlock one.
        assert_eq!(
            missing,
            "No password is saved for this connection. Enter it again."
        );
        assert!(refused.contains("allow it"), "{refused}");
        assert!(unknown.contains("-25291"), "{unknown}");
        assert!(
            explain(ReadFailure::NotText).contains("Enter it again"),
            "unreadable data must still point at the password field"
        );
    }
    #[test]
    #[ignore = "reads the real macOS Keychain; searches only for an entry that cannot exist"]
    fn live_a_reference_with_no_entry_reports_a_missing_password() {
        let absent = uuid::Uuid::new_v4().to_string();
        assert_eq!(
            OsCredentialStore.get(&absent).unwrap_err(),
            "No password is saved for this connection. Enter it again."
        );
    }
    #[test]
    #[ignore = "requires unlocked macOS Keychain; uses only a temporary NimbleDB test entry"]
    fn live_keychain_roundtrip() {
        let key = uuid::Uuid::new_v4().to_string();
        let vault = OsCredentialStore;
        vault.set(&key, "nimbledb-test-only-credential").unwrap();
        let read = vault.get(&key);
        let deleted = vault.delete(&key);
        assert_eq!(read.unwrap(), "nimbledb-test-only-credential");
        deleted.unwrap();
        assert!(vault.get(&key).is_err());
    }
}

#[cfg(all(test, debug_assertions))]
mod development_tests {
    use super::*;

    fn store() -> (tempfile::TempDir, DevCredentialStore) {
        let directory = tempfile::tempdir().unwrap();
        let store = DevCredentialStore::new(directory.path());
        (directory, store)
    }

    #[test]
    fn a_password_a_development_build_saved_comes_back_and_a_deleted_one_does_not() {
        let (_directory, vault) = store();
        let one = uuid::Uuid::new_v4().to_string();
        let other = uuid::Uuid::new_v4().to_string();
        vault.set(&one, "first-secret").unwrap();
        vault.set(&other, "second-secret").unwrap();
        assert_eq!(vault.get(&one).unwrap(), "first-secret");
        vault.set(&one, "replaced").unwrap();
        assert_eq!(vault.get(&one).unwrap(), "replaced");
        vault.delete(&one).unwrap();
        assert_eq!(vault.get(&one).unwrap_err(), MISSING_PASSWORD);
        // One reference going away leaves the others where they were.
        assert_eq!(vault.get(&other).unwrap(), "second-secret");
    }

    // The store the user meets after a rebuild must send them to the same
    // place the keychain would, or the form would have two vocabularies for
    // one situation.
    #[test]
    fn a_reference_with_nothing_saved_reports_the_missing_password_the_keychain_reports() {
        let (_directory, vault) = store();
        assert_eq!(
            vault.get(&uuid::Uuid::new_v4().to_string()).unwrap_err(),
            MISSING_PASSWORD
        );
    }

    #[test]
    fn deleting_a_password_that_was_never_saved_is_not_a_failure() {
        let (_directory, vault) = store();
        vault.delete(&uuid::Uuid::new_v4().to_string()).unwrap();
    }

    #[test]
    fn a_reference_that_is_not_an_identifier_reaches_no_file() {
        let (directory, vault) = store();
        assert!(vault.set("../escape", "secret").is_err());
        assert!(vault.get("../escape").is_err());
        assert!(vault.delete("../escape").is_err());
        assert!(!directory.path().join("dev-credentials.json").exists());
    }

    #[test]
    #[cfg(unix)]
    fn the_file_holding_plain_text_passwords_is_readable_only_by_its_owner() {
        use std::os::unix::fs::PermissionsExt;
        let (directory, vault) = store();
        let reference = uuid::Uuid::new_v4().to_string();
        vault.set(&reference, "secret").unwrap();
        // Saved twice: the second write goes through a rename over an existing
        // file, which is where a mode is easiest to lose.
        vault.set(&reference, "secret-again").unwrap();
        let file = directory.path().join("dev-credentials.json");
        let mode = std::fs::metadata(&file).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600, "{mode:o}");
        let written = std::fs::read_to_string(&file).unwrap();
        assert!(written.contains(DEV_WARNING), "{written}");
        assert!(
            !directory.path().join("dev-credentials.json.tmp").exists(),
            "the temporary file must not outlive the save"
        );
    }

    #[test]
    fn a_development_build_uses_the_keychain_only_when_it_is_asked_to() {
        use std::ffi::OsStr;
        assert!(!keychain_requested(None));
        assert!(!keychain_requested(Some(OsStr::new(""))));
        assert!(!keychain_requested(Some(OsStr::new("0"))));
        assert!(keychain_requested(Some(OsStr::new("1"))));
        assert!(keychain_requested(Some(OsStr::new("yes"))));
    }
}
