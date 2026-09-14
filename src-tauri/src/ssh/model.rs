use serde::{Deserialize, Serialize};

/// Where a profile's database is reached through. Only the path of the key is
/// persisted; the key itself is read at connect time and never copied.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SshSettings {
    pub host: String,
    pub port: u16,
    pub username: String,
    pub private_key_path: String,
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
        validate_identity("SSH private key path", &self.private_key_path, 4096)?;
        if !std::path::Path::new(&self.private_key_path).is_absolute() {
            return Err("Choose the private key by its full path.".into());
        }
        Ok(())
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
        private_key_path: "/Users/someone/.ssh/id_ed25519".into(),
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
        let error = read_private_key("/var/empty/nimbledb-absent-key", None).unwrap_err();
        assert!(!error.contains("/var/empty"), "{error}");
    }
}
