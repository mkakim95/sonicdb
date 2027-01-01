use super::{credentials::CredentialStore, model::*};
use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use std::{path::Path, sync::Arc, time::Duration};

const STORAGE_ERROR: &str =
    "Could not access connection profiles. Check the application data directory and try again.";

struct StoredProfile {
    draft: ConnectionDraft,
    credential_ref: Option<String>,
    ssh_credential_ref: Option<String>,
}

pub(super) struct DuplicateCredentials {
    id: String,
    password_ref: Option<String>,
    ssh_ref: Option<String>,
    password: PasswordChange,
    passphrase: PasswordChange,
}

/// The credential references and Vault writes a profile save will need. This
/// plan performs the identity checks before any secret or SQLite state changes.
struct CredentialPlan {
    database_ref: Option<String>,
    ssh_ref: Option<String>,
    fresh: Vec<(String, String)>,
    obsolete: Vec<String>,
}

impl CredentialPlan {
    fn prepare(
        draft: &ConnectionDraft,
        old: Option<&StoredProfile>,
        password: PasswordChange,
        ssh_passphrase: PasswordChange,
    ) -> Result<Self, String> {
        let old_database_ref = old.and_then(|profile| profile.credential_ref.clone());
        let old_ssh_ref = old.and_then(|profile| profile.ssh_credential_ref.clone());

        let (database_ref, database_write) = match password {
            PasswordChange::Keep => {
                if let Some(old) = old {
                    check_same_target(draft, old)?;
                }
                (old_database_ref.clone(), None)
            }
            PasswordChange::Forget => (None, None),
            PasswordChange::Replace { value } => {
                validate_password(&value)?;
                let reference = uuid::Uuid::new_v4().to_string();
                (Some(reference.clone()), Some((reference, value)))
            }
        };

        let (ssh_ref, ssh_write) = match ssh_passphrase {
            PasswordChange::Keep => {
                if old_ssh_ref.is_some() {
                    if let Some(old) = old {
                        check_same_ssh_identity(draft, old)?;
                    }
                }
                (old_ssh_ref.clone(), None)
            }
            PasswordChange::Forget => (None, None),
            PasswordChange::Replace { value } => {
                if draft.ssh.is_none() {
                    return Err("Enable SSH before saving an SSH credential.".into());
                }
                if draft
                    .ssh
                    .as_ref()
                    .is_some_and(|ssh| ssh.auth == crate::ssh::model::SshAuth::Agent)
                {
                    return Err("An SSH agent login does not use a saved SSH credential.".into());
                }
                validate_password(&value)?;
                let reference = uuid::Uuid::new_v4().to_string();
                (Some(reference.clone()), Some((reference, value)))
            }
        };

        let fresh = [database_write, ssh_write].into_iter().flatten().collect();
        let obsolete = [
            if database_ref != old_database_ref {
                old_database_ref
            } else {
                None
            },
            if ssh_ref != old_ssh_ref {
                old_ssh_ref
            } else {
                None
            },
        ]
        .into_iter()
        .flatten()
        .collect();

        Ok(Self {
            database_ref,
            ssh_ref,
            fresh,
            obsolete,
        })
    }
}

// Version 0.1.5 rejects unknown JSON fields. Keep the extra preference
// beside the old profile and change both in the same SQLite transaction.
fn profile_json(draft: &ConnectionDraft) -> serde_json::Result<String> {
    let mut persisted = draft.clone();
    persisted.private_session = None;
    serde_json::to_string(&persisted)
}

fn save_privacy(db: &Connection, draft: &ConnectionDraft) -> rusqlite::Result<usize> {
    db.execute(
        if draft.private_session == Some(true) {
            "INSERT OR IGNORE INTO private_profiles (profile_id) VALUES (?1)"
        } else {
            "DELETE FROM private_profiles WHERE profile_id=?1"
        },
        [draft.id.as_deref()],
    )
}

impl StoredProfile {
    fn decode(
        id: &str,
        json: &str,
        credential_ref: Option<String>,
        ssh_credential_ref: Option<String>,
    ) -> Result<Self, String> {
        validate_id(id)?;
        let draft: ConnectionDraft = serde_json::from_str(json).map_err(|_| STORAGE_ERROR)?;
        draft.validate_config()?;
        if draft.id.as_deref() != Some(id) {
            return Err(STORAGE_ERROR.into());
        }
        if let Some(reference) = &credential_ref {
            validate_id(reference)?;
        }
        if let Some(reference) = &ssh_credential_ref {
            validate_id(reference)?;
            if draft.ssh.is_none() {
                return Err(STORAGE_ERROR.into());
            }
        }
        Ok(Self {
            draft,
            credential_ref,
            ssh_credential_ref,
        })
    }

    fn public(self) -> ConnectionProfile {
        ConnectionProfile {
            target_key: self.draft.target_key(),
            has_password: self.credential_ref.is_some(),
            has_ssh_passphrase: self.ssh_credential_ref.is_some(),
            draft: self.draft,
        }
    }
}

enum PendingSecret {
    Absent,
    Provided(String),
    Stored(String),
}

impl PendingSecret {
    fn resolve(self, vault: &dyn CredentialStore) -> Result<Option<String>, String> {
        match self {
            Self::Absent => Ok(None),
            Self::Provided(value) => Ok(Some(value)),
            Self::Stored(reference) => vault.get(&reference).map(Some),
        }
    }
}

pub(super) struct PreparedCredentials {
    draft: ConnectionDraft,
    password: PendingSecret,
    passphrase: PendingSecret,
    vault: Arc<dyn CredentialStore>,
}

impl PreparedCredentials {
    pub(super) fn resolve(self) -> Result<(ConnectionDraft, String, Option<String>), String> {
        let password = self
            .password
            .resolve(self.vault.as_ref())?
            .unwrap_or_default();
        let passphrase = self.passphrase.resolve(self.vault.as_ref())?;
        Ok((self.draft, password, passphrase))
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
        let version: i64 = db
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .map_err(|_| STORAGE_ERROR)?;
        match version {
            0 => db.execute_batch("BEGIN IMMEDIATE; CREATE TABLE connection_profiles (id TEXT PRIMARY KEY NOT NULL, config TEXT NOT NULL, credential_ref TEXT, ssh_credential_ref TEXT); PRAGMA user_version = 2; COMMIT;").map_err(|_| STORAGE_ERROR)?,
            1 => db.execute_batch("BEGIN IMMEDIATE; ALTER TABLE connection_profiles ADD COLUMN ssh_credential_ref TEXT; PRAGMA user_version = 2; COMMIT;").map_err(|_| STORAGE_ERROR)?,
            2 => (),
            _ => return Err(STORAGE_ERROR.into()),
        }
        db.execute_batch("CREATE TABLE IF NOT EXISTS private_profiles (
            profile_id TEXT PRIMARY KEY NOT NULL REFERENCES connection_profiles(id) ON DELETE CASCADE
        )").map_err(|_| STORAGE_ERROR)?;
        Ok(Self { db, vault })
    }

    fn get(&self, id: &str) -> Result<StoredProfile, String> {
        validate_id(id)?;
        let row = self
            .db
            .query_row(
                "SELECT config, credential_ref, ssh_credential_ref, EXISTS(SELECT 1 FROM private_profiles WHERE profile_id=?1) FROM connection_profiles WHERE id = ?1",
                [id],
                |row| Ok((row.get::<_,String>(0)?, row.get(1)?, row.get(2)?, row.get::<_,bool>(3)?)),
            )
            .optional()
            .map_err(|_| STORAGE_ERROR)?;
        let (json, credential_ref, ssh_credential_ref, private) =
            row.ok_or("This connection no longer exists. Reload the connection list.")?;
        let mut profile = StoredProfile::decode(id, &json, credential_ref, ssh_credential_ref)?;
        profile.draft.private_session = private.then_some(true);
        Ok(profile)
    }

    pub fn draft(&self, id: &str) -> Result<ConnectionDraft, String> {
        Ok(self.get(id)?.draft)
    }

    pub fn contains(&self, id: &str) -> Result<bool, String> {
        self.db
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM connection_profiles WHERE id = ?1)",
                [id],
                |row| row.get(0),
            )
            .map_err(|_| STORAGE_ERROR.into())
    }

    pub fn query_policy(&self, id: &str) -> Result<(bool, Engine), String> {
        let draft = self.get(id)?.draft;
        Ok((draft.read_only, draft.engine))
    }

    /// File profiles together without changing credentials or invalidating live sessions.
    pub fn set_folder(&self, ids: &[String], folder: &str) -> Result<(), String> {
        let transaction = rusqlite::Transaction::new_unchecked(
            &self.db,
            rusqlite::TransactionBehavior::Immediate,
        )
        .map_err(|_| STORAGE_ERROR)?;
        for id in ids {
            let mut draft = self.draft(id)?;
            draft.folder = folder.to_owned();
            draft.validate()?;
            let config = profile_json(&draft).map_err(|_| STORAGE_ERROR)?;
            transaction
                .execute(
                    "UPDATE connection_profiles SET config = ?1 WHERE id = ?2",
                    params![config, id],
                )
                .map_err(|_| STORAGE_ERROR)?;
        }
        transaction.commit().map_err(|_| STORAGE_ERROR.into())
    }

    pub fn list(&self) -> Result<Vec<ConnectionProfile>, String> {
        let mut statement = self
            .db
            .prepare("SELECT id, config, credential_ref, ssh_credential_ref, EXISTS(SELECT 1 FROM private_profiles WHERE profile_id=connection_profiles.id) FROM connection_profiles ORDER BY rowid")
            .map_err(|_| STORAGE_ERROR)?;
        let rows = statement
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, Option<String>>(2)?,
                    row.get::<_, Option<String>>(3)?,
                    row.get::<_, bool>(4)?,
                ))
            })
            .map_err(|_| STORAGE_ERROR)?;
        rows.map(|row| {
            let (id, json, credential_ref, ssh_credential_ref, private) =
                row.map_err(|_| STORAGE_ERROR)?;
            let mut profile =
                StoredProfile::decode(&id, &json, credential_ref, ssh_credential_ref)?;
            profile.draft.private_session = private.then_some(true);
            profile.draft.validate_ca()?;
            Ok(profile.public())
        })
        .collect()
    }

    pub fn import_profiles(
        &self,
        drafts: Vec<super::backup::PortableProfile>,
    ) -> Result<Vec<super::backup::ProfileColor>, String> {
        // Validate every profile before changing storage or opening any connection.
        for (index, (draft, _)) in drafts.iter().enumerate() {
            draft
                .validate()
                .map_err(|error| format!("Profile {}: {error}", index + 1))?;
        }
        let transaction = Transaction::new_unchecked(&self.db, TransactionBehavior::Immediate)
            .map_err(|_| STORAGE_ERROR)?;
        let mut taken: Vec<String> = self
            .list()?
            .into_iter()
            .map(|profile| profile.draft.name)
            .collect();
        let mut imported = Vec::with_capacity(drafts.len());
        for (mut draft, color) in drafts {
            if taken.contains(&draft.name) {
                draft.name = copy_name(&draft.name, &taken);
            }
            taken.push(draft.name.clone());
            let id = uuid::Uuid::new_v4().to_string();
            draft.id = Some(id.clone());
            imported.push(super::backup::ProfileColor { id, color });
            if draft.private_session == Some(true) {
                draft.history_enabled = false;
            }
            let json = profile_json(&draft).map_err(|_| STORAGE_ERROR)?;
            transaction
                .execute(
                    "INSERT INTO connection_profiles (id, config) VALUES (?1, ?2)",
                    params![draft.id.as_deref(), json],
                )
                .and_then(|_| save_privacy(&transaction, &draft))
                .map_err(|_| STORAGE_ERROR)?;
        }
        transaction.commit().map_err(|_| STORAGE_ERROR)?;
        Ok(imported)
    }

    #[cfg(test)]
    pub fn save(
        &self,
        draft: ConnectionDraft,
        password: PasswordChange,
    ) -> Result<SaveConnectionResult, String> {
        self.save_with_ssh(draft, password, PasswordChange::Forget)
    }

    pub fn save_with_ssh(
        &self,
        mut draft: ConnectionDraft,
        password: PasswordChange,
        ssh_passphrase: PasswordChange,
    ) -> Result<SaveConnectionResult, String> {
        draft.validate()?;
        let password = password_change(&draft, password)?;
        // Serialize cross-instance edits before reading old credential references.
        let transaction = Transaction::new_unchecked(&self.db, TransactionBehavior::Immediate)
            .map_err(|_| STORAGE_ERROR)?;
        let old = draft.id.as_ref().map(|id| self.get(id)).transpose()?;
        let credentials = CredentialPlan::prepare(&draft, old.as_ref(), password, ssh_passphrase)?;
        let mut fresh_refs = Vec::new();
        for (reference, value) in &credentials.fresh {
            fresh_refs.push(reference.clone());
            if let Err(error) = self.vault.set(reference, value) {
                return Err(self.rollback_fresh(&fresh_refs, error));
            }
        }
        if draft.id.is_none() {
            draft.id = Some(uuid::Uuid::new_v4().to_string());
        }
        if draft.private_session == Some(true) {
            draft.history_enabled = false;
        }
        let persisted = profile_json(&draft)
            .map_err(|_| STORAGE_ERROR)
            .and_then(|json| {
                transaction.execute(
                    "INSERT INTO connection_profiles (id, config, credential_ref, ssh_credential_ref) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(id) DO UPDATE SET config=excluded.config, credential_ref=excluded.credential_ref, ssh_credential_ref=excluded.ssh_credential_ref",
                    params![draft.id.as_deref(), json, credentials.database_ref.as_deref(), credentials.ssh_ref.as_deref()],
                ).and_then(|_|save_privacy(&transaction,&draft)).and_then(|_| transaction.commit()).map_err(|_| STORAGE_ERROR)
            });
        if persisted.is_err() {
            return Err(self.rollback_fresh(&fresh_refs, STORAGE_ERROR.into()));
        }
        let warning = self.cleanup_many(credentials.obsolete.into_iter());
        Ok(SaveConnectionResult {
            profile: ConnectionProfile {
                target_key: draft.target_key(),
                draft,
                has_password: credentials.database_ref.is_some(),
                has_ssh_passphrase: credentials.ssh_ref.is_some(),
            },
            warning,
        })
    }

    /// A second profile with the same settings and its own copies of the
    /// saved secrets, named apart from every existing one. The copies are new
    /// Keychain entries: deleting either profile must not take the other's
    /// password with it.
    pub(super) fn prepare_duplicate(
        &self,
        id: String,
    ) -> Result<impl FnOnce() -> Result<DuplicateCredentials, String> + Send + 'static, String>
    {
        let old = self.get(&id)?;
        let vault = self.vault.clone();
        Ok(move || {
            let copy_secret = |reference: &Option<String>| -> Result<PasswordChange, String> {
                Ok(match reference {
                    Some(reference) => PasswordChange::Replace {
                        value: vault.get(reference)?,
                    },
                    None => PasswordChange::Forget,
                })
            };
            let password = copy_secret(&old.credential_ref)?;
            let passphrase = copy_secret(&old.ssh_credential_ref)?;
            Ok(DuplicateCredentials {
                id,
                password_ref: old.credential_ref,
                ssh_ref: old.ssh_credential_ref,
                password,
                passphrase,
            })
        })
    }

    pub(super) fn save_duplicate(
        &self,
        copy: DuplicateCredentials,
    ) -> Result<SaveConnectionResult, String> {
        let old = self.get(&copy.id)?;
        if old.credential_ref != copy.password_ref || old.ssh_credential_ref != copy.ssh_ref {
            return Err("The saved credentials changed. Duplicate the connection again.".into());
        }
        let taken: Vec<String> = self
            .list()?
            .into_iter()
            .map(|profile| profile.draft.name)
            .collect();
        let mut draft = old.draft;
        draft.id = None;
        draft.name = copy_name(&draft.name, &taken);
        self.save_with_ssh(draft, copy.password, copy.passphrase)
    }

    #[cfg(test)]
    fn duplicate(&self, id: &str) -> Result<SaveConnectionResult, String> {
        let copy = self.prepare_duplicate(id.to_owned())?()?;
        self.save_duplicate(copy)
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
            warning: self.cleanup_many(
                [old.credential_ref, old.ssh_credential_ref]
                    .into_iter()
                    .flatten(),
            ),
        })
    }

    fn cleanup_many(&self, references: impl Iterator<Item = String>) -> Option<String> {
        let mut failed = false;
        for reference in references {
            failed |= self.vault.delete(&reference).is_err();
        }
        failed.then(|| "The profile change was saved, but an old credential entry could not be removed from Keychain.".into())
    }

    fn rollback_fresh(&self, references: &[String], error: String) -> String {
        if self.cleanup_many(references.iter().cloned()).is_some() {
            "Profile was not saved. A new credential entry could not be removed from Keychain."
                .into()
        } else {
            error
        }
    }

    pub(super) fn prepare_session_credentials(
        &self,
        id: &str,
    ) -> Result<PreparedCredentials, String> {
        let StoredProfile {
            draft,
            credential_ref,
            ssh_credential_ref,
        } = self.get(id)?;
        let password = if draft.uses_aws_database_credentials() {
            PendingSecret::Absent
        } else {
            credential_ref.map_or(PendingSecret::Absent, PendingSecret::Stored)
        };
        Ok(PreparedCredentials {
            draft,
            password,
            passphrase: ssh_credential_ref.map_or(PendingSecret::Absent, PendingSecret::Stored),
            vault: self.vault.clone(),
        })
    }

    pub(super) fn prepare_credentials(
        &self,
        draft: ConnectionDraft,
        password: PasswordChange,
        passphrase: PasswordChange,
    ) -> Result<PreparedCredentials, String> {
        draft.validate()?;
        let old = if (!draft.uses_aws_database_credentials()
            && matches!(password, PasswordChange::Keep))
            || matches!(passphrase, PasswordChange::Keep)
        {
            draft.id.as_deref().map(|id| self.get(id)).transpose()?
        } else {
            None
        };
        let password = Self::pending_password(&draft, password, old.as_ref())?;
        let passphrase = Self::pending_passphrase(&draft, passphrase, old.as_ref())?;
        Ok(PreparedCredentials {
            draft,
            password,
            passphrase,
            vault: self.vault.clone(),
        })
    }

    fn pending_password(
        draft: &ConnectionDraft,
        password: PasswordChange,
        old: Option<&StoredProfile>,
    ) -> Result<PendingSecret, String> {
        match password_change(draft, password)? {
            PasswordChange::Replace { value } => {
                validate_password(&value)?;
                Ok(PendingSecret::Provided(value))
            }
            PasswordChange::Forget => Ok(PendingSecret::Absent),
            PasswordChange::Keep => {
                let Some(old) = old else {
                    return Ok(PendingSecret::Absent);
                };
                check_same_target(draft, old)?;
                Ok(old
                    .credential_ref
                    .clone()
                    .map_or(PendingSecret::Absent, PendingSecret::Stored))
            }
        }
    }

    fn pending_passphrase(
        draft: &ConnectionDraft,
        passphrase: PasswordChange,
        old: Option<&StoredProfile>,
    ) -> Result<PendingSecret, String> {
        match passphrase {
            PasswordChange::Replace { value } => {
                if draft.ssh.is_none() {
                    return Err("Enable SSH before entering an SSH credential.".into());
                }
                validate_password(&value)?;
                Ok(PendingSecret::Provided(value))
            }
            PasswordChange::Forget => Ok(PendingSecret::Absent),
            PasswordChange::Keep => {
                let Some(old) = old else {
                    return Ok(PendingSecret::Absent);
                };
                if old.ssh_credential_ref.is_some() {
                    check_same_ssh_identity(draft, old)?;
                }
                Ok(old
                    .ssh_credential_ref
                    .clone()
                    .map_or(PendingSecret::Absent, PendingSecret::Stored))
            }
        }
    }

    #[cfg(test)]
    fn resolve_password(
        &self,
        draft: &ConnectionDraft,
        password: PasswordChange,
    ) -> Result<String, String> {
        self.prepare_credentials(draft.clone(), password, PasswordChange::Forget)
            .and_then(PreparedCredentials::resolve)
            .map(|(_, password, _)| password)
    }

    #[cfg(test)]
    fn resolve_ssh_passphrase(
        &self,
        draft: &ConnectionDraft,
        passphrase: PasswordChange,
    ) -> Result<Option<String>, String> {
        self.prepare_credentials(draft.clone(), PasswordChange::Forget, passphrase)
            .and_then(PreparedCredentials::resolve)
            .map(|(_, _, passphrase)| passphrase)
    }
}

/// `name copy`, then `name copy 2` and on, cut so it still fits the 128
/// bytes a name may hold without splitting a character.
fn copy_name(name: &str, taken: &[String]) -> String {
    (1..)
        .map(|number| {
            let suffix = if number == 1 {
                " copy".to_string()
            } else {
                format!(" copy {number}")
            };
            let mut end = name.len().min(128 - suffix.len());
            while !name.is_char_boundary(end) {
                end -= 1;
            }
            format!("{}{suffix}", &name[..end])
        })
        .find(|candidate| !taken.contains(candidate))
        .expect("an unused number exists")
}

fn password_change(
    draft: &ConnectionDraft,
    password: PasswordChange,
) -> Result<PasswordChange, String> {
    if !draft.uses_aws_database_credentials() {
        return Ok(password);
    }
    if matches!(password, PasswordChange::Replace { .. }) {
        let source = if draft.uses_iam_auth() {
            "AWS IAM authentication"
        } else {
            "AWS Secrets Manager"
        };
        return Err(format!(
            "A database password cannot be saved or used with {source}."
        ));
    }
    Ok(PasswordChange::Forget)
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

fn check_same_ssh_identity(draft: &ConnectionDraft, old: &StoredProfile) -> Result<(), String> {
    if draft.ssh.is_none() {
        return Err("Remove the saved SSH credential before disabling SSH.".into());
    }
    if draft.ssh != old.draft.ssh {
        return Err("SSH identity changed. Enter the password or key passphrase again, or choose to remove the saved one.".into());
    }
    Ok(())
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
        fail_delete_on_call: Mutex<Option<usize>>,
        fail_set_on_call: Mutex<Option<usize>>,
        set_calls: Mutex<usize>,
        delete_calls: Mutex<usize>,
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
            let mut calls = self.set_calls.lock().unwrap();
            *calls += 1;
            if self.fail_set_on_call.lock().unwrap().as_ref() == Some(&*calls) {
                return Err("Keychain locked".into());
            }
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
            let mut calls = self.delete_calls.lock().unwrap();
            *calls += 1;
            if self.fail_delete_on_call.lock().unwrap().as_ref() == Some(&*calls) {
                return Err("Keychain locked".into());
            }
            if *self.fail_delete.lock().unwrap() {
                return Err("Keychain locked".into());
            }
            self.secrets.lock().unwrap().remove(key);
            Ok(())
        }
    }
    #[test]
    fn profile_backup_import_is_atomic_and_does_not_copy_credentials() {
        use crate::connections::backup;
        let dir = tempfile::tempdir().unwrap();
        let vault = Arc::new(TestVault::default());
        let store = ProfileStore::open(dir.path(), vault.clone()).unwrap();
        let original = store
            .save_with_ssh(
                ssh_draft(),
                replace("database-secret"),
                replace("ssh-secret"),
            )
            .unwrap()
            .profile;
        let drafts = vec![original.draft.clone()];
        let old_format = backup::encode(drafts.clone(), vec![]).unwrap();
        assert!(backup::parse(&old_format).unwrap()[0].1.is_none());
        let bytes = backup::encode(
            drafts,
            vec![backup::ProfileColor {
                id: original.draft.id.clone().unwrap(),
                color: Some(backup::ConnectionColor::Red),
            }],
        )
        .unwrap();
        let json = String::from_utf8_lossy(&bytes);
        assert!(!json.contains("database-secret"));
        assert!(!json.contains("ssh-secret"));
        assert!(!json.contains(original.draft.id.as_ref().unwrap()));
        let mut parsed = backup::parse(&bytes).unwrap();
        assert_eq!(
            parsed[0].0.ssh.as_ref().unwrap().host,
            original.draft.ssh.as_ref().unwrap().host
        );
        let mut invalid = parsed[0].clone();
        invalid.0.port = 0;
        parsed.push(invalid);
        assert!(store.import_profiles(parsed).is_err());
        assert_eq!(store.list().unwrap().len(), 1);

        let imported = store
            .import_profiles(backup::parse(&bytes).unwrap())
            .unwrap();
        let profiles = store.list().unwrap();
        assert_eq!(imported.len(), 1);
        assert_eq!(imported[0].color, Some(backup::ConnectionColor::Red));
        assert_eq!(Some(&imported[0].id), profiles[1].draft.id.as_ref());
        assert_eq!(profiles.len(), 2);
        assert_ne!(profiles[1].draft.id, original.draft.id);
        assert_ne!(profiles[1].draft.name, original.draft.name);
        assert!(!profiles[1].has_password);
        assert!(!profiles[1].has_ssh_passphrase);
        assert_eq!(*vault.set_calls.lock().unwrap(), 2);
    }

    #[test]
    fn portable_profiles_require_a_local_secrets_manager_reference() {
        use crate::aws::model::{AwsAuthMode, AwsSettings};
        use crate::connections::backup;
        let dir = tempfile::tempdir().unwrap();
        let store = ProfileStore::open(dir.path(), Arc::new(TestVault::default())).unwrap();
        let mut draft = example();
        draft.username.clear();
        draft.aws = Some(AwsSettings {
            auth: AwsAuthMode::SecretsManager,
            secret_id: Some("prod/orders".into()),
            ..Default::default()
        });
        let encoded = backup::encode(vec![draft.clone()], vec![]).unwrap();
        assert!(!String::from_utf8_lossy(&encoded).contains("prod/orders"));

        let untrusted = serde_json::json!({"version": 1, "profiles": [draft]});
        let imported = store
            .import_profiles(backup::parse(untrusted.to_string().as_bytes()).unwrap())
            .unwrap();
        let imported = store.draft(&imported[0].id).unwrap();
        assert!(imported.uses_secrets_manager());
        assert!(imported.aws.unwrap().secret_id.is_none());
    }

    #[test]
    fn aws_database_credentials_reject_and_forget_static_passwords() {
        use crate::aws::model::{AwsAuthMode, AwsSettings};
        for (auth, secret_id) in [
            (AwsAuthMode::Iam, None),
            (AwsAuthMode::SecretsManager, Some("prod/database".into())),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let vault = Arc::new(TestVault::default());
            let store = ProfileStore::open(dir.path(), vault.clone()).unwrap();
            let saved = store
                .save(example(), replace("example-static-password"))
                .unwrap();
            let mut draft = saved.profile.draft;
            draft.aws = Some(AwsSettings {
                auth,
                region: "us-east-1".into(),
                secret_id: secret_id.clone(),
                ..Default::default()
            });
            assert!(store
                .save(draft.clone(), replace("other-example-password"))
                .is_err());
            let saved = store.save(draft, PasswordChange::Keep).unwrap();
            assert!(!saved.profile.has_password);
            assert_eq!(
                saved.profile.draft.aws.as_ref().unwrap().secret_id,
                secret_id
            );
            assert_eq!(
                store
                    .resolve_password(&saved.profile.draft, PasswordChange::Keep)
                    .unwrap(),
                ""
            );
            assert_eq!(*vault.set_calls.lock().unwrap(), 1);
        }
    }

    fn replace(value: &str) -> PasswordChange {
        PasswordChange::Replace {
            value: value.into(),
        }
    }

    fn ssh_draft() -> ConnectionDraft {
        let mut draft = example();
        draft.ssh = Some(crate::ssh::model::example());
        draft
    }

    #[test]
    fn v1_profile_migrates_without_losing_its_database_credential() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("profiles.sqlite3");
        let id = uuid::Uuid::new_v4().to_string();
        let reference = uuid::Uuid::new_v4().to_string();
        let mut draft = example();
        draft.id = Some(id.clone());
        let db = Connection::open(&path).unwrap();
        db.execute_batch("CREATE TABLE connection_profiles (id TEXT PRIMARY KEY NOT NULL, config TEXT NOT NULL, credential_ref TEXT); PRAGMA user_version = 1;").unwrap();
        db.execute(
            "INSERT INTO connection_profiles (id, config, credential_ref) VALUES (?1, ?2, ?3)",
            params![id, serde_json::to_string(&draft).unwrap(), reference],
        )
        .unwrap();
        drop(db);
        let vault = Arc::new(TestVault::default());
        vault.set(&reference, "legacy-secret").unwrap();
        let store = ProfileStore::open(directory.path(), vault).unwrap();
        let version: i64 = store
            .db
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap();
        assert_eq!(version, 2);
        let profile = store.list().unwrap().pop().unwrap();
        assert!(profile.has_password);
        assert!(!profile.has_ssh_passphrase);
        assert_eq!(
            store
                .resolve_password(&profile.draft, PasswordChange::Keep)
                .unwrap(),
            "legacy-secret"
        );
    }

    #[test]
    fn enabling_privacy_preserves_the_legacy_profile_and_saved_credential() {
        let dir = tempfile::tempdir().unwrap();
        let vault = Arc::new(TestVault::default());
        let store = ProfileStore::open(dir.path(), vault.clone()).unwrap();
        let mut draft = example();
        draft.tls_mode = TlsMode::Disable;
        let old = store.save(draft, replace("test-only")).unwrap().profile;
        let id = old.draft.id.clone().unwrap();
        // Recreate the 0.1.5 schema before opening it with the candidate.
        store
            .db
            .execute_batch("DROP TABLE private_profiles")
            .unwrap();
        drop(store);
        let store = ProfileStore::open(dir.path(), vault.clone()).unwrap();
        let mut changed = store.draft(&id).unwrap();
        assert_eq!(
            profile_json(&changed).unwrap(),
            profile_json(&old.draft).unwrap()
        );
        changed.private_session = Some(true);
        store.save(changed, PasswordChange::Keep).unwrap();
        drop(store);
        let reopened = ProfileStore::open(dir.path(), vault).unwrap();
        let profile = reopened.list().unwrap().pop().unwrap();
        assert_eq!(profile.draft.private_session, Some(true));
        assert_eq!(profile.target_key, old.target_key);
        assert_eq!(profile.draft.tls_mode, TlsMode::Disable);
        assert!(!profile.draft.history_enabled);
        let stored = reopened.draft(&id).unwrap();
        assert_eq!(stored.private_session, Some(true));
        assert_eq!(
            reopened
                .resolve_password(&stored, PasswordChange::Keep)
                .unwrap(),
            "test-only"
        );
        let json: String = reopened
            .db
            .query_row(
                "SELECT config FROM connection_profiles WHERE id=?1",
                [&id],
                |row| row.get(0),
            )
            .unwrap();
        assert!(!json.contains("privateSession"));
        assert!(!json.contains("test-only"));
    }

    #[test]
    fn a_duplicate_is_a_new_profile_holding_its_own_copies_of_the_secrets() {
        let directory = tempfile::tempdir().unwrap();
        let vault = Arc::new(TestVault::default());
        let store = ProfileStore::open(directory.path(), vault.clone()).unwrap();
        let original = store
            .save_with_ssh(ssh_draft(), replace("db-secret"), replace("ssh-secret"))
            .unwrap()
            .profile;
        let copy = store
            .duplicate(original.draft.id.as_deref().unwrap())
            .unwrap()
            .profile;
        assert_ne!(copy.draft.id, original.draft.id);
        assert_eq!(copy.draft.name, "Local PostgreSQL copy");
        assert_eq!(copy.draft.host, original.draft.host);
        assert_eq!(copy.draft.ssh, original.draft.ssh);
        assert!(copy.has_password && copy.has_ssh_passphrase);
        // Four entries: deleting the original must leave the copy's intact.
        assert_eq!(vault.secrets.lock().unwrap().len(), 4);
        store.delete(original.draft.id.as_deref().unwrap()).unwrap();
        let draft = copy.draft.clone();
        assert_eq!(
            store
                .resolve_password(&draft, PasswordChange::Keep)
                .unwrap(),
            "db-secret"
        );
        assert_eq!(
            store
                .resolve_ssh_passphrase(&draft, PasswordChange::Keep)
                .unwrap()
                .as_deref(),
            Some("ssh-secret")
        );
        // A second copy of the copy is numbered rather than named twice.
        let again = store
            .duplicate(copy.draft.id.as_deref().unwrap())
            .unwrap()
            .profile;
        assert_eq!(again.draft.name, "Local PostgreSQL copy copy");
        let third = store
            .duplicate(copy.draft.id.as_deref().unwrap())
            .unwrap()
            .profile;
        assert_eq!(third.draft.name, "Local PostgreSQL copy copy 2");
    }

    #[test]
    fn a_copy_name_fits_the_name_limit_without_splitting_a_character() {
        let long = "é".repeat(64);
        let name = copy_name(&long, &[]);
        assert!(name.len() <= 128 && name.ends_with(" copy"));
        assert_eq!(copy_name("a", &["a copy".into()]), "a copy 2");
    }

    #[test]
    fn database_password_and_ssh_passphrase_are_independent_secrets() {
        let directory = tempfile::tempdir().unwrap();
        let vault = Arc::new(TestVault::default());
        let store = ProfileStore::open(directory.path(), vault.clone()).unwrap();
        let saved = store
            .save_with_ssh(
                ssh_draft(),
                replace("db-distinctive-747"),
                replace("ssh-distinctive-927"),
            )
            .unwrap()
            .profile;
        assert!(saved.has_password);
        assert!(saved.has_ssh_passphrase);
        assert_eq!(vault.secrets.lock().unwrap().len(), 2);
        assert_eq!(
            store
                .resolve_password(&saved.draft, PasswordChange::Keep)
                .unwrap(),
            "db-distinctive-747"
        );
        assert_eq!(
            store
                .resolve_ssh_passphrase(&saved.draft, PasswordChange::Keep)
                .unwrap(),
            Some("ssh-distinctive-927".into())
        );
        let json = serde_json::to_string(&saved).unwrap();
        let bytes = std::fs::read(directory.path().join("profiles.sqlite3")).unwrap();
        for secret in ["db-distinctive-747", "ssh-distinctive-927"] {
            assert!(!json.contains(secret));
            assert!(!bytes
                .windows(secret.len())
                .any(|window| window == secret.as_bytes()));
        }
        let saved = store
            .save_with_ssh(saved.draft, PasswordChange::Forget, PasswordChange::Keep)
            .unwrap()
            .profile;
        assert!(!saved.has_password);
        assert!(saved.has_ssh_passphrase);
        assert_eq!(vault.secrets.lock().unwrap().len(), 1);
    }

    #[test]
    fn disabling_ssh_requires_explicit_passphrase_forget_and_deletion_removes_both() {
        let directory = tempfile::tempdir().unwrap();
        let vault = Arc::new(TestVault::default());
        let store = ProfileStore::open(directory.path(), vault.clone()).unwrap();
        let saved = store
            .save_with_ssh(ssh_draft(), replace("db"), replace("ssh"))
            .unwrap()
            .profile;
        let mut disabled = saved.draft.clone();
        disabled.ssh = None;
        assert!(store
            .save_with_ssh(disabled, replace("db2"), PasswordChange::Keep)
            .is_err());
        assert_eq!(vault.secrets.lock().unwrap().len(), 2);
        store.delete(saved.draft.id.as_ref().unwrap()).unwrap();
        assert!(vault.secrets.lock().unwrap().is_empty());
    }

    #[test]
    fn disabling_ssh_with_forget_removes_only_the_passphrase() {
        let directory = tempfile::tempdir().unwrap();
        let vault = Arc::new(TestVault::default());
        let store = ProfileStore::open(directory.path(), vault.clone()).unwrap();
        let saved = store
            .save_with_ssh(ssh_draft(), replace("db"), replace("ssh"))
            .unwrap()
            .profile;
        let mut disabled = saved.draft;
        disabled.ssh = None;
        let saved = store
            .save_with_ssh(disabled, replace("new-db"), PasswordChange::Forget)
            .unwrap()
            .profile;
        assert!(saved.has_password);
        assert!(!saved.has_ssh_passphrase);
        assert_eq!(vault.secrets.lock().unwrap().len(), 1);
        assert_eq!(
            store
                .resolve_ssh_passphrase(&saved.draft, PasswordChange::Keep)
                .unwrap(),
            None
        );
    }

    #[test]
    fn deletion_attempts_both_credential_entries_even_if_one_cleanup_fails() {
        let directory = tempfile::tempdir().unwrap();
        let vault = Arc::new(TestVault::default());
        let store = ProfileStore::open(directory.path(), vault.clone()).unwrap();
        let saved = store
            .save_with_ssh(ssh_draft(), replace("db"), replace("ssh"))
            .unwrap()
            .profile;
        *vault.fail_delete_on_call.lock().unwrap() = Some(1);
        assert!(store
            .delete(saved.draft.id.as_ref().unwrap())
            .unwrap()
            .warning
            .is_some());
        assert!(store.list().unwrap().is_empty());
        assert_eq!(*vault.delete_calls.lock().unwrap(), 2);
        assert_eq!(vault.secrets.lock().unwrap().len(), 1);
    }

    #[test]
    fn changed_ssh_identity_cannot_keep_passphrase_but_changed_db_can() {
        let directory = tempfile::tempdir().unwrap();
        let vault = Arc::new(TestVault::default());
        let store = ProfileStore::open(directory.path(), vault).unwrap();
        let saved = store
            .save_with_ssh(ssh_draft(), replace("db"), replace("ssh"))
            .unwrap()
            .profile;
        let mut db_changed = saved.draft.clone();
        db_changed.host = "new-db.example.com".into();
        let saved = store
            .save_with_ssh(db_changed, replace("new-db"), PasswordChange::Keep)
            .unwrap()
            .profile;
        assert_eq!(
            store
                .resolve_ssh_passphrase(&saved.draft, PasswordChange::Keep)
                .unwrap(),
            Some("ssh".into())
        );
        let mut ssh_changed = saved.draft.clone();
        ssh_changed.ssh.as_mut().unwrap().username = "another-user".into();
        assert!(store
            .resolve_ssh_passphrase(&ssh_changed, PasswordChange::Keep)
            .is_err());
        assert!(store
            .save_with_ssh(ssh_changed, replace("db-again"), PasswordChange::Keep)
            .is_err());
    }

    // A key passphrase and an account password are not interchangeable, so a
    // profile that switches method must prove the new secret rather than reuse
    // the one it had — otherwise a passphrase would be sent to a server as a
    // password the moment the method changed.
    #[test]
    fn switching_ssh_method_cannot_keep_the_secret_entered_for_the_other_one() {
        use crate::ssh::model::SshAuth;
        let directory = tempfile::tempdir().unwrap();
        let vault = Arc::new(TestVault::default());
        let store = ProfileStore::open(directory.path(), vault).unwrap();
        let saved = store
            .save_with_ssh(ssh_draft(), replace("db"), replace("passphrase"))
            .unwrap()
            .profile;

        let mut by_password = saved.draft.clone();
        let ssh = by_password.ssh.as_mut().unwrap();
        ssh.auth = SshAuth::Password;
        ssh.private_key_path = String::new();
        assert!(store
            .resolve_ssh_passphrase(&by_password, PasswordChange::Keep)
            .is_err());
        assert!(store
            .save_with_ssh(
                by_password.clone(),
                PasswordChange::Keep,
                PasswordChange::Keep
            )
            .is_err());

        // The route is part of the database password's target as well, so the
        // method change re-asks for both secrets, not only the SSH one.
        assert!(store
            .save_with_ssh(
                by_password.clone(),
                PasswordChange::Keep,
                replace("account-password"),
            )
            .is_err());

        // Entering both for the new method is what makes it savable.
        let saved = store
            .save_with_ssh(
                by_password,
                replace("db-again"),
                replace("account-password"),
            )
            .unwrap()
            .profile;
        assert!(saved.has_ssh_passphrase);
        assert_eq!(
            store
                .resolve_ssh_passphrase(&saved.draft, PasswordChange::Keep)
                .unwrap(),
            Some("account-password".into())
        );
    }

    #[test]
    fn second_vault_write_failure_rolls_back_first_fresh_secret() {
        let directory = tempfile::tempdir().unwrap();
        let vault = Arc::new(TestVault::default());
        *vault.fail_set_on_call.lock().unwrap() = Some(2);
        let store = ProfileStore::open(directory.path(), vault.clone()).unwrap();
        assert!(store
            .save_with_ssh(ssh_draft(), replace("db"), replace("ssh"))
            .is_err());
        assert!(store.list().unwrap().is_empty());
        assert!(vault.secrets.lock().unwrap().is_empty());
    }

    #[test]
    fn persistence_failure_rolls_back_both_fresh_secrets() {
        let directory = tempfile::tempdir().unwrap();
        let vault = Arc::new(TestVault::default());
        let store = ProfileStore::open(directory.path(), vault.clone()).unwrap();
        store.db.execute_batch("CREATE TRIGGER deny_insert BEFORE INSERT ON connection_profiles BEGIN SELECT RAISE(ABORT, 'sensitive-storage-error'); END;").unwrap();
        let error = store
            .save_with_ssh(ssh_draft(), replace("db"), replace("ssh"))
            .err()
            .unwrap();
        assert!(!error.contains("sensitive-storage-error"));
        assert!(store.list().unwrap().is_empty());
        assert!(vault.secrets.lock().unwrap().is_empty());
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
    fn folder_changes_are_atomic_and_preserve_credentials() {
        let directory = tempfile::tempdir().unwrap();
        let store = ProfileStore::open(directory.path(), Arc::new(TestVault::default())).unwrap();
        let saved = store
            .save(example(), replace("saved-secret"))
            .unwrap()
            .profile
            .draft;
        let id = saved.id.clone().unwrap();
        assert!(store
            .set_folder(&[id.clone(), uuid::Uuid::new_v4().to_string()], "Team")
            .is_err());
        assert_eq!(store.draft(&id).unwrap().folder, saved.folder);
        store.set_folder(std::slice::from_ref(&id), "Team").unwrap();
        let draft = store.draft(&id).unwrap();
        assert_eq!(draft.folder, "Team");
        assert_eq!(
            store
                .resolve_password(&draft, PasswordChange::Keep)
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
    fn indexed_target_reads_defer_certificate_parsing_to_the_connector() {
        let directory = tempfile::tempdir().unwrap();
        let store = ProfileStore::open(directory.path(), Arc::new(TestVault::default())).unwrap();
        let mut draft = example();
        draft.id = Some(uuid::Uuid::new_v4().to_string());
        draft.ca_certificate_pem = Some("Invalid certificate".into());
        let id = draft.id.as_deref().unwrap();
        store
            .db
            .execute(
                "INSERT INTO connection_profiles (id, config) VALUES (?1, ?2)",
                params![id, serde_json::to_string(&draft).unwrap()],
            )
            .unwrap();

        assert_eq!(store.draft(id).unwrap().target_key(), draft.target_key());
        let (saved, password, _) = store
            .prepare_session_credentials(id)
            .unwrap()
            .resolve()
            .unwrap();
        assert_eq!(saved.target_key(), draft.target_key());
        assert!(password.is_empty());
        assert!(store.list().is_err());
        assert!(super::super::postgres_tls::connector_for(&saved).is_err());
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

#[cfg(test)]
mod agent_credential_tests {
    use super::*;
    #[test]
    fn an_agent_profile_cannot_store_an_ssh_credential() {
        let mut draft = example();
        let mut ssh = crate::ssh::model::example();
        ssh.auth = crate::ssh::model::SshAuth::Agent;
        ssh.private_key_path.clear();
        draft.ssh = Some(ssh);
        assert_eq!(
            CredentialPlan::prepare(
                &draft,
                None,
                PasswordChange::Forget,
                PasswordChange::Replace {
                    value: "unused-secret".into()
                }
            )
            .err()
            .unwrap(),
            "An SSH agent login does not use a saved SSH credential."
        );
    }
}
