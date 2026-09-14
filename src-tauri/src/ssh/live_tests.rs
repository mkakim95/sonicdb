use super::*;
use session::SshSession;

fn env(name: &str) -> String {
    std::env::var(name).unwrap_or_else(|_| panic!("{name} is required for this live test"))
}
fn known_hosts() -> std::path::PathBuf {
    env("NIMBLEDB_TEST_SSH_KNOWN_HOSTS").into()
}
pub(crate) fn settings() -> SshSettings {
    SshSettings {
        host: "127.0.0.1".into(),
        port: env("NIMBLEDB_TEST_SSH_PORT").parse().unwrap(),
        username: env("NIMBLEDB_TEST_SSH_USER"),
        private_key_path: env("NIMBLEDB_TEST_SSH_KEY"),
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
// NIMBLEDB_TUNNEL_LATENCY asks for it: an ordinary live run does not pay for it.
pub(crate) fn latency_rounds() -> Option<usize> {
    std::env::var("NIMBLEDB_TUNNEL_LATENCY")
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
    if let Ok(directory) = std::env::var("NIMBLEDB_TUNNEL_OUTPUT") {
        std::fs::create_dir_all(&directory).unwrap();
        std::fs::write(
            std::path::Path::new(&directory).join(format!("{engine}.json")),
            serde_json::to_vec_pretty(&body).unwrap(),
        )
        .unwrap();
    }
    println!("NIMBLEDB_TUNNEL {}", serde_json::to_string(&body).unwrap());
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
    encrypted.private_key_path = env("NIMBLEDB_TEST_SSH_KEY_ENCRYPTED");
    let passphrase = env("NIMBLEDB_TEST_SSH_PASSPHRASE");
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
