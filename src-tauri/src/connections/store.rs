use super::{credentials::CredentialStore, model::*};
use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use std::{path::Path, sync::Arc, time::Duration};

const STORAGE_ERROR: &str =
    "Could not access connection profiles. Check the application data directory and try again.";

struct StoredProfile {
    draft: ConnectionDraft,
    credential_ref: Option<String>,
}
impl StoredProfile {
    fn decode(id: &str, json: &str, credential_ref: Option<String>) -> Result<Self, String> {
        validate_id(id)?;
        let draft: ConnectionDraft = serde_json::from_str(json).map_err(|_| STORAGE_ERROR)?;
        draft.validate()?;
        if draft.id.as_deref() != Some(id) {
            return Err(STORAGE_ERROR.into());
        }
        if let Some(reference) = &credential_ref {
            validate_id(reference)?;
        }
        Ok(Self {
            draft,
            credential_ref,
        })
    }

    fn public(self) -> ConnectionProfile {
        ConnectionProfile {
            has_password: self.credential_ref.is_some(),
            draft: self.draft,
        }
    }
}

pub struct ProfileStore {
    db: Connection,
    vault: Arc<dyn CredentialStore>,
}
impl ProfileStore {
    pub fn open(directory: &Path, vault: Arc<dyn CredentialStore>) -> Result<Self, String> {
        std::fs::create_dir_all(directory).map_err(|_| STORAGE_ERROR)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(directory, std::fs::Permissions::from_mode(0o700))
                .map_err(|_| STORAGE_ERROR)?;
        }
        let path = directory.join("profiles.sqlite3");
        let mut options = std::fs::OpenOptions::new();
        options.read(true).write(true).create(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        options.open(&path).map_err(|_| STORAGE_ERROR)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600))
                .map_err(|_| STORAGE_ERROR)?;
        }
        let db = Connection::open(path).map_err(|_| STORAGE_ERROR)?;
        db.busy_timeout(Duration::from_secs(3))
            .map_err(|_| STORAGE_ERROR)?;
        db.execute_batch("CREATE TABLE IF NOT EXISTS connection_profiles (id TEXT PRIMARY KEY NOT NULL, config TEXT NOT NULL, credential_ref TEXT); PRAGMA user_version = 1;").map_err(|_| STORAGE_ERROR)?;
        Ok(Self { db, vault })
    }

    fn get(&self, id: &str) -> Result<StoredProfile, String> {
        validate_id(id)?;
        let row: Option<(String, Option<String>)> = self
            .db
            .query_row(
                "SELECT config, credential_ref FROM connection_profiles WHERE id = ?1",
                [id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(|_| STORAGE_ERROR)?;
        let (json, credential_ref) =
            row.ok_or("This connection no longer exists. Reload the connection list.")?;
        StoredProfile::decode(id, &json, credential_ref)
    }

    pub fn list(&self) -> Result<Vec<ConnectionProfile>, String> {
        let mut statement = self
            .db
            .prepare("SELECT id, config, credential_ref FROM connection_profiles ORDER BY rowid")
            .map_err(|_| STORAGE_ERROR)?;
        let rows = statement
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, Option<String>>(2)?,
                ))
            })
            .map_err(|_| STORAGE_ERROR)?;
        rows.map(|row| {
            let (id, json, credential_ref) = row.map_err(|_| STORAGE_ERROR)?;
            StoredProfile::decode(&id, &json, credential_ref).map(StoredProfile::public)
        })
        .collect()
    }

    pub fn save(
        &self,
        mut draft: ConnectionDraft,
        password: PasswordChange,
    ) -> Result<SaveConnectionResult, String> {
        draft.validate()?;
        // Serialize cross-instance edits before reading old credential references.
        let transaction = Transaction::new_unchecked(&self.db, TransactionBehavior::Immediate)
            .map_err(|_| STORAGE_ERROR)?;
        let old = draft.id.as_ref().map(|id| self.get(id)).transpose()?;
        let old_ref = old.as_ref().and_then(|old| old.credential_ref.clone());
        let new_ref = match password {
            PasswordChange::Keep => {
                if let Some(old) = &old {
                    check_same_target(&draft, old)?;
                }
                old_ref.clone()
            }
            PasswordChange::Forget => None,
            PasswordChange::Replace { value } => {
                validate_password(&value)?;
                let reference = uuid::Uuid::new_v4().to_string();
                self.vault.set(&reference, &value)?;
                Some(reference)
            }
        };
        if draft.id.is_none() {
            draft.id = Some(uuid::Uuid::new_v4().to_string());
        }
        let json = serde_json::to_string(&draft).map_err(|_| STORAGE_ERROR)?;
        let persisted = transaction.execute(
            "INSERT INTO connection_profiles (id, config, credential_ref) VALUES (?1, ?2, ?3) ON CONFLICT(id) DO UPDATE SET config=excluded.config, credential_ref=excluded.credential_ref",
            params![draft.id, json, new_ref],
        ).and_then(|_| transaction.commit());
        if persisted.is_err() {
            if new_ref != old_ref {
                if let Some(reference) = &new_ref {
                    if self.vault.delete(reference).is_err() {
                        return Err("Profile was not saved. A new password entry could not be removed from Keychain.".into());
                    }
                }
            }
            return Err(STORAGE_ERROR.into());
        }
        let warning = if new_ref != old_ref {
            self.cleanup(old_ref)
        } else {
            None
        };
        Ok(SaveConnectionResult {
            profile: ConnectionProfile {
                draft,
                has_password: new_ref.is_some(),
            },
            warning,
        })
    }

    pub fn delete(&self, id: &str) -> Result<DeleteConnectionResult, String> {
        let transaction = Transaction::new_unchecked(&self.db, TransactionBehavior::Immediate)
            .map_err(|_| STORAGE_ERROR)?;
        let old = self.get(id)?;
        transaction
            .execute("DELETE FROM connection_profiles WHERE id=?1", [id])
            .map_err(|_| STORAGE_ERROR)?;
        transaction.commit().map_err(|_| STORAGE_ERROR)?;
        Ok(DeleteConnectionResult {
            warning: self.cleanup(old.credential_ref),
        })
    }

    fn cleanup(&self, reference: Option<String>) -> Option<String> {
        reference.filter(|reference| self.vault.delete(reference).is_err())
            .map(|_| "The profile change was saved, but an old password entry could not be removed from Keychain.".into())
    }

    pub fn resolve_password(
        &self,
        draft: &ConnectionDraft,
        password: PasswordChange,
    ) -> Result<String, String> {
        draft.validate()?;
        match password {
            PasswordChange::Replace { value } => {
                validate_password(&value)?;
                Ok(value)
            }
            PasswordChange::Forget => Ok(String::new()),
            PasswordChange::Keep => {
                let Some(id) = &draft.id else {
                    return Ok(String::new());
                };
                let old = self.get(id)?;
                check_same_target(draft, &old)?;
                match old.credential_ref {
                    Some(reference) => self.vault.get(&reference),
                    None => Ok(String::new()),
                }
            }
        }
    }
}

fn validate_password(password: &str) -> Result<(), String> {
    if password.len() > 4096 || password.contains('\0') {
        Err("Password must be at most 4096 bytes and cannot contain a NUL character.".into())
    } else {
        Ok(())
    }
}

fn check_same_target(draft: &ConnectionDraft, old: &StoredProfile) -> Result<(), String> {
    if old.credential_ref.is_some() && !draft.same_target(&old.draft) {
        Err("Connection target or TLS settings changed. Enter the password again or choose to remove the saved password.".into())
    } else {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{collections::HashMap, sync::Mutex};

    #[derive(Default)]
    struct TestVault {
        secrets: Mutex<HashMap<String, String>>,
        fail_set: Mutex<bool>,
        fail_delete: Mutex<bool>,
    }
    impl CredentialStore for TestVault {
        fn get(&self, key: &str) -> Result<String, String> {
            self.secrets
                .lock()
                .unwrap()
                .get(key)
                .cloned()
                .ok_or("Keychain entry unavailable".into())
        }
        fn set(&self, key: &str, value: &str) -> Result<(), String> {
            if *self.fail_set.lock().unwrap() {
                return Err("Keychain locked".into());
            }
            self.secrets
                .lock()
                .unwrap()
                .insert(key.into(), value.into());
            Ok(())
        }
        fn delete(&self, key: &str) -> Result<(), String> {
            if *self.fail_delete.lock().unwrap() {
                return Err("Keychain locked".into());
            }
            self.secrets.lock().unwrap().remove(key);
            Ok(())
        }
    }
    fn replace(value: &str) -> PasswordChange {
        PasswordChange::Replace {
            value: value.into(),
        }
    }

    #[test]
    fn ssh_target_changes_cannot_keep_or_resolve_saved_passwords() {
        let directory = tempfile::tempdir().unwrap();
        let store = ProfileStore::open(directory.path(), Arc::new(TestVault::default())).unwrap();
        let mut original = example();
        original.ssh = Some(crate::ssh::model::example());
        let saved = store
            .save(original, replace("saved-secret"))
            .unwrap()
            .profile
            .draft;
        for change in [
            (|d: &mut ConnectionDraft| d.ssh = None) as fn(&mut ConnectionDraft),
            |d| d.ssh.as_mut().unwrap().host = "other-bastion".into(),
            |d| d.ssh.as_mut().unwrap().port = 2222,
            |d| d.ssh.as_mut().unwrap().username = "other-user".into(),
            |d| d.ssh.as_mut().unwrap().private_key_path = "/tmp/other-key".into(),
        ] {
            let mut changed = saved.clone();
            change(&mut changed);
            assert!(store
                .resolve_password(&changed, PasswordChange::Keep)
                .is_err());
            assert!(store.save(changed, PasswordChange::Keep).is_err());
        }
        assert_eq!(
            store
                .resolve_password(&saved, PasswordChange::Keep)
                .unwrap(),
            "saved-secret"
        );
    }

    #[test]
    fn list_preserves_insertion_order_and_reads_updated_profiles() {
        let directory = tempfile::tempdir().unwrap();
        let vault = Arc::new(TestVault::default());
        let store = ProfileStore::open(directory.path(), vault).unwrap();
        let mut first = example();
        first.name = "Z first".into();
        let mut first = store.save(first, replace("saved-secret")).unwrap().profile;
        let mut second = example();
        second.name = "A second".into();
        let second = store.save(second, PasswordChange::Forget).unwrap().profile;
        first.draft.name = "Renamed first".into();
        store
            .save(first.draft.clone(), PasswordChange::Keep)
            .unwrap();

        let profiles = store.list().unwrap();
        assert_eq!(profiles.len(), 2);
        assert_eq!(profiles[0].draft.id, first.draft.id);
        assert_eq!(profiles[0].draft.name, "Renamed first");
        assert!(profiles[0].has_password);
        assert_eq!(profiles[1].draft.id, second.draft.id);
        assert!(!profiles[1].has_password);
    }

    #[test]
    fn list_and_get_reject_the_same_corrupt_stored_profiles() {
        let id = uuid::Uuid::new_v4().to_string();
        let mut draft = example();
        draft.id = Some(id.clone());
        let valid_json = serde_json::to_string(&draft).unwrap();
        let mut wrong_id = draft.clone();
        wrong_id.id = Some(uuid::Uuid::new_v4().to_string());
        let mut invalid_draft = draft.clone();
        invalid_draft.port = 0;
        for (stored_id, json, reference) in [
            (id.as_str(), "invalid json".into(), None),
            (id.as_str(), serde_json::to_string(&wrong_id).unwrap(), None),
            (
                id.as_str(),
                serde_json::to_string(&invalid_draft).unwrap(),
                None,
            ),
            (id.as_str(), valid_json.clone(), Some("invalid-reference")),
            ("invalid-id", valid_json, None),
        ] {
            let directory = tempfile::tempdir().unwrap();
            let store =
                ProfileStore::open(directory.path(), Arc::new(TestVault::default())).unwrap();
            store.db.execute(
                "INSERT INTO connection_profiles (id, config, credential_ref) VALUES (?1, ?2, ?3)",
                params![stored_id, json, reference],
            ).unwrap();
            let get_error = store
                .get(stored_id)
                .err()
                .expect("get must reject corruption");
            let list_error = store.list().err().expect("list must reject corruption");
            assert_eq!(get_error, list_error);
        }
    }

    #[test]
    fn profiles_survive_reopen_without_serializing_the_password() {
        let directory = tempfile::tempdir().unwrap();
        let vault = Arc::new(TestVault::default());
        let store = ProfileStore::open(directory.path(), vault.clone()).unwrap();
        let saved = store
            .save(example(), replace("secret-distinctive-92845"))
            .unwrap()
            .profile;
        assert!(saved.has_password);
        assert!(saved.draft.id.is_some());
        assert!(!serde_json::to_string(&saved)
            .unwrap()
            .contains("secret-distinctive-92845"));
        drop(store);
        let store = ProfileStore::open(directory.path(), vault).unwrap();
        let profiles = store.list().unwrap();
        assert_eq!(profiles.len(), 1);
        assert_eq!(profiles[0].draft.id, saved.draft.id);
        assert_eq!(
            store
                .resolve_password(&saved.draft, PasswordChange::Keep)
                .unwrap(),
            "secret-distinctive-92845"
        );
        let bytes = std::fs::read(directory.path().join("profiles.sqlite3")).unwrap();
        assert!(!bytes
            .windows(b"secret-distinctive-92845".len())
            .any(|chunk| chunk == b"secret-distinctive-92845"));
    }

    #[test]
    fn rename_preserves_secret_but_target_change_requires_explicit_password() {
        let directory = tempfile::tempdir().unwrap();
        let vault = Arc::new(TestVault::default());
        let store = ProfileStore::open(directory.path(), vault.clone()).unwrap();
        let mut draft = store
            .save(example(), replace("saved-secret"))
            .unwrap()
            .profile
            .draft;
        draft.name = "Renamed".into();
        let saved = store.save(draft.clone(), PasswordChange::Keep).unwrap();
        assert!(saved.profile.has_password);
        assert_eq!(vault.secrets.lock().unwrap().len(), 1);
        draft.host = "other.example.com".into();
        assert!(store
            .resolve_password(&draft, PasswordChange::Keep)
            .is_err());
        assert!(store.save(draft.clone(), PasswordChange::Keep).is_err());
        assert_eq!(store.list().unwrap()[0].draft.host, "localhost");
        let saved = store.save(draft, replace("new-secret")).unwrap().profile;
        assert_eq!(
            store
                .resolve_password(&saved.draft, PasswordChange::Keep)
                .unwrap(),
            "new-secret"
        );
        assert_eq!(vault.secrets.lock().unwrap().len(), 1);
    }

    #[test]
    fn forget_and_delete_release_credentials_and_do_not_resurrect_profiles() {
        let directory = tempfile::tempdir().unwrap();
        let vault = Arc::new(TestVault::default());
        let store = ProfileStore::open(directory.path(), vault.clone()).unwrap();
        let saved = store.save(example(), replace("secret")).unwrap().profile;
        let saved = store
            .save(saved.draft, PasswordChange::Forget)
            .unwrap()
            .profile;
        assert!(!saved.has_password);
        assert!(vault.secrets.lock().unwrap().is_empty());
        assert_eq!(
            store
                .resolve_password(&saved.draft, PasswordChange::Keep)
                .unwrap(),
            ""
        );
        let id = saved.draft.id.clone().unwrap();
        store.delete(&id).unwrap();
        assert!(store.list().unwrap().is_empty());
        assert!(store.save(saved.draft, replace("secret")).is_err());
        assert!(store.delete(&id).is_err());
    }

    #[test]
    fn keychain_failure_does_not_change_saved_profile() {
        let directory = tempfile::tempdir().unwrap();
        let vault = Arc::new(TestVault::default());
        let store = ProfileStore::open(directory.path(), vault.clone()).unwrap();
        let mut draft = store.save(example(), replace("old")).unwrap().profile.draft;
        draft.name = "Changed".into();
        *vault.fail_set.lock().unwrap() = true;
        assert!(store.save(draft.clone(), replace("new")).is_err());
        assert_eq!(store.list().unwrap()[0].draft.name, "Local PostgreSQL");
        assert_eq!(
            store
                .resolve_password(&draft, PasswordChange::Keep)
                .unwrap(),
            "old"
        );
    }

    #[test]
    fn cleanup_failure_is_a_warning_after_a_successful_delete() {
        let directory = tempfile::tempdir().unwrap();
        let vault = Arc::new(TestVault::default());
        let store = ProfileStore::open(directory.path(), vault.clone()).unwrap();
        let draft = store.save(example(), replace("old")).unwrap().profile.draft;
        *vault.fail_delete.lock().unwrap() = true;
        assert!(store
            .delete(draft.id.as_ref().unwrap())
            .unwrap()
            .warning
            .is_some());
        assert!(store.list().unwrap().is_empty());
    }

    #[test]
    fn sqlite_failure_rolls_back_new_secret_and_keeps_old_profile() {
        let directory = tempfile::tempdir().unwrap();
        let vault = Arc::new(TestVault::default());
        let store = ProfileStore::open(directory.path(), vault.clone()).unwrap();
        let mut draft = store
            .save(example(), replace("old-secret"))
            .unwrap()
            .profile
            .draft;
        store.db.execute_batch("CREATE TRIGGER deny_changes BEFORE UPDATE ON connection_profiles BEGIN SELECT RAISE(ABORT, 'sensitive-storage-error'); END;").unwrap();
        draft.name = "Changed".into();
        let error = store
            .save(draft.clone(), replace("new-secret"))
            .err()
            .unwrap();
        assert!(!error.contains("sensitive-storage-error"));
        assert_eq!(vault.secrets.lock().unwrap().len(), 1);
        assert_eq!(store.list().unwrap()[0].draft.name, "Local PostgreSQL");
        assert_eq!(
            store
                .resolve_password(&draft, PasswordChange::Keep)
                .unwrap(),
            "old-secret"
        );
    }

    #[cfg(unix)]
    #[test]
    fn profile_files_are_private_to_the_current_user() {
        use std::os::unix::fs::PermissionsExt;
        let directory = tempfile::tempdir().unwrap();
        let _store = ProfileStore::open(directory.path(), Arc::new(TestVault::default())).unwrap();
        assert_eq!(
            std::fs::metadata(directory.path())
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o700
        );
        assert_eq!(
            std::fs::metadata(directory.path().join("profiles.sqlite3"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
    }
}
