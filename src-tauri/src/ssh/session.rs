use super::model::{SshAuth, SshSettings};
use russh::keys::ssh_key;
use std::{
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};

/// Refuse anything the user has not already recorded for this bastion. DESIGN
/// section 11 forbids silently disabling verification, and that rule covers the
/// host we tunnel through as much as the database's certificate.
pub fn approve_host_key(
    host: &str,
    port: u16,
    key: &ssh_key::PublicKey,
    known_hosts: &Path,
) -> Result<(), String> {
    let fingerprint = key.fingerprint(ssh_key::HashAlg::Sha256);
    // russh's lookup ignores markers. Treat a key explicitly revoked anywhere
    // in this trust file as untrusted, including wildcard and hashed records.
    // A trusted duplicate must never override a revocation.
    let entries = ssh_key::known_hosts::KnownHosts::read_file(known_hosts).map_err(|_| {
        format!(
            "The SSH host key for {host} could not be checked against known_hosts ({fingerprint})."
        )
    })?;
    if entries.iter().any(|entry| {
        entry.marker() == Some(&ssh_key::known_hosts::Marker::Revoked)
            && entry.public_key().key_data() == key.key_data()
    }) {
        return Err(format!("The SSH host key for {host} is revoked ({fingerprint}). Verify the server's replacement key before connecting."));
    }

    match russh::keys::known_hosts::check_known_hosts_path(host, port, key, known_hosts) {
        Ok(true) => Ok(()),
        // A host with no entry and a host whose file does not exist are the
        // same answer: nothing authorizes this key, so nothing may trust it.
        Ok(false) => Err(format!(
            "The SSH host key for {host} is not in known_hosts ({fingerprint}). Connect once with ssh, or add the key, then try again."
        )),
        Err(russh::keys::Error::KeyChanged { .. }) => Err(format!(
            "The SSH host key for {host} has changed ({fingerprint}). Someone may be intercepting the connection; verify the key before removing the old entry."
        )),
        Err(_) => Err(format!(
            "The SSH host key for {host} could not be checked against known_hosts ({fingerprint})."
        )),
    }
}

/// `~/.ssh/known_hosts`, the file OpenSSH itself writes.
pub fn default_known_hosts() -> Result<PathBuf, String> {
    std::env::var_os("HOME")
        .filter(|home| !home.is_empty())
        .map(|home| PathBuf::from(home).join(".ssh").join("known_hosts"))
        .ok_or_else(|| {
            "Your home directory could not be found, so known_hosts cannot be read.".into()
        })
}

/// Keepalives are what tell a tunnel apart from a hung one. A bastion that
/// stops answering three of them closes the session, so a database connection
/// fails instead of waiting forever on a route that no longer exists.
const KEEPALIVE: Duration = Duration::from_secs(30);
const KEEPALIVE_MISSES: usize = 3;

struct Handler {
    host: String,
    port: u16,
    known_hosts: PathBuf,
    // russh only learns that a key was refused, not why. The reason is carried
    // out here so the user is told which check failed.
    rejection: Arc<Mutex<Option<String>>>,
}

impl russh::client::Handler for Handler {
    type Error = russh::Error;
    async fn check_server_key(
        &mut self,
        key: &russh::keys::PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        let refuse = |reason: String| {
            *self.rejection.lock().unwrap() = Some(reason);
            Ok(false)
        };
        let russh::keys::PublicKeyOrCertificate::PublicKey { key, .. } = key else {
            return refuse(format!(
                "The SSH host {} authenticated with a certificate, which SonicDB does not verify.",
                self.host
            ));
        };
        match approve_host_key(&self.host, self.port, key, &self.known_hosts) {
            Ok(()) => Ok(true),
            Err(reason) => refuse(reason),
        }
    }
}

/// Why a login was refused, in terms the user can act on. A server that
/// refuses the method outright — `password` turned off, a key not in
/// `authorized_keys` — says so by naming what it would have taken instead,
/// which reads very differently from a wrong secret.
fn offered_methods(result: &russh::client::AuthResult) -> Vec<&'static str> {
    match result {
        russh::client::AuthResult::Failure {
            remaining_methods, ..
        } => remaining_methods.iter().map(<&'static str>::from).collect(),
        russh::client::AuthResult::Success => Vec::new(),
    }
}

fn refusal(settings: &SshSettings, offered: &[&str]) -> String {
    let tried = if settings.uses_password() {
        "password"
    } else {
        "publickey"
    };
    if offered.contains(&tried) || offered.is_empty() {
        return if settings.uses_password() {
            format!(
                "The SSH host {} refused the password for user {}.",
                settings.host, settings.username
            )
        } else if settings.auth == SshAuth::Agent {
            format!(
                "The SSH host {} refused every key the SSH agent offered for user {}.",
                settings.host, settings.username
            )
        } else {
            format!(
                "The SSH host {} refused this key for user {}.",
                settings.host, settings.username
            )
        };
    }
    format!(
        "The SSH host {} does not accept {tried} logins for user {}. It offers: {}.",
        settings.host,
        settings.username,
        offered.join(", ")
    )
}

/// One authenticated bastion session. Channels are opened through `&self`, so
/// a query and the cancellation that chases it can hold one each at once.
pub struct SshSession {
    handle: russh::client::Handle<Handler>,
    settings: SshSettings,
}

impl SshSession {
    /// `secret` is whatever the chosen method needs: the key's passphrase for
    /// `PrivateKey`, the account's password for `Password`.
    pub async fn connect(
        settings: &SshSettings,
        secret: Option<&str>,
        known_hosts: &Path,
        budget: Duration,
    ) -> Result<Self, String> {
        settings.validate()?;
        let key = match settings.auth {
            SshAuth::Password | SshAuth::Agent => None,
            SshAuth::PrivateKey => {
                let path = settings.private_key_path.clone();
                let passphrase = secret.map(str::to_string);
                // Decrypting a key runs a deliberately slow KDF; it must not run
                // on an async worker that other connections are waiting on.
                Some(
                    tokio::task::spawn_blocking(move || {
                        super::model::read_private_key(&path, passphrase.as_deref())
                    })
                    .await
                    .map_err(|_| "The SSH private key could not be read.".to_string())??,
                )
            }
        };
        // A password login has nothing to fall back on, so the absence of the
        // credential is reported here rather than as a refusal by the server.
        let password = match settings.auth {
            SshAuth::Password => {
                Some(secret.filter(|value| !value.is_empty()).ok_or_else(|| {
                    format!(
                        "No password is saved for {}@{}. Enter it and try again.",
                        settings.username, settings.host
                    )
                })?)
            }
            SshAuth::PrivateKey | SshAuth::Agent => None,
        };
        let rejection = Arc::new(Mutex::new(None));
        let handler = Handler {
            host: settings.host.clone(),
            port: settings.port,
            known_hosts: known_hosts.to_path_buf(),
            rejection: rejection.clone(),
        };
        let config = Arc::new(russh::client::Config {
            keepalive_interval: Some(KEEPALIVE),
            keepalive_max: KEEPALIVE_MISSES,
            ..Default::default()
        });
        let refused = || {
            rejection
                .lock()
                .unwrap()
                .take()
                .unwrap_or_else(|| format!("Could not reach the SSH host {}.", settings.host))
        };
        // The profile's connect timeout is one budget for the whole opening,
        // not one per hop: a tunnel must not silently double the wait the user
        // configured for reaching their database.
        let opening = async {
            // Resolve the agent inside the same timeout budget, before touching
            // the bastion, so a missing socket fails quickly and predictably.
            let mut agent = if settings.auth == SshAuth::Agent {
                let connected = if settings.agent_socket_path.is_empty() {
                    russh::keys::agent::client::AgentClient::connect_env().await
                } else {
                    russh::keys::agent::client::AgentClient::connect_uds(
                        &settings.agent_socket_path,
                    )
                    .await
                };
                Some(connected.map_err(|_| {
                    "No SSH agent could be reached. Start one, or enter its socket path."
                        .to_string()
                })?)
            } else {
                None
            };
            let mut handle =
                russh::client::connect(config, (settings.host.as_str(), settings.port), handler)
                    .await
                    .map_err(|_| refused())?;
            let attempt = |error: &str| {
                let _ = error;
                format!(
                    "The SSH host {} rejected the authentication attempt.",
                    settings.host
                )
            };
            let authenticated = match (key, password) {
                (Some(key), _) => {
                    let hash = handle
                        .best_supported_rsa_hash()
                        .await
                        .map_err(|_| refused())?
                        .flatten();
                    handle
                        .authenticate_publickey(
                            &settings.username,
                            russh::keys::PrivateKeyWithHashAlg::new(Arc::new(key), hash),
                        )
                        .await
                        .map_err(|_| attempt("publickey"))?
                }
                (None, Some(password)) => handle
                    .authenticate_password(&settings.username, password)
                    .await
                    .map_err(|_| attempt("password"))?,
                // validate() has already settled which of the two this is.
                (None, None) if settings.auth == SshAuth::Agent => {
                    let agent = agent.as_mut().expect("agent login connected an agent");
                    let identities = agent
                        .request_identities()
                        .await
                        .map_err(|_| "The SSH agent did not list its keys.")?;
                    if identities.is_empty() {
                        return Err(
                            "The SSH agent has no keys. Add one with ssh-add and try again.".into(),
                        );
                    }
                    let hash = handle
                        .best_supported_rsa_hash()
                        .await
                        .map_err(|_| refused())?
                        .flatten();
                    let mut last = None;
                    for identity in identities {
                        let result = handle
                            .authenticate_publickey_with(
                                &settings.username,
                                identity.public_key().into_owned(),
                                hash,
                                agent,
                            )
                            .await
                            .map_err(|_| attempt("publickey"))?;
                        let success = result.success();
                        last = Some(result);
                        if success {
                            break;
                        }
                    }
                    last.expect("the agent identity list was nonempty")
                }
                (None, None) => return Err(refused()),
            };
            if !authenticated.success() {
                return Err(refusal(settings, &offered_methods(&authenticated)));
            }
            Ok(handle)
        };
        let handle = tokio::time::timeout(budget, opening)
            .await
            .map_err(|_| format!("The SSH connection to {} timed out.", settings.host))??;
        Ok(Self {
            handle,
            settings: settings.clone(),
        })
    }

    /// Open an independent forwarded connection to `host:port` as seen from the
    /// bastion. PostgreSQL consumes one of these as its stream directly, so no
    /// local port exists for another process on this machine to reach.
    pub async fn open(
        &self,
        host: &str,
        port: u16,
    ) -> Result<russh::ChannelStream<russh::client::Msg>, String> {
        let channel = self
            .handle
            .channel_open_direct_tcpip(host, port as u32, "127.0.0.1", 0)
            .await
            .map_err(|_| {
                format!(
                    "The SSH host {} could not open a connection to {host}:{port}.",
                    self.settings.host
                )
            })?;
        Ok(channel.into_stream())
    }

    pub fn is_closed(&self) -> bool {
        self.handle.is_closed()
    }

    pub fn settings(&self) -> &SshSettings {
        &self.settings
    }
}

#[cfg(test)]
mod refusal_tests {
    use super::*;

    fn password() -> SshSettings {
        SshSettings {
            auth: SshAuth::Password,
            private_key_path: String::new(),
            agent_socket_path: String::new(),
            ..super::super::model::example()
        }
    }

    // A server with the method turned off and a server that did not like the
    // secret both answer "no", and the difference is the whole of what the
    // user has to do next. It is read off what the server says it would take.
    #[test]
    fn a_method_the_host_does_not_offer_is_told_apart_from_a_wrong_secret() {
        let error = refusal(&password(), &["publickey", "keyboard-interactive"]);
        assert!(error.contains("does not accept password logins"), "{error}");
        assert!(error.contains("publickey, keyboard-interactive"), "{error}");

        // The same answer for a key the host will not take.
        let error = refusal(&super::super::model::example(), &["password"]);
        assert!(
            error.contains("does not accept publickey logins"),
            "{error}"
        );
    }

    #[test]
    fn a_method_the_host_still_offers_is_reported_as_the_secret_being_wrong() {
        // This is what a real sshd does: `PasswordAuthentication yes` offers
        // `password` for every account, so a locked account refuses the secret
        // rather than the method.
        let error = refusal(&password(), &["publickey", "password"]);
        assert!(
            error.contains("refused the password for user tunnel"),
            "{error}"
        );

        let error = refusal(&super::super::model::example(), &["publickey"]);
        assert!(
            error.contains("refused this key for user tunnel"),
            "{error}"
        );

        // A host that suggests nothing at all cannot be second-guessed.
        let error = refusal(&password(), &[]);
        assert!(error.contains("refused the password"), "{error}");
    }
}

#[cfg(test)]
mod host_key_tests {
    use super::*;
    use russh::keys::ssh_key::PublicKey;

    // Throwaway keys generated for these tests alone; no host has ever used them.
    const RECORDED: &str =
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAICUa4ZxlN5dG3GUw/DTw6SQMHxmdmkicHQBHqu74m/NI";
    const OTHER: &str =
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOHdHycwVudHg17VRdXfgCqwOWW29Z7VIl4xbMXL6bmh";
    // Written by `ssh-keygen -H`, which is what OpenSSH leaves behind when
    // HashKnownHosts is on — the default on many systems.
    const HASHED: &str = concat!(
        "|1|USUhqOSzHNLzw2pjjAtaYkq+9Nw=|n3u7G4b6erq10x7EAnGY6eh14NA= ",
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAICUa4ZxlN5dG3GUw/DTw6SQMHxmdmkicHQBHqu74m/NI\n",
        "|1|7iV1Ymt0sGqGICDTy8OUAHHnGt8=|98IvMqeiBkAMu3HfIhkcNvQ6GH4= ",
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAICUa4ZxlN5dG3GUw/DTw6SQMHxmdmkicHQBHqu74m/NI\n"
    );

    fn key(line: &str) -> PublicKey {
        PublicKey::from_openssh(line).unwrap()
    }
    fn file(contents: &str) -> (tempfile::TempDir, PathBuf) {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("known_hosts");
        std::fs::write(&path, contents).unwrap();
        (directory, path)
    }

    #[test]
    fn revocation_ignores_the_public_key_comment() {
        let (_keep, path) = file(&format!(
            "bastion.example.com {RECORDED}\n@revoked * {RECORDED} stolen-key-2026\n"
        ));
        let error = approve_host_key("bastion.example.com", 22, &key(RECORDED), &path).unwrap_err();
        assert!(error.contains("revoked"), "{error}");
    }

    #[test]
    fn revoked_keys_override_trusted_entries() {
        for host in [
            "bastion.example.com",
            "*",
            "|1|USUhqOSzHNLzw2pjjAtaYkq+9Nw=|n3u7G4b6erq10x7EAnGY6eh14NA=",
        ] {
            for revoked_first in [true, false] {
                let trusted = format!("bastion.example.com {RECORDED}\n");
                let revoked = format!("@revoked {host} {RECORDED}\n");
                let contents = if revoked_first {
                    format!("{revoked}{trusted}")
                } else {
                    format!("{trusted}{revoked}")
                };
                let (_keep, path) = file(&contents);
                let error =
                    approve_host_key("bastion.example.com", 22, &key(RECORDED), &path).unwrap_err();
                assert!(error.contains("revoked"), "{error}");
            }
        }
        let (_keep, path) = file(&format!(
            "bastion.example.com {RECORDED}\n@revoked * {OTHER}\n"
        ));
        approve_host_key("bastion.example.com", 22, &key(RECORDED), &path).unwrap();
    }

    #[test]
    fn a_recorded_key_is_accepted_plain_and_hashed() {
        let (_keep, path) = file(&format!("bastion.example.com {RECORDED}\n"));
        approve_host_key("bastion.example.com", 22, &key(RECORDED), &path).unwrap();
        let (_keep, path) = file(HASHED);
        approve_host_key("bastion.example.com", 22, &key(RECORDED), &path).unwrap();
        approve_host_key("bastion.example.com", 2222, &key(RECORDED), &path).unwrap();
    }

    #[test]
    fn an_unrecorded_host_is_refused_and_the_message_names_the_fingerprint() {
        let (_keep, path) = file(&format!("other.example.com {RECORDED}\n"));
        let error = approve_host_key("bastion.example.com", 22, &key(RECORDED), &path).unwrap_err();
        assert!(error.contains("SHA256:"), "{error}");
        // A host recorded for its default port is not recorded for another one.
        let error = approve_host_key("other.example.com", 2222, &key(RECORDED), &path).unwrap_err();
        assert!(error.contains("SHA256:"), "{error}");
    }

    #[test]
    fn a_changed_key_is_refused_and_said_to_have_changed() {
        let (_keep, path) = file(&format!("bastion.example.com {RECORDED}\n"));
        let error = approve_host_key("bastion.example.com", 22, &key(OTHER), &path).unwrap_err();
        assert!(error.to_lowercase().contains("changed"), "{error}");
    }

    #[test]
    fn a_missing_known_hosts_file_refuses_rather_than_trusting() {
        let directory = tempfile::tempdir().unwrap();
        let error = approve_host_key(
            "bastion.example.com",
            22,
            &key(RECORDED),
            &directory.path().join("absent"),
        )
        .unwrap_err();
        assert!(error.contains("SHA256:"), "{error}");
    }
}

#[cfg(test)]
mod agent_tests {
    use super::*;
    #[tokio::test]
    async fn an_unreachable_agent_is_reported_before_network_access_without_its_path() {
        let mut settings = super::super::model::example();
        settings.auth = SshAuth::Agent;
        settings.private_key_path.clear();
        settings.agent_socket_path = "/var/empty/sonicdb-no-agent.sock".into();
        let error = SshSession::connect(
            &settings,
            None,
            Path::new("/var/empty/known_hosts"),
            Duration::from_millis(100),
        )
        .await
        .err()
        .unwrap();
        assert!(error.contains("No SSH agent could be reached"), "{error}");
        assert!(!error.contains("/var/empty"));
    }
}
