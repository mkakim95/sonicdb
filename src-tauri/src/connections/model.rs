use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum Engine {
    PostgreSql,
    ClickHouse,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum TlsMode {
    /// Certificate chain and hostname verified.
    VerifyFull,
    /// Certificate chain verified without checking the hostname.
    VerifyCa,
    /// Encryption without verifying the server identity.
    Require,
    Disable,
}

impl TlsMode {
    pub fn encrypts(&self) -> bool {
        *self != Self::Disable
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct ConnectionDraft {
    pub id: Option<String>,
    pub name: String,
    pub engine: Engine,
    pub host: String,
    pub port: u16,
    pub database: String,
    pub username: String,
    pub tls_mode: TlsMode,
    pub ca_certificate_pem: Option<String>,
    /// Empty in old profiles; identity files are read only when connecting.
    #[serde(default)]
    pub client_certificate_path: String,
    #[serde(default)]
    pub client_key_path: String,
    /// ClickHouse database login, distinct from a transport-only identity.
    #[serde(default)]
    pub client_certificate_auth: bool,
    // Validated timeouts are at most 3,600 seconds and serialize as JSON numbers.
    #[cfg_attr(test, ts(type = "number"))]
    pub connect_timeout_seconds: u64,
    // Validated timeouts are at most 3,600 seconds and serialize as JSON numbers.
    #[cfg_attr(test, ts(type = "number"))]
    pub query_timeout_seconds: u64,
    /// Absent in every profile stored before M2.2, which is a direct connection.
    #[serde(default)]
    pub ssh: Option<crate::ssh::model::SshSettings>,
    /// Absent in every profile stored before M2.3. Those profiles were
    /// recording history before the switch existed, so they keep doing it.
    #[serde(default = "recording")]
    pub history_enabled: bool,
    /// Existing profiles were writable before this switch existed.
    #[serde(default)]
    pub read_only: bool,
    /// The databases the explorer shows, or empty for every database the
    /// account can open. Empty is also what every profile stored before the
    /// picker existed has, which is the tree they already had.
    #[serde(default)]
    pub databases: Vec<String>,
    /// The sidebar folder this connection is filed under, empty for the top
    /// level — the folders DataGrip's Database Explorer groups data sources
    /// into. Absent in every profile stored before folders existed, which is
    /// the top level they were already drawn at. It names nothing on the
    /// server, so it is deliberately outside `target_key` and `same_target`:
    /// filing a connection must not invalidate its cache or its password.
    #[serde(default)]
    pub folder: String,
}

/// A selection no larger than one listing: the tree caps a level at
/// `MAX_CHILDREN`, so a longer one could never be shown in full anyway.
pub const MAX_SELECTED_DATABASES: usize = 1_000;

fn recording() -> bool {
    true
}

/// One rule for every address a connection can name. A bastion is validated
/// exactly like a database host: neither may carry a scheme, port or path.
pub fn validate_host(host: &str) -> Result<(), String> {
    let ip = host.parse::<std::net::IpAddr>().is_ok();
    let dns = !host.is_empty()
        && host.len() <= 253
        && host
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b".-_".contains(&c))
        && host.bytes().any(|c| c.is_ascii_alphanumeric());
    if !ip && !dns {
        return Err("Enter a hostname or IP address without a scheme, port or path.".into());
    }
    Ok(())
}

pub fn validate_identity(name: &str, value: &str, limit: usize) -> Result<(), String> {
    if value.trim().is_empty() || value.len() > limit || value.chars().any(char::is_control) {
        return Err(format!(
            "{name} is required and must contain at most {limit} bytes without control characters."
        ));
    }
    Ok(())
}

/// A name may contain any character, so parts are length-prefixed. Joining them
/// with a separator alone would let two different targets produce one string.
fn part(value: &str) -> String {
    format!("{}:{value}", value.len())
}

// FNV-1a. A CA certificate is too large to embed in the fingerprint, and this
// stays identical across toolchains, unlike the standard library's hasher.
fn digest(value: &str) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in value.as_bytes() {
        hash ^= *byte as u64;
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

/// Identify the target a cache entry belongs to. Object visibility follows the
/// role, so a different username must not read what the previous one could see.
impl ConnectionDraft {
    pub fn target_key(&self) -> String {
        let draft = self;
        let engine = match draft.engine {
            Engine::PostgreSql => "postgresql",
            Engine::ClickHouse => "clickhouse",
        };
        let tls = match draft.tls_mode {
            TlsMode::VerifyFull => "verify-full",
            TlsMode::VerifyCa => "verify-ca",
            TlsMode::Require => "require",
            TlsMode::Disable => "disable",
        };
        let route = match &draft.ssh {
            None => "direct".to_string(),
            Some(ssh) => format!(
                "ssh|{}|{}|{}|{}|{}",
                part(&ssh.host),
                ssh.port,
                part(&ssh.username),
                part(&ssh.private_key_path),
                match ssh.auth {
                    crate::ssh::model::SshAuth::Password => "password".to_string(),
                    crate::ssh::model::SshAuth::PrivateKey => "privateKey".to_string(),
                    crate::ssh::model::SshAuth::Agent =>
                        format!("agent|{}", part(&ssh.agent_socket_path)),
                }
            ),
        };
        // The leading number is the fingerprint format itself: changing how a
        // target is described has to invalidate every entry written before it.
        let mut key = format!(
            "3|{}|{}|{}|{}|{}|{}|{:016x}|{}",
            part(engine),
            part(&draft.host),
            part(&draft.port.to_string()),
            part(&draft.database),
            part(&draft.username),
            part(tls),
            digest(draft.ca_certificate_pem.as_deref().unwrap_or_default()),
            route
        );
        // Identity-free profiles retain exactly the fingerprint they had before.
        if !self.client_certificate_path.is_empty() {
            key.push_str(&format!(
                "|client|{}|{}|{}",
                part(&self.client_certificate_path),
                part(&self.client_key_path),
                if self.client_certificate_auth {
                    "certificate"
                } else {
                    "password"
                }
            ));
        }
        key
    }

    pub fn validate(&self) -> Result<(), String> {
        for (name, value, limit) in [
            ("Name", &self.name, 128),
            ("Database", &self.database, 256),
            ("Username", &self.username, 256),
        ] {
            validate_identity(name, value, limit)?;
        }
        validate_host(&self.host)?;
        if self.port == 0 {
            return Err("Port must be between 1 and 65535.".into());
        }
        if !(1..=120).contains(&self.connect_timeout_seconds) {
            return Err("Connection timeout must be between 1 and 120 seconds.".into());
        }
        if !(1..=3600).contains(&self.query_timeout_seconds) {
            return Err("Query timeout must be between 1 and 3600 seconds.".into());
        }
        if let Some(id) = &self.id {
            validate_id(id)?;
        }
        if let Some(ssh) = &self.ssh {
            ssh.validate()?;
        }
        // Empty is the top level. Anything else is a name a user reads in
        // the tree, held to the same rule as every other identity.
        if !self.folder.is_empty() {
            validate_identity("Folder", &self.folder, 128)?;
        }
        if self.databases.len() > MAX_SELECTED_DATABASES {
            return Err(format!(
                "Choose at most {MAX_SELECTED_DATABASES} databases."
            ));
        }
        for database in &self.databases {
            validate_identity("Database", database, 256)?;
        }
        if let Some(pem) = &self.ca_certificate_pem {
            if matches!(self.tls_mode, TlsMode::Disable | TlsMode::Require) {
                return Err("A CA certificate requires verified TLS.".into());
            }
            if self.engine == Engine::PostgreSql {
                super::postgres_tls::ca_certificates(pem)?;
            } else if pem.len() > 65536
                || native_tls::Certificate::from_pem(pem.as_bytes()).is_err()
            {
                return Err("Enter a valid PEM CA certificate (up to 64 KiB).".into());
            }
        }
        if self.client_certificate_auth
            && (self.engine != Engine::ClickHouse
                || self.client_certificate_path.is_empty()
                || self.client_key_path.is_empty())
        {
            return Err("Certificate login requires a ClickHouse client identity.".into());
        }
        if !self.client_certificate_path.is_empty() || !self.client_key_path.is_empty() {
            if self.client_certificate_path.is_empty() || self.client_key_path.is_empty() {
                return Err("Choose both the client certificate and its private key.".into());
            }
            for (name, path) in [
                ("Client certificate path", &self.client_certificate_path),
                ("Client key path", &self.client_key_path),
            ] {
                validate_identity(name, path, 4096)?;
                if !std::path::Path::new(path).is_absolute() {
                    return Err("Choose the client certificate and key by their full paths.".into());
                }
            }
            if !self.tls_mode.encrypts() {
                return Err("A client certificate requires TLS.".into());
            }
        }
        Ok(())
    }

    pub fn same_target(&self, other: &Self) -> bool {
        self.engine == other.engine
            && self.host == other.host
            && self.port == other.port
            && self.database == other.database
            && self.username == other.username
            && self.tls_mode == other.tls_mode
            && self.client_certificate_path == other.client_certificate_path
            && self.client_key_path == other.client_key_path
            && self.client_certificate_auth == other.client_certificate_auth
            && self.ca_certificate_pem == other.ca_certificate_pem
            && self.ssh == other.ssh
    }
}

pub fn validate_id(id: &str) -> Result<(), String> {
    uuid::Uuid::parse_str(id)
        .map(|_| ())
        .map_err(|_| "Invalid connection identifier.".into())
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct ConnectionProfile {
    pub target_key: String,
    #[serde(flatten)]
    pub draft: ConnectionDraft,
    pub has_password: bool,
    pub has_ssh_passphrase: bool,
}

// Deliberately no Debug/Serialize: secrets only enter Rust through this type.
#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "lowercase", deny_unknown_fields)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum PasswordChange {
    Keep,
    Replace { value: String },
    Forget,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct SaveConnectionResult {
    pub profile: ConnectionProfile,
    pub warning: Option<String>,
}

#[derive(Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct DeleteConnectionResult {
    pub warning: Option<String>,
}

#[cfg(test)]
pub(crate) fn example() -> ConnectionDraft {
    ConnectionDraft {
        id: None,
        name: "Local PostgreSQL".into(),
        engine: Engine::PostgreSql,
        host: "localhost".into(),
        port: 5432,
        database: "postgres".into(),
        username: "postgres".into(),
        tls_mode: TlsMode::VerifyFull,
        ca_certificate_pem: None,
        client_certificate_path: String::new(),
        client_key_path: String::new(),
        client_certificate_auth: false,
        connect_timeout_seconds: 5,
        query_timeout_seconds: 30,
        ssh: None,
        history_enabled: true,
        read_only: false,
        // Empty: every database the account can open, which is what a profile
        // that has never been told otherwise shows.
        databases: Vec::new(),
        // Empty: the tree's top level, where an unfiled connection sits.
        folder: String::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn postgresql_accepts_a_ca_bundle_larger_than_64_kib() {
        let mut draft = example();
        draft.ca_certificate_pem =
            Some(include_str!("../../tests/fixtures/tls/localhost-cert.pem").repeat(64));
        assert!(draft.ca_certificate_pem.as_ref().unwrap().len() > 65536);
        assert!(draft.validate().is_ok());
        draft.tls_mode = TlsMode::Disable;
        assert_eq!(
            draft.validate().unwrap_err(),
            "A CA certificate requires verified TLS."
        );
    }

    #[test]
    fn postgresql_rejects_an_invalid_or_oversized_ca_bundle() {
        let mut draft = example();
        for pem in [
            String::new(),
            "not a certificate".into(),
            " ".repeat(256 * 1024 + 1),
        ] {
            draft.ca_certificate_pem = Some(pem);
            assert!(draft.validate().is_err());
        }
    }

    #[test]
    fn read_only_profile_round_trips_and_old_profile_remains_writable() {
        let mut saved = example();
        saved.read_only = true;
        let json = serde_json::to_value(&saved).unwrap();
        assert_eq!(json["readOnly"], true);
        assert!(
            serde_json::from_value::<ConnectionDraft>(json.clone())
                .unwrap()
                .read_only
        );
        let mut old = json;
        old.as_object_mut().unwrap().remove("readOnly");
        assert!(
            !serde_json::from_value::<ConnectionDraft>(old)
                .unwrap()
                .read_only
        );
    }

    #[test]
    fn a_chosen_database_is_an_identifier_and_the_choice_is_bounded() {
        let mut draft = example();
        // No choice is the choice every profile had before the picker existed.
        assert!(draft.validate().is_ok());
        draft.databases = vec!["analytics".into(), "kcell-zoo".into()];
        assert!(draft.validate().is_ok());
        // The selection is about what the tree shows, never about which
        // credential a profile uses, so it must not move the target a stored
        // password belongs to.
        let mut chosen = example();
        chosen.databases = vec!["analytics".into()];
        assert!(example().same_target(&chosen));

        for databases in [
            vec!["".to_string()],
            vec!["ok".to_string(), "  ".to_string()],
            vec!["na\nme".to_string()],
            vec!["x".repeat(257)],
            vec!["d".to_string(); MAX_SELECTED_DATABASES + 1],
        ] {
            let mut draft = example();
            draft.databases = databases.clone();
            assert!(
                draft.validate().is_err(),
                "accepted {:?}",
                databases.first()
            );
        }
    }

    #[test]
    fn a_folder_names_the_tree_and_never_the_target() {
        // Unfiled is what every profile written before folders existed has.
        let mut draft = example();
        assert!(draft.folder.is_empty());
        assert!(draft.validate().is_ok());
        draft.folder = "mock-server".into();
        assert!(draft.validate().is_ok());

        // Filing a connection must not move the target its saved password and
        // its cached tree belong to, or every folder change would demand the
        // password again and throw the tree away.
        assert!(example().same_target(&draft));
        assert_eq!(example().target_key(), draft.target_key());

        for folder in ["   ", "mock\nserver", &"f".repeat(129)] {
            let mut draft = example();
            draft.folder = folder.into();
            assert!(draft.validate().is_err(), "accepted {folder:?}");
        }

        // What a profile stored before folders existed looks like on disk.
        let mut json = serde_json::to_value(example()).unwrap();
        json.as_object_mut().unwrap().remove("folder");
        let decoded: ConnectionDraft = serde_json::from_value(json).unwrap();
        assert!(
            decoded.folder.is_empty(),
            "an older profile stays at the top level rather than failing to load"
        );
    }

    #[test]
    fn reject_addresses_that_could_change_the_transport_target() {
        for host in [
            "",
            "https://example.com",
            "user@host",
            "localhost/path",
            "host?password=x",
            "localhost:5432",
            "host\n",
            " host",
            "/tmp",
        ] {
            let mut draft = example();
            draft.host = host.into();
            assert!(draft.validate().is_err(), "accepted {host:?}");
        }
        for host in ["localhost", "db.example.com", "127.0.0.1", "::1"] {
            let mut draft = example();
            draft.host = host.into();
            assert!(draft.validate().is_ok(), "rejected {host}");
        }
    }

    #[test]
    fn reject_unbounded_timeouts_and_empty_identity() {
        let mut draft = example();
        draft.port = 0;
        assert!(draft.validate().is_err());
        draft = example();
        draft.name = " ".into();
        assert!(draft.validate().is_err());
        draft = example();
        draft.username.clear();
        assert!(draft.validate().is_err());
        draft = example();
        draft.database.clear();
        assert!(draft.validate().is_err());
        for timeout in [0, 121, u64::MAX] {
            draft = example();
            draft.connect_timeout_seconds = timeout;
            assert!(draft.validate().is_err());
        }
        draft = example();
        draft.query_timeout_seconds = 0;
        assert!(draft.validate().is_err());
        draft.query_timeout_seconds = 3601;
        assert!(draft.validate().is_err());
    }

    #[test]
    fn a_profile_stored_before_history_existed_decodes_as_recording() {
        let mut json = serde_json::to_value(example()).unwrap();
        assert_eq!(json["historyEnabled"], serde_json::Value::Bool(true));
        // What every profile written before M2.3 looks like on disk.
        json.as_object_mut().unwrap().remove("historyEnabled");
        let decoded: ConnectionDraft = serde_json::from_value(json).unwrap();
        assert!(
            decoded.history_enabled,
            "an older profile keeps recording, rather than silently going quiet"
        );
    }

    #[test]
    fn reject_ca_when_tls_is_disabled_and_reject_secret_in_profile() {
        let mut draft = example();
        draft.tls_mode = TlsMode::Disable;
        draft.ca_certificate_pem = Some("certificate".into());
        assert!(draft.validate().is_err());
        let mut json = serde_json::to_value(example()).unwrap();
        json["password"] = "must-not-persist".into();
        assert!(serde_json::from_value::<ConnectionDraft>(json).is_err());
    }
}

#[cfg(test)]
mod tls_mode_tests {
    use super::*;
    #[test]
    fn every_tls_mode_round_trips_and_has_a_distinct_target() {
        let original = example().target_key();
        let mut keys = std::collections::HashSet::new();
        for wire in ["verify-full", "verify-ca", "require", "disable"] {
            let mut draft = example();
            draft.tls_mode = serde_json::from_value(serde_json::json!(wire)).unwrap();
            assert_eq!(serde_json::to_value(&draft.tls_mode).unwrap(), wire);
            assert!(keys.insert(draft.target_key()));
        }
        assert_eq!(example().target_key(), original);
        assert!(original.contains("11:verify-full"));
    }
    #[test]
    fn only_verified_modes_accept_a_custom_ca() {
        for (wire, accepted) in [
            ("require", false),
            ("disable", false),
            ("verify-ca", true),
            ("verify-full", true),
        ] {
            let mut draft = example();
            draft.tls_mode = serde_json::from_value(serde_json::json!(wire)).unwrap();
            draft.ca_certificate_pem =
                Some(include_str!("../../tests/fixtures/tls/localhost-cert.pem").into());
            if accepted {
                draft.validate().unwrap();
            } else {
                assert_eq!(
                    draft.validate().unwrap_err(),
                    "A CA certificate requires verified TLS."
                );
            }
        }
    }
}

#[cfg(test)]
mod client_identity_model_tests {
    use super::*;
    #[test]
    fn identity_fields_are_compatible_with_old_profiles_and_part_of_the_target() {
        let old = example();
        let mut json = serde_json::to_value(&old).unwrap();
        for key in [
            "clientCertificatePath",
            "clientKeyPath",
            "clientCertificateAuth",
        ] {
            json.as_object_mut().unwrap().remove(key);
        }
        let loaded: ConnectionDraft = serde_json::from_value(json).unwrap();
        assert_eq!(loaded.target_key(), old.target_key());
        assert!(loaded.client_certificate_path.is_empty());
        let mut identity = old.clone();
        identity.client_certificate_path = "/tmp/client.crt".into();
        identity.client_key_path = "/tmp/client.key".into();
        assert_ne!(identity.target_key(), old.target_key());
        assert!(!identity.same_target(&old));
        identity.client_key_path.clear();
        assert!(identity.validate().is_err());
    }
    #[test]
    fn certificate_login_requires_clickhouse_and_both_identity_paths() {
        let mut draft = example();
        draft.client_certificate_auth = true;
        assert!(draft.validate().is_err());
        draft.client_certificate_path = "/tmp/client.crt".into();
        draft.client_key_path = "/tmp/client.key".into();
        assert!(draft.validate().is_err());
        draft.engine = Engine::ClickHouse;
        draft.validate().unwrap();
        let mut password = draft.clone();
        password.client_certificate_auth = false;
        assert!(!draft.same_target(&password));
        assert_ne!(draft.target_key(), password.target_key());
        draft.tls_mode = TlsMode::Disable;
        assert!(draft.validate().is_err());
    }
}
