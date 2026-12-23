use crate::connections::model::{ConnectionDraft, TlsMode};
use tokio_postgres::{config::SslMode, Client, Config};

mod redshift_catalog;
mod relations;
mod scale;
mod search;
mod tree;

// Dropping a JoinHandle alone would detach a running connection. This guard
// terminates it even if a catalog read times out or its future is dropped.
pub(in crate::metadata) struct ConnectionTask(
    tokio::task::JoinHandle<Result<(), tokio_postgres::Error>>,
);
impl Drop for ConnectionTask {
    fn drop(&mut self) {
        self.0.abort();
    }
}

fn live_draft() -> ConnectionDraft {
    let mut draft = crate::connections::model::example();
    draft.host = "127.0.0.1".into();
    draft.port = std::env::var("SONICDB_TEST_PG_PORT")
        .unwrap()
        .parse()
        .unwrap();
    draft.username = "sonicdb".into();
    draft.database = "sonicdb".into();
    draft.tls_mode = TlsMode::Disable;
    draft
}

/// Fixture DDL runs on its own connection: the catalog connection caps every
/// statement at the metadata budget, which building and dropping thousands
/// of tables exceeds, and the server refuses its writes: it is read-only.
pub(in crate::metadata) async fn fixture_client(
    draft: &ConnectionDraft,
) -> (Client, ConnectionTask) {
    let mut config = Config::new();
    config
        .host(&draft.host)
        .port(draft.port)
        .user(&draft.username)
        .password("sonicdb-test-only")
        .dbname(&draft.database)
        .application_name("SonicDB metadata fixture")
        .ssl_mode(SslMode::Disable);
    let (client, connection) = config.connect(tokio_postgres::NoTls).await.unwrap();
    (client, ConnectionTask(tokio::spawn(connection)))
}
