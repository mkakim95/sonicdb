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
const SERVICE: &str = "com.sonicdb.app.connections";

/// Maximum time a caller waits for Keychain. The process-wide read cache
/// retains the pending request and any late answer beyond this deadline.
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
    GATE.try_lock().map_err(|error| match error {
        std::sync::TryLockError::WouldBlock => {
            "macOS is waiting for Keychain access. Answer the existing dialog, then try again."
                .into()
        }
        std::sync::TryLockError::Poisoned(_) => {
            "Keychain access is unavailable. Restart SonicDB.".into()
        }
    })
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

/// The read worker owns the policy gate for the entire system dialog,
/// including after its caller times out. Other operations return a busy
/// error instead of changing the process-wide interaction policy underneath it.
#[cfg(target_os = "macos")]
fn read_with_confirmation(reference: &str) -> Result<String, String> {
    let _gate = gate()?;
    read(reference).map_err(explain)
}

#[cfg(target_os = "macos")]
fn explain(failure: ReadFailure) -> String {
    match failure {
        ReadFailure::Status(status::ITEM_NOT_FOUND) => MISSING_PASSWORD.into(),
        ReadFailure::Status(status::USER_CANCELED | status::AUTH_FAILED) => {
            "macOS did not allow SonicDB to use the saved password. Try again and allow it, or enter the password again.".into()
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
        let wanted = reference.to_owned();
        super::credential_reads::CredentialReads::shared().get(
            reference,
            CONFIRMATION_WAIT,
            move || match with_keychain(|| Ok(read(&wanted)))? {
                Ok(secret) => Ok(secret),
                Err(failure) if needs_confirmation(&failure) => read_with_confirmation(&wanted),
                Err(failure) => Err(explain(failure)),
            },
        )
    }
    fn set(&self, reference: &str, password: &str) -> Result<(), String> {
        super::model::validate_id(reference)?;
        super::credential_reads::CredentialReads::shared().change(reference, Some(password), || {
            with_keychain(|| {
                entry(reference)?.set_password(password).map_err(|_| {
                    "Could not save the password in macOS Keychain. Unlock it and try again.".into()
                })
            })
        })
    }
    fn delete(&self, reference: &str) -> Result<(), String> {
        super::model::validate_id(reference)?;
        super::credential_reads::CredentialReads::shared().change(reference, None, || {
            with_keychain(|| {
                // Delete by attributes; keyring's legacy delete first reads the
                // password, which needlessly requests access to its secret data.
                match security_framework::passwords::delete_generic_password(SERVICE, reference) {
                    Ok(()) => Ok(()),
                    Err(error) if error.code() == status::ITEM_NOT_FOUND => Ok(()),
                    Err(_) => Err("Could not remove the password from macOS Keychain.".into()),
                }
            })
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
    "SonicDB development build. These passwords are plain text, not keychain entries.";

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

#[cfg(any(target_os = "macos", all(test, debug_assertions)))]
#[derive(Clone)]
struct PromotionGuard {
    database: std::path::PathBuf,
    profiles: std::sync::Arc<std::sync::Mutex<()>>,
}

#[cfg(any(target_os = "macos", all(test, debug_assertions)))]
impl PromotionGuard {
    fn while_current<T>(
        &self,
        reference: &str,
        promote: impl FnOnce() -> Result<T, String>,
    ) -> Result<T, String> {
        let _guard = self
            .profiles
            .lock()
            .map_err(|_| "Saved credential access is unavailable.")?;
        let db = rusqlite::Connection::open_with_flags(
            &self.database,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
        )
        .map_err(|_| "Could not verify the saved credential reference.")?;
        let current = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM connection_profiles WHERE credential_ref = ?1 OR ssh_credential_ref = ?1)",
            [reference],
            |row| row.get::<_, bool>(0),
        ).map_err(|_| "Could not verify the saved credential reference.")?;
        if !current {
            return Err(MISSING_PASSWORD.into());
        }
        promote()
    }
}

#[cfg(any(target_os = "macos", all(test, debug_assertions)))]
fn promote_if_current<T>(
    guard: Option<&PromotionGuard>,
    reference: &str,
    promote: impl FnOnce() -> Result<T, String>,
) -> Result<T, String> {
    match guard {
        Some(guard) => guard.while_current(reference, promote),
        None => promote(),
    }
}

/// A development build's credential store: the plain-text file beside the
/// profiles, with the OS keychain still behind it.
///
/// Two stores over one list of profiles is how a saved password reads as
/// forgotten. `profiles.sqlite3` keeps a reference, not a secret, and the
/// reference stays valid across the switch — it simply names an entry the
/// other store holds, and the store that does not hold it answers
/// "no password is saved". A read that finds nothing locally therefore asks
/// the keychain once and keeps what it gets, so that reference is settled for
/// good instead of being asked again after every rebuild. A write goes to
/// both, so a password entered here is also the one a release build finds.
#[cfg(debug_assertions)]
pub struct MigratingCredentialStore {
    local: std::sync::Arc<dyn CredentialStore>,
    keychain: std::sync::Arc<dyn CredentialStore>,
    #[cfg(any(target_os = "macos", test))]
    promotion: Option<PromotionGuard>,
}

#[cfg(all(debug_assertions, test))]
impl MigratingCredentialStore {
    pub fn new(
        local: std::sync::Arc<dyn CredentialStore>,
        keychain: std::sync::Arc<dyn CredentialStore>,
    ) -> Self {
        Self {
            local,
            keychain,
            promotion: None,
        }
    }
}

#[cfg(debug_assertions)]
impl CredentialStore for MigratingCredentialStore {
    fn get(&self, reference: &str) -> Result<String, String> {
        let missing = match self.local.get(reference) {
            Ok(secret) => return Ok(secret),
            // Only "nothing is saved here" is a question the other store can
            // answer. An unreadable file or a reference that is not an
            // identifier is about this store and carries its own instruction.
            Err(error) if error == MISSING_PASSWORD => error,
            Err(error) => return Err(error),
        };
        match self.keychain.get(reference) {
            Ok(secret) => {
                // Kept, so the keychain is asked once for this reference
                // rather than once per rebuild. The password is already in
                // hand; a copy that fails costs another question later, not
                // this connection.
                let promote = || {
                    if let Err(error) = self.local.set(reference, &secret) {
                        eprintln!(
                            "SonicDB development build: a password recovered from the keychain could not be written to the development credential file ({error})."
                        );
                    }
                    Ok(())
                };
                #[cfg(any(target_os = "macos", test))]
                promote_if_current(self.promotion.as_ref(), reference, promote)?;
                #[cfg(not(any(target_os = "macos", test)))]
                promote()?;
                Ok(secret)
            }
            // Neither store has it. The file is the one this build writes, so
            // its sentence is the one that matches what the user has to do.
            Err(error) if error == MISSING_PASSWORD => Err(missing),
            // The entry is there and the system has something else to say
            // about it — a locked keychain, a refused access. That is what to
            // act on, not the empty file in front of it.
            Err(error) => Err(error),
        }
    }

    fn set(&self, reference: &str, password: &str) -> Result<(), String> {
        self.local.set(reference, password)?;
        // Best effort. This build already has what it needs; a keychain that
        // refuses only means a release build will ask for this password once.
        if let Err(error) = self.keychain.set(reference, password) {
            eprintln!(
                "SonicDB development build: the password was saved for this build, but not in the keychain a release build reads ({error})."
            );
        }
        Ok(())
    }

    fn delete(&self, reference: &str) -> Result<(), String> {
        let removed = self.local.delete(reference);
        // A reference this build is finished with is finished with in both
        // stores, or the keychain keeps an entry nothing will ever name again.
        // Best effort for the same reason as `set`: an ad-hoc build is often
        // not on an old entry's access list, and nothing the user does here
        // changes that.
        if let Err(error) = self.keychain.delete(reference) {
            eprintln!(
                "SonicDB development build: an old keychain entry could not be removed ({error})."
            );
        }
        removed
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
            "SonicDB development build: connection passwords are stored as plain text in {} instead of the OS keychain. Set SONICDB_KEYCHAIN=1 to use the keychain.",
            file.display()
        );
    });
}

/// The credential store this build uses.
#[cfg(debug_assertions)]
pub(super) fn vault(
    directory: &std::path::Path,
    profiles: std::sync::Arc<std::sync::Mutex<()>>,
) -> std::sync::Arc<dyn CredentialStore> {
    if keychain_requested(std::env::var_os("SONICDB_KEYCHAIN").as_deref()) {
        return std::sync::Arc::new(OsCredentialStore);
    }
    let store = DevCredentialStore::new(directory);
    announce_once(&store.file);
    let local = std::sync::Arc::new(store);
    // The keychain belongs behind the file only where it can hold an entry at
    // all; elsewhere `OsCredentialStore` refuses every call and would answer a
    // missing password with a notice about the platform.
    #[cfg(target_os = "macos")]
    return std::sync::Arc::new(MigratingCredentialStore {
        local,
        keychain: std::sync::Arc::new(OsCredentialStore),
        promotion: Some(PromotionGuard {
            database: directory.join("profiles.sqlite3"),
            profiles,
        }),
    });
    #[cfg(not(target_os = "macos"))]
    {
        let _ = profiles;
        local
    }
}

/// A shipped build stores passwords in Keychain. Ad-hoc release signatures
/// still require renewed permission after updates; the development writer is
/// not compiled into this build.
#[cfg(not(debug_assertions))]
pub(super) fn vault(
    directory: &std::path::Path,
    profiles: std::sync::Arc<std::sync::Mutex<()>>,
) -> std::sync::Arc<dyn CredentialStore> {
    #[cfg(target_os = "macos")]
    {
        return std::sync::Arc::new(ReleaseCredentialStore {
            keychain: std::sync::Arc::new(OsCredentialStore),
            development_file: directory.join("dev-credentials.json"),
            promotion: Some(PromotionGuard {
                database: directory.join("profiles.sqlite3"),
                profiles,
            }),
        });
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (directory, profiles);
        std::sync::Arc::new(OsCredentialStore)
    }
}

/// A release build normally reads Keychain. A password saved by a SonicDB
/// development build can still be in this same app's development file; a
/// missing Keychain entry is the only reason to consult that file. This does
/// not look at data from the old NimbleDB application.
/// The fake-store tests are platform-independent; real release use stays macOS-only.
#[cfg(any(
    all(test, debug_assertions),
    all(target_os = "macos", not(debug_assertions))
))]
struct ReleaseCredentialStore {
    keychain: std::sync::Arc<dyn CredentialStore>,
    development_file: std::path::PathBuf,
    promotion: Option<PromotionGuard>,
}

#[cfg(any(
    all(test, debug_assertions),
    all(target_os = "macos", not(debug_assertions))
))]
impl ReleaseCredentialStore {
    #[cfg(test)]
    fn new(
        keychain: std::sync::Arc<dyn CredentialStore>,
        development_file: std::path::PathBuf,
    ) -> Self {
        Self {
            keychain,
            development_file,
            promotion: None,
        }
    }

    fn development_password(&self, reference: &str) -> Result<Option<String>, String> {
        let bytes = match std::fs::read(&self.development_file) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(_) => return Err("Could not read SonicDB development credentials.".into()),
        };
        let stored: serde_json::Value = serde_json::from_slice(&bytes)
            .map_err(|_| "Could not parse SonicDB development credentials.")?;
        Ok(stored
            .get("secrets")
            .and_then(|secrets| secrets.get(reference))
            .and_then(serde_json::Value::as_str)
            .map(str::to_owned))
    }

    fn remove_development_password(&self, reference: &str) -> Result<(), String> {
        use std::io::Write;
        let bytes = match std::fs::read(&self.development_file) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(_) => return Err("Could not read SonicDB development credentials.".into()),
        };
        let mut stored: serde_json::Value = serde_json::from_slice(&bytes)
            .map_err(|_| "Could not parse SonicDB development credentials.")?;
        let secrets = stored
            .get_mut("secrets")
            .and_then(serde_json::Value::as_object_mut)
            .ok_or("Could not parse SonicDB development credentials.")?;
        if secrets.remove(reference).is_none() {
            return Ok(());
        }
        let directory = self
            .development_file
            .parent()
            .ok_or("Could not update SonicDB development credentials.")?;
        let mut temporary = tempfile::NamedTempFile::new_in(directory)
            .map_err(|_| "Could not update SonicDB development credentials.")?;
        serde_json::to_writer_pretty(&mut temporary, &stored)
            .map_err(|_| "Could not update SonicDB development credentials.")?;
        temporary
            .flush()
            .and_then(|_| temporary.as_file().sync_all())
            .map_err(|_| "Could not update SonicDB development credentials.")?;
        temporary
            .persist(&self.development_file)
            .map_err(|_| "Could not update SonicDB development credentials.")?;
        Ok(())
    }
}

#[cfg(any(
    all(test, debug_assertions),
    all(target_os = "macos", not(debug_assertions))
))]
impl CredentialStore for ReleaseCredentialStore {
    fn get(&self, reference: &str) -> Result<String, String> {
        super::model::validate_id(reference)?;
        match self.keychain.get(reference) {
            Ok(secret) => Ok(secret),
            Err(error) if error == MISSING_PASSWORD => {
                promote_if_current(self.promotion.as_ref(), reference, || {
                    let Some(secret) = self.development_password(reference)? else {
                        return Err(error);
                    };
                    if let Err(write_error) = self.keychain.set(reference, &secret) {
                        eprintln!(
                            "SonicDB: could not save a recovered password to Keychain: {write_error}"
                        );
                    }
                    Ok(secret)
                })
            }
            Err(error) => Err(error),
        }
    }

    fn set(&self, reference: &str, password: &str) -> Result<(), String> {
        self.keychain.set(reference, password)
    }

    fn delete(&self, reference: &str) -> Result<(), String> {
        super::model::validate_id(reference)?;
        self.remove_development_password(reference)?;
        self.keychain.delete(reference)
    }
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
    #[ignore = "requires unlocked macOS Keychain; uses only a temporary SonicDB test entry"]
    fn live_keychain_roundtrip() {
        let key = uuid::Uuid::new_v4().to_string();
        let vault = OsCredentialStore;
        // Seed below the session cache, so the first get exercises the real
        // Security API instead of merely returning the value set cached.
        with_keychain(|| {
            entry(&key)?
                .set_password("sonicdb-test-only-credential")
                .map_err(|error| error.to_string())
        })
        .unwrap();
        let first = vault.get(&key);
        let second = OsCredentialStore.get(&key);
        let changed = vault.set(&key, "sonicdb-test-only-replacement");
        let replacement = OsCredentialStore.get(&key);
        let persisted = with_keychain(|| read(&key).map_err(explain));
        let deleted = vault.delete(&key);
        assert_eq!(first.unwrap(), "sonicdb-test-only-credential");
        assert_eq!(second.unwrap(), "sonicdb-test-only-credential");
        changed.unwrap();
        assert_eq!(replacement.unwrap(), "sonicdb-test-only-replacement");
        assert_eq!(persisted.unwrap(), "sonicdb-test-only-replacement");
        deleted.unwrap();
        assert_eq!(vault.get(&key).unwrap_err(), MISSING_PASSWORD);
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

    /// A store that answers from memory, so the two-store behaviour can be
    /// driven without a keychain: what it holds, what it was asked, and a
    /// failure it can be told to report instead.
    struct Fake {
        held: std::sync::Mutex<std::collections::BTreeMap<String, String>>,
        reads: std::sync::Mutex<usize>,
        refuses: Option<String>,
    }
    impl Fake {
        fn empty() -> std::sync::Arc<Self> {
            std::sync::Arc::new(Self {
                held: Default::default(),
                reads: Default::default(),
                refuses: None,
            })
        }
        fn refusing(reason: &str) -> std::sync::Arc<Self> {
            std::sync::Arc::new(Self {
                held: Default::default(),
                reads: Default::default(),
                refuses: Some(reason.into()),
            })
        }
        fn holding(reference: &str, secret: &str) -> std::sync::Arc<Self> {
            let store = Self::empty();
            store.set(reference, secret).unwrap();
            store
        }
        fn reads(&self) -> usize {
            *self.reads.lock().unwrap()
        }
        fn peek(&self, reference: &str) -> Option<String> {
            self.held.lock().unwrap().get(reference).cloned()
        }
    }
    impl CredentialStore for Fake {
        fn get(&self, reference: &str) -> Result<String, String> {
            *self.reads.lock().unwrap() += 1;
            if let Some(reason) = &self.refuses {
                return Err(reason.clone());
            }
            self.held
                .lock()
                .unwrap()
                .get(reference)
                .cloned()
                .ok_or_else(|| MISSING_PASSWORD.into())
        }
        fn set(&self, reference: &str, password: &str) -> Result<(), String> {
            if let Some(reason) = &self.refuses {
                return Err(reason.clone());
            }
            self.held
                .lock()
                .unwrap()
                .insert(reference.into(), password.into());
            Ok(())
        }
        fn delete(&self, reference: &str) -> Result<(), String> {
            if let Some(reason) = &self.refuses {
                return Err(reason.clone());
            }
            self.held.lock().unwrap().remove(reference);
            Ok(())
        }
    }

    // The profile saved before the development store existed: its reference is
    // good and the secret behind it is in the keychain. Reading it must not
    // send the user back to the password field, and must not ask the system a
    // second time afterwards — that second question is the one that arrives
    // after every rebuild and reads as a password the app keeps forgetting.
    #[test]
    fn a_password_only_the_keychain_holds_is_found_and_kept_for_next_time() {
        let reference = uuid::Uuid::new_v4().to_string();
        let local = Fake::empty();
        let keychain = Fake::holding(&reference, "saved-before-the-switch");
        let vault = MigratingCredentialStore::new(local.clone(), keychain.clone());

        assert_eq!(vault.get(&reference).unwrap(), "saved-before-the-switch");
        assert_eq!(
            local.peek(&reference).as_deref(),
            Some("saved-before-the-switch"),
            "the recovered password has to be kept, or it is asked for again"
        );
        assert_eq!(vault.get(&reference).unwrap(), "saved-before-the-switch");
        assert_eq!(keychain.reads(), 1, "the keychain is asked once, not twice");
    }

    #[test]
    fn release_recovers_a_current_sonicdb_development_password_once() {
        let (directory, local) = store();
        let reference = uuid::Uuid::new_v4().to_string();
        local.set(&reference, "saved-in-this-app").unwrap();
        let keychain = Fake::empty();
        let release = ReleaseCredentialStore::new(
            keychain.clone(),
            directory.path().join("dev-credentials.json"),
        );

        assert_eq!(release.get(&reference).unwrap(), "saved-in-this-app");
        assert_eq!(
            keychain.peek(&reference).as_deref(),
            Some("saved-in-this-app")
        );
        assert_eq!(release.get(&reference).unwrap(), "saved-in-this-app");
        assert_eq!(keychain.reads(), 2);
    }

    #[test]
    fn release_does_not_replace_a_keychain_password_with_a_development_one() {
        let (directory, local) = store();
        let reference = uuid::Uuid::new_v4().to_string();
        local.set(&reference, "older-development-password").unwrap();
        let keychain = Fake::holding(&reference, "current-keychain-password");
        let release =
            ReleaseCredentialStore::new(keychain, directory.path().join("dev-credentials.json"));

        assert_eq!(
            release.get(&reference).unwrap(),
            "current-keychain-password"
        );
    }

    #[test]
    fn release_keeps_a_keychain_refusal_instead_of_reading_plain_text() {
        let (directory, local) = store();
        let reference = uuid::Uuid::new_v4().to_string();
        local.set(&reference, "saved-in-this-app").unwrap();
        let keychain = Fake::refusing("Keychain is locked.");
        let release =
            ReleaseCredentialStore::new(keychain, directory.path().join("dev-credentials.json"));

        assert_eq!(release.get(&reference).unwrap_err(), "Keychain is locked.");
    }

    #[test]
    fn release_delete_removes_the_development_fallback_too() {
        let (directory, local) = store();
        let reference = uuid::Uuid::new_v4().to_string();
        local.set(&reference, "old-password").unwrap();
        let keychain = Fake::empty();
        let release = ReleaseCredentialStore::new(
            keychain.clone(),
            directory.path().join("dev-credentials.json"),
        );

        assert_eq!(release.get(&reference).unwrap(), "old-password");
        release.delete(&reference).unwrap();
        assert_eq!(release.get(&reference).unwrap_err(), MISSING_PASSWORD);
        assert_eq!(local.get(&reference).unwrap_err(), MISSING_PASSWORD);
        assert!(keychain.peek(&reference).is_none());
    }

    #[test]
    fn a_reference_neither_store_holds_still_reports_the_missing_password() {
        let vault = MigratingCredentialStore::new(Fake::empty(), Fake::empty());
        assert_eq!(
            vault.get(&uuid::Uuid::new_v4().to_string()).unwrap_err(),
            MISSING_PASSWORD
        );
    }

    // A refusal is not an absence. "Enter it again" would be the wrong thing
    // to do about a keychain that is locked or has not been allowed yet.
    #[test]
    fn a_keychain_with_something_else_to_say_says_it_instead() {
        let vault = MigratingCredentialStore::new(
            Fake::empty(),
            Fake::refusing("macOS did not allow SonicDB to use the saved password."),
        );
        assert_eq!(
            vault.get(&uuid::Uuid::new_v4().to_string()).unwrap_err(),
            "macOS did not allow SonicDB to use the saved password."
        );
    }

    #[test]
    fn a_local_failure_that_is_not_an_absence_never_reaches_the_keychain() {
        let keychain = Fake::empty();
        let vault = MigratingCredentialStore::new(
            Fake::refusing("The file cannot be read."),
            keychain.clone(),
        );
        assert_eq!(
            vault.get(&uuid::Uuid::new_v4().to_string()).unwrap_err(),
            "The file cannot be read."
        );
        assert_eq!(keychain.reads(), 0);
    }

    // Entered once means entered once for both builds: the development file is
    // what this build reads, and the keychain is what a release build reads.
    #[test]
    fn a_password_entered_in_a_development_build_is_saved_for_a_release_one_too() {
        let reference = uuid::Uuid::new_v4().to_string();
        let local = Fake::empty();
        let keychain = Fake::empty();
        let vault = MigratingCredentialStore::new(local.clone(), keychain.clone());

        vault.set(&reference, "typed-once").unwrap();
        assert_eq!(local.peek(&reference).as_deref(), Some("typed-once"));
        assert_eq!(keychain.peek(&reference).as_deref(), Some("typed-once"));
    }

    #[test]
    fn a_keychain_that_refuses_the_write_does_not_lose_the_password() {
        let reference = uuid::Uuid::new_v4().to_string();
        let local = Fake::empty();
        let vault =
            MigratingCredentialStore::new(local.clone(), Fake::refusing("Keychain is locked."));
        vault.set(&reference, "typed-once").unwrap();
        assert_eq!(local.peek(&reference).as_deref(), Some("typed-once"));
    }

    #[test]
    fn a_password_that_is_replaced_leaves_no_entry_behind_in_either_store() {
        let reference = uuid::Uuid::new_v4().to_string();
        let local = Fake::holding(&reference, "old");
        let keychain = Fake::holding(&reference, "old");
        let vault = MigratingCredentialStore::new(local.clone(), keychain.clone());

        vault.delete(&reference).unwrap();
        assert!(local.peek(&reference).is_none());
        assert!(keychain.peek(&reference).is_none());
    }

    // The mechanism against the real thing: an entry the keychain holds and
    // the development file does not is exactly the profile saved before the
    // switch, and the only way to see that the two real stores meet is to use
    // them. The entry is this test's own, so no password of the user's is
    // read or written.
    #[test]
    #[cfg(target_os = "macos")]
    #[ignore = "uses the real macOS Keychain; creates and removes one temporary SonicDB entry"]
    fn live_a_keychain_entry_is_recovered_into_the_development_file_and_outlives_it_there() {
        let directory = tempfile::tempdir().unwrap();
        let reference = uuid::Uuid::new_v4().to_string();
        let keychain = std::sync::Arc::new(OsCredentialStore);
        keychain
            .set(&reference, "sonicdb-test-only-credential")
            .unwrap();
        let file = DevCredentialStore::new(directory.path());
        assert_eq!(file.get(&reference).unwrap_err(), MISSING_PASSWORD);

        let vault = MigratingCredentialStore::new(
            std::sync::Arc::new(DevCredentialStore::new(directory.path())),
            keychain.clone(),
        );
        let recovered = vault.get(&reference);
        // Removed first, so a failed assertion cannot leave the entry behind.
        keychain.delete(&reference).unwrap();

        assert_eq!(recovered.unwrap(), "sonicdb-test-only-credential");
        assert_eq!(
            file.get(&reference).unwrap(),
            "sonicdb-test-only-credential",
            "the keychain is read once and the file keeps the answer"
        );
        // The keychain no longer has it and the store still answers: what a
        // rebuild meets from now on is the file, not a system dialog.
        assert_eq!(
            vault.get(&reference).unwrap(),
            "sonicdb-test-only-credential"
        );
    }

    #[test]
    fn a_keychain_that_will_not_give_up_an_old_entry_does_not_fail_the_delete() {
        let reference = uuid::Uuid::new_v4().to_string();
        let local = Fake::holding(&reference, "old");
        let vault = MigratingCredentialStore::new(
            local.clone(),
            Fake::refusing("Could not remove the password from macOS Keychain."),
        );
        vault.delete(&reference).unwrap();
        assert!(local.peek(&reference).is_none());
    }
}
