use crate::aws::model::{self, AwsAuthMode, AwsCaBundle, AwsService, AwsSettings, SsmSettings};
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum Engine {
    PostgreSql,
    ClickHouse,
    Redshift,
}

impl Engine {
    pub fn display_name(&self) -> &'static str {
        match self {
            Self::PostgreSql => "PostgreSQL",
            Self::Redshift => "Redshift",
            Self::ClickHouse => "ClickHouse",
        }
    }

    pub fn is_postgres_wire(&self) -> bool {
        matches!(self, Self::PostgreSql | Self::Redshift)
    }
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
    /// Database hostname for PostgreSQL-wire TLS and AWS IAM.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub endpoint_hostname: Option<String>,
    /// RDS or Aurora database port when a port forward remaps the port.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub iam_endpoint_port: Option<u16>,
    pub database: String,
    pub username: String,
    pub tls_mode: TlsMode,
    pub ca_certificate_pem: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub aws_ca_bundle: Option<AwsCaBundle>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub aws: Option<AwsSettings>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub ssm: Option<SsmSettings>,
    /// A `kubectl port-forward` route. Absent in profiles stored before it
    /// existed, which keep exactly the fingerprint they had.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub kube: Option<crate::kube::model::KubeSettings>,
    /// Use HTTPS to submit independent statements to Redshift.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub redshift_data_api: Option<bool>,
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
    /// Omit workspace drafts and query history for this connection.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub private_session: Option<bool>,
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
    pub(crate) fn endpoint_hostname(&self) -> &str {
        self.endpoint_hostname.as_deref().unwrap_or(&self.host)
    }

    pub(crate) fn connect_timeout_message(&self, fallback: &str) -> String {
        if self.engine != Engine::Redshift {
            return fallback.into();
        }
        let seconds = self.connect_timeout_seconds;
        let unit = if seconds == 1 { "second" } else { "seconds" };
        format!(
            "Redshift connection timed out after {seconds} {unit}. \
             The cluster or workgroup may be waking up. If the cluster is paused, resume it in AWS. \
             Check the endpoint, network and TLS settings if the database is already available."
        )
    }

    pub fn target_key(&self) -> String {
        let draft = self;
        let engine = match draft.engine {
            Engine::PostgreSql => "postgresql",
            Engine::ClickHouse => "clickhouse",
            Engine::Redshift => "redshift",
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
        if self.aws.is_some()
            || self.ssm.is_some()
            || self.aws_ca_bundle.unwrap_or_default() != AwsCaBundle::None
        {
            let settings = serde_json::to_string(&(
                &self.aws,
                &self.ssm,
                self.aws_ca_bundle.unwrap_or_default(),
            ))
            .expect("AWS settings contain only serializable values");
            key.push_str(&format!("|aws|{}", part(&settings)));
        }
        // `localhost:5432` forwarded from two clusters is two servers, so the
        // context, namespace and target are part of the identity.
        if let Some(kube) = &self.kube {
            let route = serde_json::to_string(&kube.route_identity())
                .expect("Kubernetes settings contain only serializable values");
            key.push_str(&format!("|kube|{}", part(&route)));
        }
        if let Some(hostname) = &self.endpoint_hostname {
            key.push_str(&format!("|endpoint|{}", part(hostname)));
        }
        if let Some(port) = self.iam_endpoint_port {
            key.push_str(&format!("|iam-port|{port}"));
        }
        if self.uses_redshift_data_api() {
            key.push_str("|redshift-data-api");
        }
        key
    }

    pub fn validate(&self) -> Result<(), String> {
        self.validate_config()?;
        self.validate_ca()
    }

    /// Validate persisted fields without parsing X.509 objects. A connector
    /// parses the trust material when it builds the TLS context.
    pub(crate) fn validate_config(&self) -> Result<(), String> {
        for (name, value, limit) in [("Name", &self.name, 128), ("Database", &self.database, 256)] {
            validate_identity(name, value, limit)?;
        }
        if !self.username.is_empty()
            || !(self.uses_dynamic_iam_username() || self.uses_secrets_manager())
        {
            validate_identity("Username", &self.username, 256)?;
        }
        if !self.uses_redshift_data_api() || !self.host.is_empty() {
            validate_host(&self.host)?;
        }
        if let Some(hostname) = &self.endpoint_hostname {
            if !self.engine.is_postgres_wire() {
                return Err("An endpoint hostname requires PostgreSQL or Redshift.".into());
            }
            validate_host(hostname)
                .map_err(|_| "Enter an endpoint hostname without a scheme, port or path.")?;
        }
        if self.iam_endpoint_port == Some(0) {
            return Err("IAM endpoint port must be between 1 and 65535.".into());
        }
        self.validate_aws()?;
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
        if let Some(kube) = &self.kube {
            if self.ssh.is_some() || self.ssm.is_some() {
                return Err(
                    "Choose one connection route: SSH, AWS SSM or Kubernetes port forwarding."
                        .into(),
                );
            }
            kube.validate()?;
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
            if self.engine.is_postgres_wire()
                && pem.len() > super::postgres_tls::MAX_CA_BUNDLE_BYTES
            {
                return Err(super::postgres_tls::INVALID_CA_BUNDLE.into());
            }
            if self.engine == Engine::ClickHouse && pem.len() > 65536 {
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

    pub(super) fn validate_ca(&self) -> Result<(), String> {
        if let Some(pem) = &self.ca_certificate_pem {
            if self.engine.is_postgres_wire() {
                super::postgres_tls::ca_certificates(pem)?;
            } else if native_tls::Certificate::from_pem(pem.as_bytes()).is_err() {
                return Err("Enter a valid PEM CA certificate (up to 64 KiB).".into());
            }
        }
        Ok(())
    }

    pub fn uses_iam_auth(&self) -> bool {
        self.aws
            .as_ref()
            .is_some_and(|aws| aws.auth == AwsAuthMode::Iam)
    }

    pub fn uses_dynamic_iam_username(&self) -> bool {
        self.engine == Engine::Redshift && self.uses_iam_auth()
    }

    pub fn uses_redshift_data_api(&self) -> bool {
        self.redshift_data_api == Some(true)
    }

    pub fn uses_secrets_manager(&self) -> bool {
        self.aws
            .as_ref()
            .is_some_and(|aws| aws.auth == AwsAuthMode::SecretsManager)
    }

    pub fn uses_aws_database_credentials(&self) -> bool {
        self.uses_iam_auth() || self.uses_secrets_manager()
    }

    fn validate_aws(&self) -> Result<(), String> {
        if self.uses_redshift_data_api() {
            if self.ssh.is_some() || self.ssm.is_some() || self.kube.is_some() {
                return Err("Choose one connection route for Redshift.".into());
            }
            crate::aws::data_api::Target::from_draft(self)?;
        }
        if let Some(ssm) = &self.ssm {
            if self.ssh.is_some() {
                return Err("Choose either an SSH tunnel or AWS SSM port forwarding.".into());
            }
            if !self.engine.is_postgres_wire() {
                return Err("AWS SSM port forwarding requires PostgreSQL or Redshift.".into());
            }
            self.validate_ssm_tls()?;
            ssm.validate()?;
        }
        if self.aws_ca_bundle.unwrap_or_default() != AwsCaBundle::None
            && (!self.engine.is_postgres_wire()
                || !matches!(self.tls_mode, TlsMode::VerifyFull | TlsMode::VerifyCa)
                || self.ca_certificate_pem.is_some())
        {
            return Err(
                "An AWS CA bundle requires verified TLS and cannot be combined with a custom CA."
                    .into(),
            );
        }
        if let Some(aws) = &self.aws {
            let required_engine = match aws.service {
                AwsService::RdsPostgres | AwsService::AuroraPostgres => Engine::PostgreSql,
                _ => Engine::Redshift,
            };
            if self.engine != required_engine {
                return Err("Choose an AWS service that matches the database engine.".into());
            }
            if !aws.region.is_empty() && !model::valid_region(&aws.region) {
                return Err("Enter a valid AWS region.".into());
            }
            for (name, value, max) in [
                ("AWS profile", aws.profile.as_str(), 256),
                (
                    "Redshift cluster identifier",
                    aws.cluster_identifier.as_str(),
                    128,
                ),
                ("Redshift workgroup name", aws.workgroup_name.as_str(), 128),
                ("Redshift database groups", aws.db_groups.as_str(), 4096),
            ] {
                if !value.is_empty() {
                    validate_identity(name, value, max)?;
                }
            }
            if let Some(id) = aws.secret_id.as_deref() {
                validate_identity("AWS secret ARN or name", id, 2048)?;
                crate::aws::validate_secret_reference(id)?;
            }
            if self.uses_iam_auth() && !self.uses_redshift_data_api() {
                let has_explicit_ca = self.ca_certificate_pem.is_some()
                    || self.aws_ca_bundle.unwrap_or_default() != AwsCaBundle::None;
                if self.tls_mode != TlsMode::VerifyFull
                    && !(self.tls_mode == TlsMode::VerifyCa && has_explicit_ca)
                {
                    return Err(
                        "AWS IAM authentication requires verified TLS (Verify Full, or Verify CA with an explicit CA bundle)."
                            .into(),
                    );
                }
                let endpoint = self.endpoint_hostname().to_ascii_lowercase();
                let inferred = model::endpoint(&endpoint);
                if aws.region.is_empty() && inferred.is_none() {
                    return Err("Enter the AWS region for IAM authentication.".into());
                }
                if aws.service == AwsService::RedshiftProvisioned
                    && aws.cluster_identifier.is_empty()
                    && !inferred.is_some_and(|(service, _, _)| service == aws.service)
                {
                    return Err("Enter the Redshift cluster identifier.".into());
                }
            }
        }
        Ok(())
    }

    pub(crate) fn validate_ssm_tls(&self) -> Result<(), String> {
        if self.ssm.is_some() && self.tls_mode != TlsMode::VerifyFull {
            return Err(
                "AWS SSM port forwarding requires TLS with certificate and hostname verification."
                    .into(),
            );
        }
        Ok(())
    }

    pub fn same_target(&self, other: &Self) -> bool {
        self.engine == other.engine
            && self.host == other.host
            && self.port == other.port
            && self.endpoint_hostname == other.endpoint_hostname
            && self.iam_endpoint_port == other.iam_endpoint_port
            && self.database == other.database
            && self.username == other.username
            && self.tls_mode == other.tls_mode
            && self.client_certificate_path == other.client_certificate_path
            && self.client_key_path == other.client_key_path
            && self.client_certificate_auth == other.client_certificate_auth
            && self.ca_certificate_pem == other.ca_certificate_pem
            && self.ssh == other.ssh
            && self.ssm == other.ssm
            && self.kube == other.kube
            && self.uses_redshift_data_api() == other.uses_redshift_data_api()
            && self.aws == other.aws
            && self.aws_ca_bundle.unwrap_or_default() == other.aws_ca_bundle.unwrap_or_default()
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
        endpoint_hostname: None,
        iam_endpoint_port: None,
        database: "postgres".into(),
        username: "postgres".into(),
        tls_mode: TlsMode::VerifyFull,
        ca_certificate_pem: None,
        aws_ca_bundle: None,
        aws: None,
        ssm: None,
        kube: None,
        redshift_data_api: None,
        client_certificate_path: String::new(),
        client_key_path: String::new(),
        client_certificate_auth: false,
        connect_timeout_seconds: 5,
        query_timeout_seconds: 30,
        ssh: None,
        history_enabled: true,
        private_session: None,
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
    fn ssm_requires_tls_certificate_and_hostname_verification() {
        let mut draft = example();
        draft.ssm = Some(SsmSettings {
            target: "i-0123456789abcdef".into(),
            ..Default::default()
        });
        for engine in [Engine::PostgreSql, Engine::Redshift] {
            draft.engine = engine;
            for mode in [TlsMode::Disable, TlsMode::Require, TlsMode::VerifyCa] {
                draft.tls_mode = mode;
                assert!(draft
                    .validate()
                    .unwrap_err()
                    .contains("hostname verification"));
            }
            draft.tls_mode = TlsMode::VerifyFull;
            assert!(draft.validate().is_ok());
        }
    }

    #[test]
    fn aws_fields_preserve_legacy_fingerprints_and_iam_requires_verified_tls() {
        let draft = example();
        let legacy = serde_json::to_value(&draft).unwrap();
        assert!(legacy.get("aws").is_none());
        assert!(legacy.get("ssm").is_none());
        assert!(legacy.get("awsCaBundle").is_none());
        let mut round_trip: ConnectionDraft = serde_json::from_value(legacy).unwrap();
        assert_eq!(round_trip.target_key(), draft.target_key());
        round_trip.engine = Engine::Redshift;
        round_trip.username.clear();
        round_trip.host = "warehouse.example.us-east-1.redshift.amazonaws.com".into();
        round_trip.aws = Some(AwsSettings {
            service: AwsService::RedshiftProvisioned,
            auth: AwsAuthMode::Iam,
            ..Default::default()
        });
        assert!(round_trip.validate().is_ok());
        round_trip.tls_mode = TlsMode::Disable;
        assert!(round_trip.validate().unwrap_err().contains("verified TLS"));
        round_trip.tls_mode = TlsMode::VerifyCa;
        assert!(round_trip.validate().unwrap_err().contains("verified TLS"));
        round_trip.aws_ca_bundle = Some(AwsCaBundle::AwsRedshift);
        assert!(round_trip.validate().is_ok());
    }

    #[test]
    fn kubernetes_route_is_part_of_the_target_and_excludes_other_routes() {
        let direct = example();
        let legacy = serde_json::to_value(&direct).unwrap();
        assert!(legacy.get("kube").is_none());
        let mut dev = example();
        dev.kube = Some(crate::kube::model::KubeSettings {
            context: "dev".into(),
            namespace: "data".into(),
            target: "svc/postgres".into(),
            ..Default::default()
        });
        dev.validate().unwrap();
        let mut prod = dev.clone();
        prod.kube.as_mut().unwrap().context = "prod".into();
        let keys = [direct.target_key(), dev.target_key(), prod.target_key()];
        assert_ne!(keys[0], keys[1]);
        assert_ne!(keys[1], keys[2]);
        assert!(!dev.same_target(&prod));
        assert!(!dev.same_target(&direct));
        // The executable that opens the route does not change the server.
        let mut moved = dev.clone();
        moved.kube.as_mut().unwrap().kubectl_path = "/opt/homebrew/bin/kubectl".into();
        assert_eq!(moved.target_key(), dev.target_key());
        let round_trip: ConnectionDraft =
            serde_json::from_value(serde_json::to_value(&dev).unwrap()).unwrap();
        assert_eq!(round_trip.kube, dev.kube);
        let mut both = dev.clone();
        both.ssh = Some(crate::ssh::model::example());
        assert!(both
            .validate()
            .unwrap_err()
            .contains("one connection route"));
        let mut both = dev;
        both.ssm = Some(SsmSettings {
            target: "i-0123456789abcdef".into(),
            ..Default::default()
        });
        assert!(both
            .validate()
            .unwrap_err()
            .contains("one connection route"));
    }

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
