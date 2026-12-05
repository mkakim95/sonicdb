use super::PostgresSession;
use crate::connections::model::{example, Engine, TlsMode};
use crate::queries::full_export::{formats::FormatSink, CsvSink, ExportSink, Progress};
use std::sync::Arc;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
};

fn frame(output: &mut Vec<u8>, tag: u8, body: &[u8]) {
    output.push(tag);
    output.extend_from_slice(&(body.len() as u32 + 4).to_be_bytes());
    output.extend_from_slice(body);
}

async fn sql(socket: &mut TcpStream) -> String {
    assert_eq!(socket.read_u8().await.unwrap(), b'Q');
    let length = socket.read_u32().await.unwrap();
    assert!((5..=4096).contains(&length));
    let mut bytes = vec![0; (length - 4) as usize];
    socket.read_exact(&mut bytes).await.unwrap();
    assert_eq!(bytes.pop(), Some(0));
    String::from_utf8(bytes).unwrap()
}

async fn read_startup(socket: &mut TcpStream) -> Vec<u8> {
    let length = socket.read_u32().await.unwrap();
    assert!((8..=4096).contains(&length));
    let mut startup = vec![0; (length - 4) as usize];
    socket.read_exact(&mut startup).await.unwrap();
    startup
}

async fn response(socket: &mut TcpStream, command: &[u8], state: u8, fetch: Option<(&str, bool)>) {
    let mut wire = Vec::new();
    if let Some((column, rows)) = fetch {
        let mut fields = vec![0, 1];
        fields.extend_from_slice(column.as_bytes());
        fields.push(0);
        fields.extend_from_slice(&[0; 6]);
        fields.extend_from_slice(&4000_u32.to_be_bytes());
        fields.extend_from_slice(&(-1_i16).to_be_bytes());
        fields.extend_from_slice(&(-1_i32).to_be_bytes());
        fields.extend_from_slice(&[0, 0]);
        frame(&mut wire, b'T', &fields);
        if rows {
            let text = br#"{"v":2}"#;
            let mut row = vec![0, 1];
            row.extend_from_slice(&(text.len() as u32).to_be_bytes());
            row.extend_from_slice(text);
            frame(&mut wire, b'D', &row);
            frame(&mut wire, b'D', &[0, 1, 255, 255, 255, 255]);
        }
    }
    frame(&mut wire, b'C', command);
    frame(&mut wire, b'Z', &[state]);
    socket.write_all(&wire).await.unwrap();
}

#[tokio::test]
async fn cursor_export_uses_redshift_startup_and_streams_until_empty_fetch() {
    let mut bytes = Vec::new();
    let mut sink = CsvSink::new(&mut bytes, Arc::new(Progress::default()));
    export_with_redshift_wire_fixture(&mut sink).await;
    assert_eq!(
        String::from_utf8(bytes).unwrap(),
        "\"payload\"\n\"{\"\"v\"\":2}\"\n\\N\n"
    );
}

#[tokio::test]
async fn cursor_export_writes_redshift_super_and_null_as_ndjson() {
    let file = tempfile::NamedTempFile::new().unwrap();
    let mut sink = FormatSink::new(
        file.reopen().unwrap(),
        serde_json::from_value(serde_json::json!("ndjson")).unwrap(),
        Engine::Redshift,
        None,
        Arc::new(Progress::default()),
    )
    .unwrap();
    export_with_redshift_wire_fixture(&mut sink).await;
    let output = std::fs::read_to_string(file.path()).unwrap();
    assert_eq!(
        output,
        "{\"payload\":\"{\\\"v\\\":2}\"}\n{\"payload\":null}\n"
    );
}

async fn export_with_redshift_wire_fixture(sink: &mut dyn ExportSink) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mut draft = example();
    draft.engine = Engine::Redshift;
    draft.tls_mode = TlsMode::Disable;
    draft.host = "127.0.0.1".into();
    draft.port = listener.local_addr().unwrap().port();
    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let startup = read_startup(&mut socket).await;
        assert!(!startup.windows(8).any(|bytes| bytes == b"options\0"));
        let mut wire = Vec::new();
        let mut challenge = Vec::new();
        for number in [13_u32, 0, 4] {
            challenge.extend_from_slice(&number.to_be_bytes());
        }
        challenge.extend_from_slice(b"salt");
        challenge.extend_from_slice(&5_u32.to_be_bytes());
        challenge.extend_from_slice(b"nonce");
        frame(&mut wire, b'R', &challenge);
        for fragment in wire.chunks(3) {
            socket.write_all(fragment).await.unwrap();
        }
        assert_eq!(socket.read_u8().await.unwrap(), b'd');
        let length = socket.read_u32().await.unwrap();
        assert_eq!(socket.read_u32().await.unwrap(), 32);
        let mut digest = [0_u8; 32];
        socket.read_exact(&mut digest).await.unwrap();
        let nonce_length = socket.read_u32().await.unwrap();
        assert_eq!(length, 44 + nonce_length);
        assert!(nonce_length <= 16);
        let mut nonce = vec![0; nonce_length as usize];
        socket.read_exact(&mut nonce).await.unwrap();
        assert!(nonce.iter().all(u8::is_ascii_digit));
        use sha2::{Digest, Sha256};
        let stored = Sha256::digest(b"example-passwordsalt");
        assert_eq!(
            digest.as_slice(),
            Sha256::digest([stored.as_slice(), b"nonce", &nonce].concat()).as_slice()
        );
        wire.clear();
        frame(&mut wire, b'R', &[0; 4]);
        frame(&mut wire, b'K', &[0, 0, 0, 42, 0, 0, 0, 77]);
        frame(&mut wire, b'Z', b"I");
        socket.write_all(&wire).await.unwrap();
        assert!(sql(&mut socket)
            .await
            .starts_with("SET statement_timeout TO "));
        response(&mut socket, b"SET\0", b'I', None).await;
        assert!(sql(&mut socket).await.contains("pg_catalog.pg_type"));
        response(&mut socket, b"SELECT 0\0", b'I', None).await;
        assert_eq!(sql(&mut socket).await, "BEGIN READ ONLY");
        response(&mut socket, b"BEGIN\0", b'T', None).await;
        let declare = sql(&mut socket).await;
        let name = declare
            .strip_prefix("DECLARE ")
            .unwrap()
            .split_ascii_whitespace()
            .next()
            .unwrap();
        assert!(name.starts_with("sonicdb_export_"));
        assert!(declare.ends_with("CURSOR FOR SELECT payload FROM sample\n"));
        response(&mut socket, b"DECLARE CURSOR\0", b'T', None).await;
        assert_eq!(
            sql(&mut socket).await,
            format!("FETCH FORWARD 1000 FROM {name}")
        );
        response(&mut socket, b"FETCH 2\0", b'T', Some(("payload", true))).await;
        assert_eq!(
            sql(&mut socket).await,
            format!("FETCH FORWARD 1000 FROM {name}")
        );
        response(&mut socket, b"FETCH 0\0", b'T', Some(("payload", false))).await;
        assert_eq!(sql(&mut socket).await, format!("CLOSE {name}"));
        response(&mut socket, b"CLOSE CURSOR\0", b'T', None).await;
        assert_eq!(sql(&mut socket).await, "ROLLBACK");
        response(&mut socket, b"ROLLBACK\0", b'I', None).await;
    });
    let session = PostgresSession::connect(&draft, "example-password", None)
        .await
        .unwrap();
    assert_eq!(
        session
            .export_csv(
                super::ExportQuery::prepare("SELECT payload FROM sample", &Engine::Redshift)
                    .unwrap(),
                sink
            )
            .await
            .unwrap(),
        2
    );
    sink.finish().unwrap();
    server.await.unwrap();
}

#[tokio::test]
async fn late_redshift_type_lookup_does_not_publish_query_metadata() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mut draft = example();
    draft.engine = Engine::Redshift;
    draft.read_only = true;
    draft.tls_mode = TlsMode::Disable;
    draft.host = "127.0.0.1".into();
    draft.port = listener.local_addr().unwrap().port();
    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        read_startup(&mut socket).await;
        let mut wire = Vec::new();
        frame(&mut wire, b'R', &[0; 4]);
        frame(&mut wire, b'Z', b"I");
        socket.write_all(&wire).await.unwrap();
        assert!(sql(&mut socket)
            .await
            .starts_with("SET statement_timeout TO "));
        response(&mut socket, b"SET\0", b'I', None).await;
        assert_eq!(
            sql(&mut socket).await,
            "SET default_transaction_read_only TO on"
        );
        let mut wire = Vec::new();
        frame(&mut wire, b'E', b"SERROR\0C42704\0MUnknown setting\0\0");
        socket.write_all(&wire).await.unwrap();
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        let mut wire = Vec::new();
        frame(&mut wire, b'Z', b"I");
        socket.write_all(&wire).await.unwrap();
        assert!(sql(&mut socket).await.contains("pg_catalog.pg_type"));
        // Hold the catalog response until the first user query has been sent.
        assert_eq!(sql(&mut socket).await, "SELECT payload");
        response(&mut socket, b"SELECT 0\0", b'I', Some(("typname", false))).await;
        response(&mut socket, b"SELECT 2\0", b'I', Some(("payload", true))).await;
    });
    let session = PostgresSession::connect(&draft, "example-password", None)
        .await
        .unwrap();
    let sequence = session.observer.lock().unwrap().sequence;
    tokio::time::timeout(
        std::time::Duration::from_secs(5),
        session.client.simple_query("SELECT payload"),
    )
    .await
    .unwrap()
    .unwrap();
    {
        let observer = session.observer.lock().unwrap();
        assert_eq!(observer.descriptions.len(), 1);
        assert_eq!(observer.descriptions[0][0].name, "payload");
        assert_eq!(observer.sequence, sequence + 1);
    }
    server.await.unwrap();
}

#[tokio::test]
async fn postgresql_startup_errors_report_sqlstate_without_server_details() {
    const CODES: [&str; 3] = ["53300", "57P03", "42501"];
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mut draft = example();
    draft.tls_mode = TlsMode::Disable;
    draft.host = "127.0.0.1".into();
    draft.port = listener.local_addr().unwrap().port();
    let server = tokio::spawn(async move {
        for code in CODES {
            let (mut socket, _) = listener.accept().await.unwrap();
            read_startup(&mut socket).await;
            let mut wire = Vec::new();
            let error = format!("SFATAL\0C{code}\0Mprivate server detail\0\0");
            frame(&mut wire, b'E', error.as_bytes());
            socket.write_all(&wire).await.unwrap();
        }
    });
    for code in CODES {
        let error = PostgresSession::connect(&draft, "example-password", None)
            .await
            .err()
            .unwrap();
        assert!(error.contains(&format!("SQLSTATE {code}")), "{error}");
        assert!(!error.contains("private server detail"));
    }
    server.await.unwrap();
}

#[tokio::test]
async fn redshift_connect_timeout_explains_a_possible_wake_up() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mut draft = example();
    draft.engine = Engine::Redshift;
    draft.host = "127.0.0.1".into();
    draft.port = listener.local_addr().unwrap().port();
    draft.tls_mode = TlsMode::Disable;
    draft.connect_timeout_seconds = 1;
    let error = PostgresSession::connect(&draft, "", None)
        .await
        .err()
        .unwrap();
    assert!(
        error.contains("Redshift connection timed out after 1 second"),
        "{error}"
    );
    assert!(error.contains("may be waking up"), "{error}");
}

#[tokio::test]
async fn redshift_analysis_sends_plain_explain_on_a_separate_session() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mut draft = example();
    draft.engine = Engine::Redshift;
    draft.tls_mode = TlsMode::Disable;
    draft.host = "127.0.0.1".into();
    draft.port = listener.local_addr().unwrap().port();
    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        read_startup(&mut socket).await;
        let mut wire = Vec::new();
        frame(&mut wire, b'R', &[0; 4]);
        frame(&mut wire, b'K', &[0, 0, 0, 42, 0, 0, 0, 77]);
        frame(&mut wire, b'Z', b"I");
        socket.write_all(&wire).await.unwrap();
        assert!(sql(&mut socket)
            .await
            .starts_with("SET statement_timeout TO "));
        response(&mut socket, b"SET\0", b'I', None).await;
        assert!(sql(&mut socket).await.contains("pg_catalog.pg_type"));
        response(&mut socket, b"SELECT 0\0", b'I', None).await;
        assert_eq!(
            sql(&mut socket).await,
            r#"SET search_path TO "sales, west", "public""#
        );
        response(&mut socket, b"SET\0", b'I', None).await;
        assert_eq!(sql(&mut socket).await, "EXPLAIN SELECT * FROM orders;");

        let mut fields = vec![0, 1];
        fields.extend_from_slice(b"QUERY PLAN\0");
        fields.extend_from_slice(&[0; 6]);
        fields.extend_from_slice(&25_u32.to_be_bytes());
        fields.extend_from_slice(&(-1_i16).to_be_bytes());
        fields.extend_from_slice(&(-1_i32).to_be_bytes());
        fields.extend_from_slice(&[0, 0]);
        wire.clear();
        frame(&mut wire, b'T', &fields);
        for line in ["XN Hash Join DS_BCAST_INNER", "  -> XN Seq Scan on orders"] {
            let mut row = vec![0, 1];
            row.extend_from_slice(&(line.len() as u32).to_be_bytes());
            row.extend_from_slice(line.as_bytes());
            frame(&mut wire, b'D', &row);
        }
        frame(&mut wire, b'C', b"EXPLAIN\0");
        frame(&mut wire, b'Z', b"I");
        socket.write_all(&wire).await.unwrap();
    });
    let session = PostgresSession::connect(&draft, "example-password", None)
        .await
        .unwrap();
    let plan = session
        .explain_redshift(
            "SELECT * FROM orders;",
            &["sales, west".into(), "public".into()],
        )
        .await
        .unwrap();
    assert_eq!(
        plan,
        ["XN Hash Join DS_BCAST_INNER", "  -> XN Seq Scan on orders"]
    );
    server.await.unwrap();
}
