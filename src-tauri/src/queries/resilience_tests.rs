//! Session affinity, server identity and heartbeat against a minimal
//! PostgreSQL wire fixture. Simple queries get answers; extended-protocol
//! requests (the internal search_path sample) are refused, which a session
//! already tolerates.
use super::*;
use std::sync::Mutex as StdMutex;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
};

type Log = Arc<StdMutex<Vec<String>>>;

fn frame(output: &mut Vec<u8>, tag: u8, body: &[u8]) {
    output.push(tag);
    output.extend_from_slice(&(body.len() as u32 + 4).to_be_bytes());
    output.extend_from_slice(body);
}

fn rows(output: &mut Vec<u8>, columns: &[&str], values: &[&str]) {
    let mut description = (columns.len() as u16).to_be_bytes().to_vec();
    for column in columns {
        description.extend_from_slice(column.as_bytes());
        description.push(0);
        description.extend_from_slice(&[0; 6]);
        description.extend_from_slice(&25_u32.to_be_bytes());
        description.extend_from_slice(&(-1_i16).to_be_bytes());
        description.extend_from_slice(&(-1_i32).to_be_bytes());
        description.extend_from_slice(&[0, 0]);
    }
    frame(output, b'T', &description);
    let mut row = (values.len() as u16).to_be_bytes().to_vec();
    for value in values {
        row.extend_from_slice(&(value.len() as u32).to_be_bytes());
        row.extend_from_slice(value.as_bytes());
    }
    frame(output, b'D', &row);
    frame(output, b'C', b"SELECT 1\0");
}

/// One connection to a server whose cluster is `system_identifier`.
async fn serve(mut socket: TcpStream, system_identifier: String, log: Log) {
    let length = socket.read_u32().await.unwrap();
    let mut startup = vec![0; (length - 4) as usize];
    socket.read_exact(&mut startup).await.unwrap();
    let mut wire = Vec::new();
    frame(&mut wire, b'R', &[0; 4]);
    frame(&mut wire, b'Z', b"I");
    socket.write_all(&wire).await.unwrap();
    loop {
        let Ok(tag) = socket.read_u8().await else {
            return;
        };
        let length = socket.read_u32().await.unwrap();
        let mut body = vec![0; (length - 4) as usize];
        socket.read_exact(&mut body).await.unwrap();
        let mut wire = Vec::new();
        match tag {
            b'Q' => {
                body.pop();
                let sql = String::from_utf8(body).unwrap();
                log.lock().unwrap().push(sql.clone());
                if sql.is_empty() {
                    frame(&mut wire, b'I', &[]);
                } else if sql.starts_with("SELECT host(inet_server_addr())") {
                    rows(
                        &mut wire,
                        &["host", "port", "database", "standby"],
                        &["10.0.0.5", "5432", "app", "false"],
                    );
                } else if sql.starts_with("SELECT system_identifier") {
                    rows(&mut wire, &["system_identifier"], &[&system_identifier]);
                } else if sql.starts_with("SET ") {
                    frame(&mut wire, b'C', b"SET\0");
                } else {
                    rows(&mut wire, &["?column?"], &["1"]);
                }
                frame(&mut wire, b'Z', b"I");
            }
            b'P' => frame(&mut wire, b'E', b"SERROR\0C0A000\0Mnot in this fixture\0\0"),
            b'S' => frame(&mut wire, b'Z', b"I"),
            b'X' => return,
            _ => {}
        }
        socket.write_all(&wire).await.unwrap();
    }
}

/// A server that answers every connection as the given cluster, until the
/// returned task is aborted and every socket with it.
async fn server(system_identifier: &str) -> (u16, Log, tokio::task::JoinHandle<()>) {
    server_on(0, system_identifier).await
}

async fn server_on(port: u16, system_identifier: &str) -> (u16, Log, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind(("127.0.0.1", port)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let log = Log::default();
    let (id, recorded) = (system_identifier.to_string(), log.clone());
    let task = tokio::spawn(async move {
        let mut connections = tokio::task::JoinSet::new();
        loop {
            tokio::select! {
                accepted = listener.accept() => {
                    let (socket, _) = accepted.unwrap();
                    connections.spawn(serve(socket, id.clone(), recorded.clone()));
                }
                _ = connections.join_next(), if !connections.is_empty() => {}
            }
        }
    });
    (port, log, task)
}

fn draft(port: u16) -> ConnectionDraft {
    let mut draft = crate::connections::model::example();
    draft.tls_mode = crate::connections::model::TlsMode::Disable;
    draft.host = "127.0.0.1".into();
    draft.port = port;
    draft
}

async fn run(
    manager: &SessionManager,
    tab: &str,
    profile: &str,
    draft: &ConnectionDraft,
    sql: &str,
) -> QueryOutcome {
    let query = uuid::Uuid::new_v4().to_string();
    let (slot, control, _) = manager.reserve(tab, profile, "", &query, sql).unwrap();
    let draft = draft.clone();
    manager
        .run(slot, control, query, sql.into(), async move {
            Ok((draft, "example-password".into(), None))
        })
        .await
}

#[tokio::test]
async fn only_state_free_statements_keep_a_session_clean() {
    let (port, _, _server) = server("7290").await;
    let manager = SessionManager::default();
    let profile = uuid::Uuid::new_v4().to_string();
    let draft = draft(port);
    let outcome = run(&manager, "sql-1", &profile, &draft, "SELECT 1").await;
    assert_eq!(
        outcome.status,
        QueryStatus::Completed,
        "{}",
        outcome.message
    );
    assert_eq!(outcome.session.affinity, Affinity::Clean);
    let server = outcome.session.server.unwrap();
    assert_eq!(server.system_identifier.as_deref(), Some("7290"));
    assert_eq!(server.address.as_deref(), Some("10.0.0.5:5432"));
    assert_eq!(server.standby, Some(false));
    let outcome = run(
        &manager,
        "sql-1",
        &profile,
        &draft,
        "SET search_path TO app",
    )
    .await;
    assert_eq!(
        outcome.status,
        QueryStatus::Completed,
        "{}",
        outcome.message
    );
    assert_eq!(outcome.session.affinity, Affinity::Unknown);
    // Nothing that follows can prove the setting went away.
    let outcome = run(&manager, "sql-1", &profile, &draft, "SELECT 1").await;
    assert_eq!(outcome.session.affinity, Affinity::Unknown);
}

#[tokio::test]
async fn a_statement_is_not_run_on_a_server_the_connection_did_not_reach_before() {
    let (port, _, dev) = server("1111").await;
    let manager = SessionManager::default();
    let profile = uuid::Uuid::new_v4().to_string();
    let outcome = run(&manager, "sql-1", &profile, &draft(port), "SELECT 1").await;
    assert_eq!(outcome.status, QueryStatus::Completed);
    assert_eq!(outcome.session.server_warning, None);

    // A manual `kubectl port-forward` on the same local port, now pointed at
    // another cluster: the profile and its target have not changed.
    dev.abort();
    let _ = dev.await;
    let (_, prod_log, _prod) = server_on(port, "2222").await;
    let outcome = run(&manager, "sql-2", &profile, &draft(port), "SELECT 42").await;
    assert_eq!(outcome.status, QueryStatus::Failed);
    assert!(
        outcome.message.contains("1111 → 2222"),
        "{}",
        outcome.message
    );
    assert!(outcome.message.contains("Nothing was run"));
    assert!(outcome.session.connected);
    assert!(outcome.session.server_warning.is_some());
    assert!(!prod_log
        .lock()
        .unwrap()
        .iter()
        .any(|sql| sql == "SELECT 42"));

    // Seen once, the new server is the known one: running again proceeds.
    let outcome = run(&manager, "sql-2", &profile, &draft(port), "SELECT 42").await;
    assert_eq!(outcome.status, QueryStatus::Completed);
    assert!(prod_log
        .lock()
        .unwrap()
        .iter()
        .any(|sql| sql == "SELECT 42"));
}

#[cfg(unix)]
#[tokio::test]
async fn idle_forwarded_sessions_are_pinged_and_reported_lost_when_the_forward_dies() {
    use std::os::unix::fs::PermissionsExt;
    let (port, log, cluster) = server("7290").await;
    let directory = tempfile::tempdir().unwrap();
    let kubectl = directory.path().join("kubectl");
    std::fs::write(
        &kubectl,
        format!(
            "#!/bin/sh\nprintf 'Forwarding from 127.0.0.1:{port} -> 5432\\n'\nexec /bin/sleep 30\n"
        ),
    )
    .unwrap();
    std::fs::set_permissions(&kubectl, std::fs::Permissions::from_mode(0o700)).unwrap();
    let mut forwarded = draft(5432);
    forwarded.host = "localhost".into();
    forwarded.kube = Some(crate::kube::model::KubeSettings {
        target: "svc/postgres".into(),
        kubectl_path: kubectl.to_str().unwrap().into(),
        ..Default::default()
    });
    let manager = SessionManager::default();
    let profile = uuid::Uuid::new_v4().to_string();
    let outcome = run(&manager, "kube-1", &profile, &forwarded, "SELECT 1").await;
    assert_eq!(
        outcome.status,
        QueryStatus::Completed,
        "{}",
        outcome.message
    );
    // A direct session in the same manager is never pinged: TCP keepalive
    // already covers it.
    let (direct_port, direct_log, _direct) = server("7290").await;
    run(
        &manager,
        "direct-1",
        &profile,
        &draft(direct_port),
        "SELECT 1",
    )
    .await;

    assert!(manager.heartbeat().await.is_empty());
    assert!(log.lock().unwrap().iter().any(String::is_empty));
    assert!(!direct_log.lock().unwrap().iter().any(String::is_empty));
    assert!(manager.snapshot("kube-1").unwrap().connected);

    cluster.abort();
    let _ = cluster.await;
    assert_eq!(manager.heartbeat().await, ["kube-1"]);
    let lost = manager.snapshot("kube-1").unwrap();
    assert!(!lost.connected);
    // The lost session held nothing, which is what lets the editor reopen it.
    assert_eq!(lost.affinity, Affinity::Clean);
    assert_eq!(lost.transaction, Transaction::None);
    assert!(manager.snapshot("direct-1").unwrap().connected);
}
