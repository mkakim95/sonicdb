pub trait CredentialStore: Send + Sync {
    fn get(&self, reference: &str) -> Result<String, String>;
    fn set(&self, reference: &str, password: &str) -> Result<(), String>;
    fn delete(&self, reference: &str) -> Result<(), String>;
}

pub struct OsCredentialStore;

#[cfg(target_os = "macos")]
fn with_keychain<T>(action: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
    use security_framework::os::macos::keychain::SecKeychain;
    static GATE: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _gate = GATE
        .lock()
        .map_err(|_| "Keychain access is unavailable. Restart NimbleDB.")?;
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
    keyring::Entry::new("com.nimbledb.app.connections", reference)
        .map_err(|_| "Could not open macOS Keychain. Unlock it and try again.".into())
}

#[cfg(target_os = "macos")]
impl CredentialStore for OsCredentialStore {
    fn get(&self, reference: &str) -> Result<String, String> {
        with_keychain(|| {
            entry(reference)?.get_password().map_err(|_| {
                "Saved password is unavailable to this app build. Unlock macOS Keychain or choose Replace password and enter it again.".into()
            })
        })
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
            match security_framework::passwords::delete_generic_password(
                "com.nimbledb.app.connections",
                reference,
            ) {
                Ok(()) => Ok(()),
                Err(error) if error.code() == -25300 => Ok(()), // errSecItemNotFound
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
