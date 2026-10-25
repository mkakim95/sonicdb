use serde::{Deserialize, Serialize};

/// How a bastion login proves who it is. Both methods keep their secret in the
/// same place — the profile's one SSH credential — because a profile logs in
/// one way at a time, and the way it logs in is part of its identity.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum SshAuth {
    /// A key on disk, unlocked by the credential when it is encrypted.
    #[default]
    PrivateKey,
    /// The account's own password, which is the credential itself.
    Password,
    /// The agent signs the login without exposing a private key or passphrase.
    Agent,
}

/// Where a profile's database is reached through. No secret is persisted here:
/// a key is named by its path and read at connect time, and a password lives
/// in the credential store like the database's own.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct SshSettings {
    pub host: String,
    pub port: u16,
    pub username: String,
    /// Absent in every profile stored before password logins existed, and
    /// every one of those was configured with a key.
    #[serde(default)]
    pub auth: SshAuth,
    /// Empty for a password login. Kept as a plain field rather than folded
    /// into `auth` so that a profile written before `auth` existed still
    /// deserializes under `deny_unknown_fields`.
    #[serde(default)]
    pub private_key_path: String,
    /// Empty uses SSH_AUTH_SOCK; older profiles have no agent socket.
    #[serde(default)]
    pub agent_socket_path: String,
}

impl SshSettings {
    pub fn validate(&self) -> Result<(), String> {
        use crate::connections::model::{validate_host, validate_identity};
        validate_host(&self.host)
            .map_err(|_| "Enter an SSH host or IP address without a scheme, port or path.")?;
        if self.port == 0 {
            return Err("SSH port must be between 1 and 65535.".into());
        }
        validate_identity("SSH user", &self.username, 256)?;
        match self.auth {
            SshAuth::Agent => {
                if !self.private_key_path.is_empty() {
                    return Err("An agent login does not use a private key file.".into());
                }
                if !self.agent_socket_path.is_empty() {
                    validate_identity("SSH agent socket", &self.agent_socket_path, 4096)?;
                    if !std::path::Path::new(&self.agent_socket_path).is_absolute() {
                        return Err("Enter the agent socket by its full path.".into());
                    }
                }
            }
            SshAuth::PrivateKey => {
                validate_identity("SSH private key path", &self.private_key_path, 4096)?;
                if !std::path::Path::new(&self.private_key_path).is_absolute() {
                    return Err("Choose the private key by its full path.".into());
                }
            }
            // A key a password login does not use must not be carried along:
            // it would be a path nothing checks until the method is switched
            // back, and it would sit in the profile as a claim that is not so.
            SshAuth::Password => {
                if !self.private_key_path.is_empty() {
                    return Err("A password login does not use a private key.".into());
                }
            }
        }
        if self.auth != SshAuth::Agent && !self.agent_socket_path.is_empty() {
            return Err("Only an agent login uses an agent socket.".into());
        }
        Ok(())
    }

    pub fn uses_password(&self) -> bool {
        self.auth == SshAuth::Password
    }
}

/// Read a private key from disk. A key readable by anyone but its owner is
/// refused, which is what OpenSSH itself does.
pub fn read_private_key(
    path: &str,
    passphrase: Option<&str>,
) -> Result<russh::keys::PrivateKey, String> {
    use std::os::unix::fs::PermissionsExt;
    // Errors here name the key by the user's own words, never by what the
    // filesystem reveals: a path that exists is itself information.
    let metadata = std::fs::metadata(path)
        .map_err(|_| "The SSH private key could not be read. Check the path and try again.")?;
    if !metadata.is_file() {
        return Err("The SSH private key path is not a file.".into());
    }
    if metadata.permissions().mode() & 0o077 != 0 {
        return Err(
            "The SSH private key is readable by other users. Tighten its permissions to 600."
                .into(),
        );
    }
    if metadata.len() > 64 * 1024 {
        return Err("The SSH private key is too large to be a key.".into());
    }
    let contents = std::fs::read_to_string(path)
        .map_err(|_| "The SSH private key could not be read. Check the path and try again.")?;
    russh::keys::decode_secret_key(&contents, passphrase).map_err(|error| {
        match (error, passphrase.is_some()) {
            (russh::keys::Error::KeyIsEncrypted, _) => {
                "The SSH private key is protected by a passphrase. Enter it and try again."
            }
            (_, true) => "The SSH private key could not be decrypted. Check the passphrase.",
            (_, false) => "The SSH private key could not be read as a private key.",
        }
        .to_string()
    })
}

#[cfg(test)]
pub(crate) fn example() -> SshSettings {
    SshSettings {
        host: "bastion.example.com".into(),
        port: 22,
        username: "tunnel".into(),
        auth: SshAuth::PrivateKey,
        private_key_path: "/Users/someone/.ssh/id_ed25519".into(),
        agent_socket_path: String::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reject_a_bastion_address_that_could_change_the_transport_target() {
        for host in [
            "",
            "ssh://bastion",
            "user@bastion",
            "bastion/path",
            "bastion:22",
            "bastion\n",
            " bastion",
        ] {
            let mut ssh = example();
            ssh.host = host.into();
            assert!(ssh.validate().is_err(), "accepted {host:?}");
        }
        for host in ["bastion", "bastion.example.com", "10.0.0.4", "::1"] {
            let mut ssh = example();
            ssh.host = host.into();
            assert!(ssh.validate().is_ok(), "rejected {host}");
        }
    }

    #[test]
    fn reject_an_empty_identity_a_zero_port_and_a_relative_key_path() {
        let mut ssh = example();
        ssh.port = 0;
        assert!(ssh.validate().is_err());
        ssh = example();
        ssh.username = " ".into();
        assert!(ssh.validate().is_err());
        ssh = example();
        ssh.username = "tunnel\u{7}".into();
        assert!(ssh.validate().is_err());
        for path in ["", "~/.ssh/id_ed25519", ".ssh/id_ed25519", "key\0path"] {
            ssh = example();
            ssh.private_key_path = path.into();
            assert!(ssh.validate().is_err(), "accepted {path:?}");
        }
        ssh = example();
        assert!(ssh.validate().is_ok());
    }

    #[test]
    fn a_password_login_is_validated_on_what_it_actually_uses() {
        let mut ssh = example();
        ssh.auth = SshAuth::Password;
        // The key path belongs to the other method and must not ride along.
        assert!(ssh.validate().unwrap_err().contains("private key"));
        ssh.private_key_path = String::new();
        assert!(ssh.validate().is_ok());
        assert!(ssh.uses_password());

        // Everything the two methods share is still required.
        for spoil in [
            (|s: &mut SshSettings| s.host = String::new()) as fn(&mut SshSettings),
            |s: &mut SshSettings| s.port = 0,
            |s: &mut SshSettings| s.username = "  ".into(),
        ] {
            let mut broken = ssh.clone();
            spoil(&mut broken);
            assert!(broken.validate().is_err());
        }
    }

    // Every profile written before this field existed was configured with a
    // key, and must keep working without being rewritten.
    #[test]
    fn settings_stored_before_the_auth_field_existed_are_read_as_key_logins() {
        let stored = serde_json::json!({
            "host": "bastion.example.com",
            "port": 22,
            "username": "tunnel",
            "privateKeyPath": "/Users/someone/.ssh/id_ed25519",
        });
        let settings: SshSettings = serde_json::from_value(stored).unwrap();
        assert_eq!(settings.auth, SshAuth::PrivateKey);
        assert!(!settings.uses_password());
        assert!(settings.validate().is_ok());

        // And a password profile round-trips under the name the UI uses.
        let mut password = example();
        password.auth = SshAuth::Password;
        password.private_key_path = String::new();
        let json = serde_json::to_value(&password).unwrap();
        assert_eq!(json["auth"], "password");
        assert_eq!(
            serde_json::from_value::<SshSettings>(json).unwrap(),
            password
        );
    }

    // The store keeps one secret per profile and binds it to the settings it
    // was entered for. A method change has to count as a different identity,
    // or a key passphrase would be offered to a server as a password.
    #[test]
    fn changing_the_method_changes_the_identity_the_secret_belongs_to() {
        let key = example();
        let mut password = key.clone();
        password.auth = SshAuth::Password;
        password.private_key_path = String::new();
        assert_ne!(key, password);
    }

    #[test]
    fn a_secret_can_never_enter_ssh_settings_through_deserialization() {
        let mut json = serde_json::to_value(example()).unwrap();
        json["passphrase"] = "must-not-persist".into();
        assert!(serde_json::from_value::<SshSettings>(json).is_err());
    }

    #[test]
    fn refuse_a_private_key_readable_by_anyone_but_its_owner() {
        use std::os::unix::fs::PermissionsExt;
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("id_ed25519");
        std::fs::write(&path, "not a key").unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
        let error = read_private_key(path.to_str().unwrap(), None).unwrap_err();
        assert!(error.contains("permissions"), "{error}");
        // A key only its owner can read gets as far as being parsed.
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
        let error = read_private_key(path.to_str().unwrap(), None).unwrap_err();
        assert!(!error.contains("permissions"), "{error}");
    }

    #[test]
    fn a_missing_key_is_reported_without_disclosing_the_filesystem() {
        let error = read_private_key("/var/empty/sonicdb-absent-key", None).unwrap_err();
        assert!(!error.contains("/var/empty"), "{error}");
    }
}

#[cfg(test)]
mod agent_model_tests {
    use super::*;
    #[test]
    fn agent_settings_only_accept_an_optional_absolute_socket() {
        let mut settings = example();
        settings.auth = SshAuth::Agent;
        settings.private_key_path.clear();
        settings.validate().unwrap();
        assert_eq!(serde_json::to_value(settings.auth).unwrap(), "agent");
        settings.agent_socket_path = "relative.sock".into();
        assert!(settings.validate().is_err());
        settings.agent_socket_path = "/tmp/agent.sock".into();
        settings.validate().unwrap();
        settings.private_key_path = "/tmp/key".into();
        assert!(settings.validate().is_err());
        settings.auth = SshAuth::PrivateKey;
        assert!(settings.validate().is_err());
    }
}
