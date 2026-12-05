use super::model::*;
use super::postgres_wire;
use crate::connections::clickhouse_transport::RequestAuth;
use crate::connections::clickhouse_transport::{
    clickhouse_client, clickhouse_url, open_clickhouse_forwarder,
};
use serde::Serialize;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct ConnectionTestResult {
    // Serde emits a JSON number; the frontend retains the existing numeric contract.
    #[cfg_attr(test, ts(type = "number"))]
    pub elapsed_ms: u64,
    pub message: String,
}

#[cfg(test)]
pub async fn test(
    draft: ConnectionDraft,
    password: String,
) -> Result<ConnectionTestResult, String> {
    test_with_tunnel(draft, password, None).await
}

pub async fn test_with_tunnel(
    draft: ConnectionDraft,
    password: String,
    request: Option<crate::ssh::TunnelRequest>,
) -> Result<ConnectionTestResult, String> {
    draft.validate_config()?;
    if draft.ssh.is_some() && request.is_none() {
        return Err("The SSH tunnel was not opened.".into());
    }
    let started = std::time::Instant::now();
    if draft.uses_redshift_data_api() {
        crate::queries::redshift_data::probe(&draft).await?;
        return Ok(ConnectionTestResult {
            elapsed_ms: started.elapsed().as_millis() as u64,
            message: "Connection test successful using Redshift Data API.".into(),
        });
    }
    let deadline =
        tokio::time::Instant::now() + std::time::Duration::from_secs(draft.connect_timeout_seconds);
    let tunnel = match &request {
        Some(request) => Some(
            tokio::time::timeout_at(deadline, request.open())
                .await
                .map_err(|_| "The SSH connection timed out.")??,
        ),
        None => None,
    };
    match draft.engine {
        Engine::PostgreSql | Engine::Redshift => {
            postgres(&draft, &password, tunnel.as_ref(), deadline).await?
        }
        Engine::ClickHouse => clickhouse(&draft, &password, tunnel, deadline).await?,
    }
    Ok(ConnectionTestResult {
        elapsed_ms: started.elapsed().as_millis() as u64,
        message: "Connection test successful. The test connection is now closed.".into(),
    })
}

async fn postgres(
    draft: &ConnectionDraft,
    password: &str,
    tunnel: Option<&crate::ssh::SshLease>,
    deadline: tokio::time::Instant,
) -> Result<(), String> {
    use std::time::Duration;
    let timeout = Duration::from_secs(draft.query_timeout_seconds);
    let (client, task, _route) = tokio::time::timeout_at(
        deadline,
        postgres_wire::connect_catalog(draft, password, tunnel, "SonicDB connection test", timeout),
    )
    .await
    .map_err(|_| {
        draft.connect_timeout_message("Connection timed out. Check the host, port and network.")
    })??;
    let row = tokio::time::timeout(
        Duration::from_secs(draft.query_timeout_seconds),
        client.simple_query("SELECT 1"),
    )
    .await
    .map_err(|_| "Connection test query timed out.")?
    .map_err(|error| pg_error(&draft.engine, error))?;
    if !row.iter().any(
        |m| matches!(m, tokio_postgres::SimpleQueryMessage::Row(row) if row.get(0) == Some("1")),
    ) {
        return Err(format!(
            "Unexpected {} test response.",
            draft.engine.display_name()
        ));
    }
    drop(client);
    // Wait for graceful Terminate when possible, then drop/abort on timeout.
    let mut task = task;
    let _ = tokio::time::timeout(Duration::from_secs(1), &mut task.0).await;
    Ok(())
}

fn pg_error(engine: &Engine, error: tokio_postgres::Error) -> String {
    match error.code().map(|code| code.code()) {
        Some("28P01" | "28000") => "Authentication failed. Check the username, password and server access rules.",
        Some("3D000") => "Database does not exist or is not accessible.",
        Some("57014") => "Connection test query timed out or was cancelled by the server.",
        Some(code) => return format!("{} rejected the connection test (SQLSTATE {code}). Check database permissions and server settings.", engine.display_name()),
        None => return format!("Could not connect to {}. Check the host, port, network and TLS certificate/hostname settings.", engine.display_name()),
    }.into()
}

async fn clickhouse(
    draft: &ConnectionDraft,
    password: &str,
    tunnel: Option<crate::ssh::SshLease>,
    deadline: tokio::time::Instant,
) -> Result<(), String> {
    use std::time::Duration;
    let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
    let forwarder = open_clickhouse_forwarder(draft, tunnel.as_ref(), remaining).await?;
    let mut url = clickhouse_url(draft, &draft.database, &uuid::Uuid::new_v4().to_string())?;
    url.query_pairs_mut()
        .append_pair(
            "max_execution_time",
            &draft.query_timeout_seconds.to_string(),
        )
        .append_pair("max_result_rows", "1")
        .append_pair("max_result_bytes", "1024")
        .append_pair("result_overflow_mode", "throw")
        .append_pair("wait_end_of_query", "1");
    let builder = clickhouse_client(
        draft,
        forwarder.as_ref(),
        remaining,
        Some(remaining.saturating_add(Duration::from_secs(draft.query_timeout_seconds))),
        0,
    )?;
    let client = builder
        .build()
        .map_err(|_| "Could not initialize the HTTP/TLS client.")?;
    let request = client
        .post(url)
        .sonicdb_auth(draft, password)
        .body("SELECT 1 FORMAT TabSeparated");
    // The probe is deliberately bounded in wall time, including headers and body.
    let operation = async {
        let mut response = request.send().await.map_err(|error| {
            forwarder
                .as_ref()
                .and_then(|f| f.error())
                .unwrap_or_else(|| http_error(error))
        })?;
        if response.status() == reqwest::StatusCode::UNAUTHORIZED
            || response.status() == reqwest::StatusCode::FORBIDDEN
        {
            return Err("Authentication failed or access denied. Check the ClickHouse username and password.".into());
        }
        if response.status().is_redirection() {
            return Err("ClickHouse returned a redirect. Enter the final server address; redirects are not followed.".into());
        }
        if !response.status().is_success() {
            return Err(format!("ClickHouse rejected the connection test (HTTP {}). Check the database, credentials and server settings.", response.status().as_u16()));
        }
        if response
            .headers()
            .get("X-ClickHouse-Exception-Code")
            .is_some_and(|value| value != "0")
        {
            return Err("ClickHouse reported an exception during the connection test.".into());
        }
        let mut body = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(http_error)? {
            if body.len() + chunk.len() > 1024 {
                return Err("ClickHouse returned an unexpectedly large test response.".into());
            }
            body.extend_from_slice(&chunk);
        }
        if body != b"1\n" {
            return Err("ClickHouse returned an incomplete or unexpected test response. Check the endpoint and server settings.".into());
        }
        Ok(())
    };
    // Connect timeout limits establishment; the complete short probe gets the
    // query budget as well, so a slow stream can never run indefinitely.
    tokio::time::timeout(
        remaining + Duration::from_secs(draft.query_timeout_seconds),
        operation,
    )
    .await
    .map_err(|_| "Connection test timed out. Check the endpoint and network.")?
}

fn http_error(error: reqwest::Error) -> String {
    if error.is_timeout() { "Connection test timed out. Check the endpoint and network." }
    else { "Could not complete the ClickHouse request. Check the host, HTTP port, network and TLS certificate/hostname settings." }.into()
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
    };

    async fn fixture(
        status: &str,
        body: &str,
        headers: &str,
        delay_ms: u64,
    ) -> (ConnectionDraft, tokio::task::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let response = format!(
            "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n{headers}\r\n{body}",
            body.len()
        );
        let task = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut data = vec![0; 8192];
            let mut len = 0;
            loop {
                let read = socket.read(&mut data[len..]).await.unwrap();
                len += read;
                if read == 0
                    || String::from_utf8_lossy(&data[..len])
                        .contains("SELECT 1 FORMAT TabSeparated")
                {
                    break;
                }
            }
            tokio::time::sleep(std::time::Duration::from_millis(delay_ms)).await;
            let _ = socket.write_all(response.as_bytes()).await;
            String::from_utf8_lossy(&data[..len]).into_owned()
        });
        let mut draft = example();
        draft.engine = Engine::ClickHouse;
        draft.host = "127.0.0.1".into();
        draft.port = port;
        draft.tls_mode = TlsMode::Disable;
        (draft, task)
    }

    #[tokio::test]
    async fn cancelling_a_stalled_clickhouse_test_closes_its_http_connection() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mut draft = example();
        draft.engine = Engine::ClickHouse;
        draft.host = "127.0.0.1".into();
        draft.port = listener.local_addr().unwrap().port();
        draft.tls_mode = TlsMode::Disable;
        let probes = crate::connections::probe_cancellation::ProbeCancellation::default();
        let id = uuid::Uuid::new_v4();
        let probe = probes.run(id, test(draft, String::new()));
        let server = async {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut chunk = [0; 1024];
            assert!(socket.read(&mut chunk).await.unwrap() > 0);
            probes.cancel(id);
            while socket.read(&mut chunk).await.unwrap() > 0 {}
        };
        let (result, ()) = tokio::time::timeout(std::time::Duration::from_secs(3), async {
            tokio::join!(probe, server)
        })
        .await
        .expect("cancelled HTTP test kept its transport open");
        assert_eq!(result.unwrap_err(), "Connection test cancelled.");
    }

    #[tokio::test]
    async fn clickhouse_probe_authenticates_without_putting_password_in_url() {
        let (mut draft, server) = fixture("200 OK", "1\n", "", 0).await;
        draft.database = "data & query=DROP TABLE x".into();
        let response = test(draft, "secret-local-fixture".into()).await.unwrap();
        assert!(response.message.contains("successful"));
        let request = tokio::time::timeout(std::time::Duration::from_secs(3), server)
            .await
            .unwrap()
            .unwrap();
        let first_line = request.lines().next().unwrap();
        assert!(!first_line.contains("secret-local-fixture"));
        assert!(first_line.contains("database=data+%26+query%3DDROP+TABLE+x"));
        assert!(request
            .to_lowercase()
            .contains("x-clickhouse-key: secret-local-fixture"));
        assert!(request.ends_with("SELECT 1 FORMAT TabSeparated"));
    }

    #[tokio::test]
    async fn clickhouse_rejects_exception_body_redirects_and_large_responses() {
        for (status, body, headers) in [
            ("200 OK", "1\nCode: 241. secret-local-fixture", ""),
            ("200 OK", "1\n", "X-ClickHouse-Exception-Code: 241\r\n"),
            ("302 Found", "", "Location: http://127.0.0.1:1/\r\n"),
            ("401 Unauthorized", "secret-local-fixture", ""),
            ("200 OK", "", ""),
        ] {
            let (draft, server) = fixture(status, body, headers, 0).await;
            let error = test(draft, "secret-local-fixture".into())
                .await
                .unwrap_err();
            assert!(!error.contains("secret-local-fixture"));
            tokio::time::timeout(std::time::Duration::from_secs(3), server)
                .await
                .unwrap()
                .unwrap();
        }
        let (draft, server) = fixture("200 OK", &"x".repeat(8192), "", 0).await;
        assert!(test(draft, String::new()).await.is_err());
        tokio::time::timeout(std::time::Duration::from_secs(3), server)
            .await
            .unwrap()
            .unwrap();
    }

    #[tokio::test]
    async fn clickhouse_total_deadline_allows_both_connect_and_query_budgets() {
        let (mut draft, server) = fixture("200 OK", "1\n", "", 2500).await;
        draft.connect_timeout_seconds = 1;
        draft.query_timeout_seconds = 1;
        let started = std::time::Instant::now();
        let error = test(draft, String::new()).await.unwrap_err();
        assert!(error.contains("timed out"));
        assert!(started.elapsed().as_secs_f64() >= 1.8);
        assert!(started.elapsed().as_secs_f64() < 2.5);
        server.abort();
    }

    #[tokio::test]
    async fn stalled_redshift_probe_explains_a_possible_wake_up() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mut draft = example();
        draft.engine = Engine::Redshift;
        draft.host = "127.0.0.1".into();
        draft.port = listener.local_addr().unwrap().port();
        draft.tls_mode = TlsMode::Disable;
        draft.connect_timeout_seconds = 1;
        let result = tokio::time::timeout(
            std::time::Duration::from_secs(3),
            test(draft, String::new()),
        )
        .await
        .expect("connection test should honor the connect timeout")
        .unwrap_err();
        assert!(
            result.contains("Redshift connection timed out after 1 second"),
            "{result}"
        );
        assert!(result.contains("may be waking up"), "{result}");
    }

    #[tokio::test]
    #[ignore = "requires isolated PostgreSQL on SONICDB_TEST_PG_PORT"]
    async fn live_postgres_connection_and_authentication() {
        let mut draft = example();
        draft.host = "127.0.0.1".into();
        draft.port = std::env::var("SONICDB_TEST_PG_PORT")
            .unwrap()
            .parse()
            .unwrap();
        draft.username = "sonicdb".into();
        draft.database = "sonicdb".into();
        draft.tls_mode = TlsMode::Disable;
        test(draft.clone(), "sonicdb-test-only".into())
            .await
            .unwrap();
        let error = test(draft.clone(), "incorrect-secret".into())
            .await
            .unwrap_err();
        assert!(error.contains("Authentication"));
        assert!(!error.contains("incorrect-secret"));
        draft.database = "missing_database".into();
        assert!(test(draft, "sonicdb-test-only".into())
            .await
            .unwrap_err()
            .contains("Database"));
    }

    #[tokio::test]
    #[ignore = "requires isolated ClickHouse on SONICDB_TEST_CH_PORT"]
    async fn live_clickhouse_connection_and_authentication() {
        let mut draft = example();
        draft.engine = Engine::ClickHouse;
        draft.host = "127.0.0.1".into();
        draft.port = std::env::var("SONICDB_TEST_CH_PORT")
            .unwrap()
            .parse()
            .unwrap();
        draft.username = "sonicdb".into();
        draft.database = "default".into();
        draft.tls_mode = TlsMode::Disable;
        test(draft.clone(), "sonicdb-test-only".into())
            .await
            .unwrap();
        let error = test(draft, "incorrect-secret".into()).await.unwrap_err();
        assert!(!error.contains("incorrect-secret"));
    }

    #[tokio::test]
    #[ignore = "requires TLS-enabled isolated PostgreSQL and SONICDB_TEST_CA"]
    async fn live_postgres_verified_tls_rejects_untrusted_ca_and_wrong_hostname() {
        let mut draft = example();
        draft.port = std::env::var("SONICDB_TEST_PG_PORT")
            .unwrap()
            .parse()
            .unwrap();
        draft.username = "sonicdb".into();
        draft.database = "sonicdb".into();
        assert!(test(draft.clone(), "sonicdb-test-only".into())
            .await
            .is_err());
        draft.ca_certificate_pem =
            Some(std::fs::read_to_string(std::env::var("SONICDB_TEST_CA").unwrap()).unwrap());
        test(draft.clone(), "sonicdb-test-only".into())
            .await
            .unwrap();
        draft.host = "127.0.0.1".into(); // Test certificate names only localhost.
        assert!(test(draft.clone(), "sonicdb-test-only".into())
            .await
            .is_err());
        draft.tls_mode = TlsMode::VerifyCa;
        test(draft.clone(), "sonicdb-test-only".into())
            .await
            .unwrap();
        draft.tls_mode = TlsMode::Require;
        draft.ca_certificate_pem = None;
        test(draft, "sonicdb-test-only".into()).await.unwrap();
    }

    #[tokio::test]
    #[ignore = "requires SONICDB_TEST_CA and SONICDB_TEST_TLS_KEY test PEM files"]
    async fn live_clickhouse_https_rejects_untrusted_ca_and_wrong_hostname() {
        let certificate = std::fs::read(std::env::var("SONICDB_TEST_CA").unwrap()).unwrap();
        let key = std::fs::read(std::env::var("SONICDB_TEST_TLS_KEY").unwrap()).unwrap();
        let acceptor = native_tls::TlsAcceptor::new(
            native_tls::Identity::from_pkcs8(&certificate, &key).unwrap(),
        )
        .unwrap();
        for (mode, trust, host, succeeds) in [
            (TlsMode::VerifyFull, false, "localhost", false),
            (TlsMode::VerifyFull, true, "localhost", true),
            (TlsMode::VerifyFull, true, "127.0.0.1", false),
            (TlsMode::Require, false, "127.0.0.1", true),
            (TlsMode::VerifyCa, true, "127.0.0.1", true),
            (TlsMode::VerifyCa, false, "localhost", false),
        ] {
            let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            let mut draft = example();
            draft.engine = Engine::ClickHouse;
            draft.port = listener.local_addr().unwrap().port();
            draft.host = host.into();
            draft.tls_mode = mode;
            if trust {
                draft.ca_certificate_pem = Some(String::from_utf8(certificate.clone()).unwrap());
            }
            let acceptor = acceptor.clone();
            let server = std::thread::spawn(move || {
                use std::io::{Read, Write};
                let (stream, _) = listener.accept().unwrap();
                stream
                    .set_read_timeout(Some(std::time::Duration::from_secs(5)))
                    .unwrap();
                if let Ok(mut tls) = acceptor.accept(stream) {
                    let mut buffer = [0; 8192];
                    let mut len = 0;
                    while len < buffer.len() {
                        let read = tls.read(&mut buffer[len..]).unwrap_or(0);
                        len += read;
                        if read == 0
                            || String::from_utf8_lossy(&buffer[..len])
                                .contains("SELECT 1 FORMAT TabSeparated")
                        {
                            break;
                        }
                    }
                    let _ = tls.write_all(
                        b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n1\n",
                    );
                }
            });
            assert_eq!(
                test(draft, "test-only".into()).await.is_ok(),
                succeeds,
                "trust={trust}, host={host}"
            );
            server.join().unwrap();
        }
    }
}

#[cfg(test)]
mod ssh_guard_tests {
    use super::*;
    #[tokio::test]
    async fn ssh_test_connection_never_uses_the_direct_route() {
        for engine in [Engine::PostgreSql, Engine::ClickHouse] {
            let mut draft = example();
            draft.engine = engine;
            draft.ssh = Some(crate::ssh::model::example());
            draft.host = "127.0.0.1".into();
            draft.port = 1;
            let error = test(draft, "secret".into()).await.unwrap_err();
            assert!(error.contains("SSH"), "{error}");
        }
    }
}
