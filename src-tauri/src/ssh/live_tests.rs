use super::*;
use model::SshAuth;
use session::SshSession;

fn env(name: &str) -> String {
    std::env::var(name).unwrap_or_else(|_| panic!("{name} is required for this live test"))
}
fn known_hosts() -> std::path::PathBuf {
    env("SONICDB_TEST_SSH_KNOWN_HOSTS").into()
}
pub(crate) fn settings() -> SshSettings {
    SshSettings {
        host: "127.0.0.1".into(),
        port: env("SONICDB_TEST_SSH_PORT").parse().unwrap(),
        username: env("SONICDB_TEST_SSH_USER"),
        auth: SshAuth::PrivateKey,
        private_key_path: env("SONICDB_TEST_SSH_KEY"),
        agent_socket_path: String::new(),
    }
}

/// The same bastion reached as the account that has a password rather than a
/// key. It is a different account on purpose: an account cannot prove that a
/// password login worked if a key of its own would also have been accepted.
pub(crate) fn password_settings() -> SshSettings {
    SshSettings {
        host: "127.0.0.1".into(),
        port: env("SONICDB_TEST_SSH_PORT").parse().unwrap(),
        username: env("SONICDB_TEST_SSH_PASSWORD_USER"),
        auth: SshAuth::Password,
        private_key_path: String::new(),
        agent_socket_path: String::new(),
    }
}
pub(crate) async fn session() -> SshSession {
    SshSession::connect(&settings(), None, &known_hosts(), Duration::from_secs(10))
        .await
        .unwrap()
}

pub(crate) async fn lease() -> SshLease {
    SshManager::with_known_hosts(known_hosts())
        .session(
            &uuid::Uuid::new_v4().to_string(),
            &settings(),
            None,
            Duration::from_secs(10),
        )
        .await
        .unwrap()
}

// What the tunnel costs is the question a user asks before turning it on, so
// the measurement below compares the same database on both routes, in one
// process. It is part of the live suite and returns immediately unless
// SONICDB_TUNNEL_LATENCY asks for it: an ordinary live run does not pay for it.
pub(crate) fn latency_rounds() -> Option<usize> {
    std::env::var("SONICDB_TUNNEL_LATENCY")
        .ok()
        .and_then(|rounds| rounds.parse().ok())
        .filter(|rounds| *rounds > 0)
}

pub(crate) fn manager() -> SshManager {
    SshManager::with_known_hosts(known_hosts())
}

/// A lease on one manager's session for one profile: the first call pays the
/// bastion login, every later call opens a channel on the session it left.
pub(crate) async fn lease_on(manager: &SshManager, profile: &str) -> SshLease {
    manager
        .session(profile, &settings(), None, Duration::from_secs(10))
        .await
        .unwrap()
}

/// Time one asynchronous operation, in milliseconds.
pub(crate) async fn timed<T, F: std::future::Future<Output = T>>(work: F) -> (T, f64) {
    let started = std::time::Instant::now();
    let value = work.await;
    (value, started.elapsed().as_secs_f64() * 1000.0)
}

pub(crate) fn timings(samples: &mut [f64]) -> serde_json::Value {
    samples.sort_by(|a, b| a.partial_cmp(b).unwrap());
    serde_json::json!({
        "p50": (samples[samples.len() / 2] * 100.0).round() / 100.0,
        "max": (samples[samples.len() - 1] * 100.0).round() / 100.0,
    })
}

pub(crate) fn report(engine: &str, body: serde_json::Value) {
    if let Ok(directory) = std::env::var("SONICDB_TUNNEL_OUTPUT") {
        std::fs::create_dir_all(&directory).unwrap();
        std::fs::write(
            std::path::Path::new(&directory).join(format!("{engine}.json")),
            serde_json::to_vec_pretty(&body).unwrap(),
        )
        .unwrap();
    }
    println!("SONICDB_TUNNEL {}", serde_json::to_string(&body).unwrap());
}

#[tokio::test]
#[ignore = "requires the disposable bastion from scripts/test-connections-live.sh"]
async fn live_ssh_forwards_to_a_database_this_host_cannot_reach_on_its_own() {
    // The name only exists on the bastion's private network, so a connection
    // that succeeds below has provably taken the tunnel.
    assert!(
        tokio::net::TcpStream::connect(("pg", 5432)).await.is_err(),
        "the database must not be reachable without the bastion"
    );
    let session = session().await;
    let mut first = session.open("pg", 5432).await.unwrap();
    // Two channels at once is what the PostgreSQL cancellation path needs.
    let mut second = session.open("ch", 8123).await.unwrap();
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    // A PostgreSQL server answers an SSL request with a single byte.
    first
        .write_all(&[0, 0, 0, 8, 4, 210, 22, 47])
        .await
        .unwrap();
    let mut reply = [0u8; 1];
    first.read_exact(&mut reply).await.unwrap();
    assert!(reply[0] == b'S' || reply[0] == b'N', "{reply:?}");
    second
        .write_all(b"GET /ping HTTP/1.0\r\n\r\n")
        .await
        .unwrap();
    let mut answer = Vec::new();
    second.read_to_end(&mut answer).await.unwrap();
    assert!(
        String::from_utf8_lossy(&answer).contains("200 OK"),
        "{}",
        String::from_utf8_lossy(&answer)
    );
    assert!(!session.is_closed());
}

#[tokio::test]
#[ignore = "requires the disposable bastion from scripts/test-connections-live.sh"]
async fn live_ssh_refuses_a_bastion_that_is_not_in_known_hosts() {
    let empty = tempfile::tempdir().unwrap();
    let error = SshSession::connect(
        &settings(),
        None,
        &empty.path().join("known_hosts"),
        Duration::from_secs(10),
    )
    .await
    .err()
    .expect("an unrecorded bastion must never be trusted");
    assert!(error.contains("known_hosts"), "{error}");
    assert!(error.contains("SHA256:"), "{error}");
}

#[tokio::test]
#[ignore = "requires the disposable bastion from scripts/test-connections-live.sh"]
async fn live_ssh_uses_an_encrypted_key_and_refuses_the_wrong_passphrase() {
    let mut encrypted = settings();
    encrypted.private_key_path = env("SONICDB_TEST_SSH_KEY_ENCRYPTED");
    let passphrase = env("SONICDB_TEST_SSH_PASSPHRASE");
    let session = SshSession::connect(
        &encrypted,
        Some(&passphrase),
        &known_hosts(),
        Duration::from_secs(10),
    )
    .await
    .unwrap();
    assert!(!session.is_closed());
    for wrong in [None, Some("not-the-passphrase")] {
        let error = SshSession::connect(&encrypted, wrong, &known_hosts(), Duration::from_secs(10))
            .await
            .err()
            .expect("a key must not open without its passphrase");
        assert!(error.contains("passphrase"), "{error}");
    }
}

#[tokio::test]
#[ignore = "requires the disposable bastion from scripts/test-connections-live.sh"]
async fn live_ssh_manager_shares_one_login_per_profile_and_releases_it() {
    let manager = SshManager::with_known_hosts(known_hosts());
    let profile = uuid::Uuid::new_v4().to_string();
    let budget = Duration::from_secs(10);
    let first = manager
        .session(&profile, &settings(), None, budget)
        .await
        .unwrap();
    let second = manager
        .session(&profile, &settings(), None, budget)
        .await
        .unwrap();
    assert!(
        Arc::ptr_eq(&first.session, &second.session),
        "one profile must not open two bastion logins"
    );
    let other = uuid::Uuid::new_v4().to_string();
    let separate = manager
        .session(&other, &settings(), None, budget)
        .await
        .unwrap();
    assert!(!Arc::ptr_eq(&first.session, &separate.session));

    manager.forget(&profile);
    // A connection already holding the session keeps working; the manager just
    // stops handing the old one out.
    assert!(first.open("pg", 5432).await.is_ok());
    let reopened = manager
        .session(&profile, &settings(), None, budget)
        .await
        .unwrap();
    assert!(!Arc::ptr_eq(&first.session, &reopened.session));
    manager.close_all();
    assert!(manager.slots.lock().unwrap().is_empty());
}

#[tokio::test]
#[ignore = "requires the disposable bastion from scripts/test-connections-live.sh"]
async fn live_ssh_reports_a_forwarding_target_the_bastion_refuses() {
    let session = session().await;
    let error = session
        .open("pg", 9)
        .await
        .err()
        .expect("a closed port must not look like an open tunnel");
    assert!(error.contains("pg:9"), "{error}");
    // The session survives a refused channel, so one bad target does not cost
    // the login.
    assert!(!session.is_closed());
    assert!(session.open("pg", 5432).await.is_ok());
}

#[tokio::test]
#[ignore = "requires the disposable bastion from scripts/test-connections-live.sh"]
async fn live_ssh_idle_window_starts_when_the_last_consumer_releases() {
    let manager = SshManager::with_known_hosts(known_hosts());
    let profile = uuid::Uuid::new_v4().to_string();
    let first = manager
        .session(&profile, &settings(), None, Duration::from_secs(10))
        .await
        .unwrap();
    let second = first.clone();
    let slot = manager.slots.lock().unwrap()[&profile].clone();
    *slot.last_used.lock().unwrap() = Instant::now() - IDLE_TIMEOUT - Duration::from_secs(60);
    assert_eq!(manager.sweep(Instant::now()), 0);
    drop(first);
    assert_eq!(manager.sweep(Instant::now() + IDLE_TIMEOUT), 0);
    drop(second);
    let released = Instant::now();
    assert_eq!(manager.sweep(released), 0);
    assert_eq!(
        manager.sweep(released + IDLE_TIMEOUT - Duration::from_secs(1)),
        0
    );
    assert_eq!(
        manager.sweep(released + IDLE_TIMEOUT + Duration::from_secs(1)),
        1
    );
}

#[tokio::test]
#[ignore = "requires the disposable bastion from scripts/test-connections-live.sh"]
async fn live_ssh_logs_in_with_a_password_and_forwards_like_a_key_does() {
    let settings = password_settings();
    let password = env("SONICDB_TEST_SSH_PASSWORD");
    let session = SshSession::connect(
        &settings,
        Some(&password),
        &known_hosts(),
        Duration::from_secs(10),
    )
    .await
    .unwrap();
    assert!(!session.is_closed());

    // A password login is only worth anything if it carries traffic, so it is
    // proved the way the key test proves it: `pg` resolves only on the
    // bastion's private network, so an answer from it took the tunnel.
    assert!(
        tokio::net::TcpStream::connect(("pg", 5432)).await.is_err(),
        "the database must not be reachable without the bastion"
    );
    let mut stream = session.open("pg", 5432).await.unwrap();
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    stream
        .write_all(&[0, 0, 0, 8, 4, 210, 22, 47])
        .await
        .unwrap();
    let mut reply = [0u8; 1];
    stream.read_exact(&mut reply).await.unwrap();
    assert!(reply[0] == b'S' || reply[0] == b'N', "{reply:?}");
}

#[tokio::test]
#[ignore = "requires the disposable bastion from scripts/test-connections-live.sh"]
async fn live_ssh_refuses_a_wrong_or_missing_password_without_falling_back() {
    let settings = password_settings();
    for wrong in [None, Some(""), Some("not-the-password")] {
        let error = SshSession::connect(&settings, wrong, &known_hosts(), Duration::from_secs(10))
            .await
            .err()
            .expect("a password account must not open without its password");
        assert!(error.to_lowercase().contains("password"), "{error}");
        // The account has no key on this client, and none must be looked for.
        assert!(!error.contains("private key"), "{error}");
    }
}

// A live run proved what this used to assert was not true of a real sshd: with
// `PasswordAuthentication yes` the server offers `password` for every account,
// including one whose own password is locked, so asking the key account for a
// password is refused as a wrong secret rather than as an unavailable method.
// Which methods a host offers is what the unit test beside `refusal` pins; the
// live suite has no server with the method turned off to drive it against.
#[tokio::test]
#[ignore = "requires the disposable bastion from scripts/test-connections-live.sh"]
async fn live_ssh_refuses_a_password_for_an_account_that_has_none() {
    let mut as_password = settings();
    as_password.auth = SshAuth::Password;
    as_password.private_key_path = String::new();
    let error = SshSession::connect(
        &as_password,
        Some("anything"),
        &known_hosts(),
        Duration::from_secs(10),
    )
    .await
    .err()
    .expect("an account with no password must not open with one");
    assert!(error.contains("refused the password"), "{error}");
}

#[tokio::test]
#[ignore = "requires disposable SSH bastion and local ssh-agent/ssh-add"]
async fn live_ssh_agent_login_signs_with_the_agent_key() {
    struct Agent(std::process::Child);
    impl Drop for Agent {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }
    async fn start(path: &std::path::Path) -> Agent {
        let child = std::process::Command::new("ssh-agent")
            .args(["-D", "-a"])
            .arg(path)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .unwrap();
        let agent = Agent(child);
        tokio::time::timeout(Duration::from_secs(5), async {
            while !path.exists() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        agent
    }
    let dir = tempfile::Builder::new()
        .prefix("sonic-agent-")
        .tempdir_in("/tmp")
        .unwrap();
    let socket = dir.path().join("agent.sock");
    let _agent = start(&socket).await;
    assert!(std::process::Command::new("ssh-add")
        .arg(env("SONICDB_TEST_SSH_KEY"))
        .env("SSH_AUTH_SOCK", &socket)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .unwrap()
        .success());
    let mut settings = settings();
    settings.auth = SshAuth::Agent;
    settings.private_key_path.clear();
    settings.agent_socket_path = socket.to_str().unwrap().into();
    let session = SshSession::connect(&settings, None, &known_hosts(), Duration::from_secs(10))
        .await
        .unwrap();
    session.open("pg", 5432).await.unwrap();
    let empty_socket = dir.path().join("empty.sock");
    let _empty_agent = start(&empty_socket).await;
    settings.agent_socket_path = empty_socket.to_str().unwrap().into();
    let error = SshSession::connect(&settings, None, &known_hosts(), Duration::from_secs(10))
        .await
        .err()
        .unwrap();
    assert!(error.contains("has no keys"), "{error}");
}
