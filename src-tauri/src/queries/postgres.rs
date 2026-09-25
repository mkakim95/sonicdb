use super::model::{Activity, Affinity, ExecutionSummary, QueryControl, QueryStatus, Transaction};
use crate::connections::model::{ConnectionDraft, TlsMode};
use crate::connections::postgres_tls::verified_connector;
use futures_util::StreamExt;
use std::{
    net::SocketAddr,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio_postgres::{Client, Config, SimpleQueryMessage};
mod transaction;
mod transport;
use transport::{CancelStream, CancelTls, Observed, ObservedTls, Observer, Stream};
#[cfg(test)]
const MAX_ROWS: u64 = 100_000;
const MAX_BYTES: usize = 64 * 1024 * 1024;
const RECOVERY: Duration = Duration::from_secs(5);

/// How a second connection to the same server is reached. Cancellation needs
/// one, and it must not depend on anything the query's own connection holds.
enum Route {
    // The address the first connection actually resolved to, so a cancellation
    // cannot land on a different host behind the same name.
    Direct(SocketAddr),
    Tunnel {
        session: crate::ssh::SshLease,
        host: String,
        port: u16,
    },
}
impl Route {
    async fn open(&self) -> Result<Stream, String> {
        match self {
            Route::Direct(peer) => tokio::net::TcpStream::connect(peer)
                .await
                .map(Stream::Tcp)
                .map_err(|_| "Could not connect to PostgreSQL.".into()),
            // A second channel on the session that is already open: independent
            // of the query's channel, and without a bastion login at the worst
            // possible moment.
            Route::Tunnel {
                session,
                host,
                port,
            } => session.open(host, *port).await.map(Stream::Tunnel),
        }
    }
}

pub struct PostgresSession {
    client: Client,
    task: tokio::task::JoinHandle<Result<(), tokio_postgres::Error>>,
    observer: Arc<Mutex<Observer>>,
    token: tokio_postgres::CancelToken,
    route: Route,
    host: String,
    tls: Option<native_tls::TlsConnector>,
    timeout: Duration,
}
impl Drop for PostgresSession {
    fn drop(&mut self) {
        self.task.abort();
    }
}
impl PostgresSession {
    pub async fn connect(
        draft: &ConnectionDraft,
        password: &str,
        tunnel: Option<crate::ssh::SshLease>,
    ) -> Result<Self, String> {
        draft.validate()?;
        if draft.ssh.is_some() && tunnel.is_none() {
            return Err("This connection requires an SSH tunnel that was not opened.".into());
        }
        let mut config = Config::new();
        config
            .user(&draft.username)
            .password(password)
            .dbname(&draft.database)
            .application_name("SonicDB")
            .options(format!(
                "-c statement_timeout={}",
                draft.query_timeout_seconds * 1000
            ));
        let observer = Arc::new(Mutex::new(Observer::default()));
        let tls = if draft.tls_mode == TlsMode::VerifyFull {
            config.ssl_mode(tokio_postgres::config::SslMode::Require);
            Some(verified_connector(draft.ca_certificate_pem.as_deref())?)
        } else {
            config.ssl_mode(tokio_postgres::config::SslMode::Disable);
            None
        };
        let operation = async {
            let (socket, route) = match &tunnel {
                Some(session) => (
                    Stream::Tunnel(session.open(&draft.host, draft.port).await?),
                    Route::Tunnel {
                        session: session.clone(),
                        host: draft.host.clone(),
                        port: draft.port,
                    },
                ),
                None => {
                    let socket = tokio::net::TcpStream::connect((draft.host.as_str(), draft.port))
                        .await
                        .map_err(|_| "Could not connect to PostgreSQL.")?;
                    let peer = socket
                        .peer_addr()
                        .map_err(|_| "Could not identify PostgreSQL connection.")?;
                    (Stream::Tcp(socket), Route::Direct(peer))
                }
            };
            let (client, task) = if let Some(tls) = tls.clone() {
                let connector = ObservedTls {
                    connector: postgres_native_tls::TlsConnector::new(tls, &draft.host),
                    observer: observer.clone(),
                };
                let (client, connection) = config
                    .connect_raw(socket, connector)
                    .await
                    .map_err(safe_error)?;
                (
                    client,
                    tokio::spawn(async move {
                        let mut connection = connection;
                        // The driver's Future logs server notices. Poll explicitly so
                        // query/server content remains only in the bounded observer.
                        while let Some(message) =
                            futures_util::future::poll_fn(|cx| connection.poll_message(cx)).await
                        {
                            message?;
                        }
                        Ok::<_, tokio_postgres::Error>(())
                    }),
                )
            } else {
                let socket = Observed {
                    inner: socket,
                    observer: observer.clone(),
                };
                let (client, connection) = config
                    .connect_raw(socket, tokio_postgres::NoTls)
                    .await
                    .map_err(safe_error)?;
                (
                    client,
                    tokio::spawn(async move {
                        let mut connection = connection;
                        // The driver's Future logs server notices. Poll explicitly so
                        // query/server content remains only in the bounded observer.
                        while let Some(message) =
                            futures_util::future::poll_fn(|cx| connection.poll_message(cx)).await
                        {
                            message?;
                        }
                        Ok::<_, tokio_postgres::Error>(())
                    }),
                )
            };
            Ok::<_, String>(Self {
                token: client.cancel_token(),
                client,
                task,
                observer,
                route,
                host: draft.host.clone(),
                tls,
                timeout: Duration::from_secs(draft.query_timeout_seconds),
            })
        };
        tokio::time::timeout(
            Duration::from_secs(draft.connect_timeout_seconds),
            operation,
        )
        .await
        .map_err(|_| "PostgreSQL connection timed out.".to_string())?
    }

    async fn cancel(&self) -> Result<(), String> {
        let socket = self
            .route
            .open()
            .await
            .map_err(|_| "Cancellation connection failed.")?;
        if let Some(tls) = self.tls.clone() {
            self.token
                .cancel_query_raw(
                    socket,
                    CancelTls(postgres_native_tls::TlsConnector::new(tls, &self.host)),
                )
                .await
                .map_err(safe_error)
        } else {
            self.token
                .cancel_query_raw(CancelStream(socket), tokio_postgres::NoTls)
                .await
                .map_err(safe_error)
        }
    }

    pub async fn execute(&mut self, sql: &str, control: Arc<QueryControl>) -> ExecutionSummary {
        control.activity(Activity::Running);
        let mut rows = 0;
        let initial_sequence = self.observer.lock().unwrap().sequence;
        let table_read = control.table_read.lock().unwrap().clone();
        {
            let previous_start = control.state.lock().unwrap().transaction_started_at;
            let mut observer = self.observer.lock().unwrap();
            observer.transaction_started_at = previous_start;
            observer.submission_started_at = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as u64;
            observer.rollback_hints = transaction::rollback_hints(sql);
            observer.descriptions.clear();
            observer.messages = Default::default();
            observer.oversized = false;
            observer.committed = false;
        }
        let operation = async {
            // The catalog check is part of this query's timeout and
            // cancellation window. A view or foreign table stays readable,
            // but cannot publish a heap version for editing.
            let versioned = if let Some(read) = &table_read {
                self.client.query_opt(
                    "SELECT c.relkind::text FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = $2",
                    &[&read.namespace, &read.relation],
                ).await.ok().flatten().and_then(|row| row.try_get::<_, String>(0).ok())
                    .is_some_and(|kind| kind == "r" || kind == "p")
            } else {
                false
            };
            if table_read.is_some() {
                let mut observer = self.observer.lock().unwrap();
                observer.descriptions.clear();
                observer.messages = Default::default();
            }
            // Reused for every row: a cell is copied once, into its stored row.
            let mut built = super::results::RowBuilder::default();
            let submitted_sql = if versioned {
                &table_read.as_ref().unwrap().internal_sql
            } else {
                sql
            };
            let stream = self
                .client
                .simple_query_raw(submitted_sql)
                .await
                .map_err(execution_error)?;
            futures_util::pin_mut!(stream);
            let mut set_index = 0;
            let mut versioned_set = false;
            while let Some(message) = stream.next().await {
                match message.map_err(execution_error)? {
                    SimpleQueryMessage::RowDescription(_) => {
                        let mut columns = self
                            .observer
                            .lock()
                            .unwrap()
                            .descriptions
                            .pop_front()
                            .ok_or_else(|| PostgresFailure {
                                status: QueryStatus::Failed,
                                message: "PostgreSQL native metadata was not available.".into(),
                            })?;
                        versioned_set = versioned && set_index == 0;
                        if versioned_set {
                            if columns.len() < 3
                                || columns[columns.len() - 3..]
                                    .iter()
                                    .map(|column| column.name.as_str())
                                    .collect::<Vec<_>>()
                                    != table_read
                                        .as_ref()
                                        .unwrap()
                                        .version_columns
                                        .iter()
                                        .map(String::as_str)
                                        .collect::<Vec<_>>()
                            {
                                return Err(PostgresFailure {
                                    status: QueryStatus::Failed,
                                    message: "Open Data row version metadata was unavailable."
                                        .into(),
                                });
                            }
                            columns.truncate(columns.len() - 3);
                        }
                        let stored = if versioned_set {
                            control.table_columns(columns, &table_read.as_ref().unwrap().node_id)
                        } else {
                            control.columns(columns)
                        };
                        set_index += 1;
                        if !stored {
                            return Ok(QueryStatus::Truncated);
                        }
                    }
                    SimpleQueryMessage::Row(row) => {
                        rows += 1;
                        built.clear();
                        let visible = row.len() - if versioned_set { 3 } else { 0 };
                        for column in 0..visible {
                            match row.try_get(column).map_err(execution_error)? {
                                None => built.null(),
                                Some(value) => built.text(value),
                            }
                        }
                        let version = if versioned_set {
                            match (
                                row.try_get(visible),
                                row.try_get(visible + 1),
                                row.try_get(visible + 2),
                            ) {
                                (Ok(Some(table_oid)), Ok(Some(xmin)), Ok(Some(ctid))) => {
                                    Some(super::results::RowVersion {
                                        table_oid: table_oid.into(),
                                        xmin: xmin.into(),
                                        ctid: ctid.into(),
                                    })
                                }
                                _ => None,
                            }
                        } else {
                            None
                        };
                        if !(if versioned_set {
                            control.table_row(&built, version)
                        } else {
                            control.row(&built)
                        }) {
                            return Ok(QueryStatus::Truncated);
                        }
                        if control.row_limit() {
                            control.limit("Automatic row limit reached.");
                            return Ok(QueryStatus::Truncated);
                        }
                    }
                    _ => {}
                }
            }
            Ok::<_, PostgresFailure>(QueryStatus::Completed)
        };
        let (mut status, mut message, stopped) = tokio::select! {
            biased;
            _ = control.cancelled() => (QueryStatus::Cancelled, "Cancellation requested; the query may have completed before cancellation.".to_string(), true),
            result = tokio::time::timeout(self.timeout, operation) => match result {
                Err(_) => (QueryStatus::TimedOut, "Query timeout reached; cancellation requested. The query may have completed before cancellation.".to_string(), true),
                Ok(Err(error)) => (error.status, error.message, false),
                Ok(Ok(QueryStatus::Truncated)) => (QueryStatus::Truncated, "Result truncated at the retained row/decoded-memory limit.".to_string(), true),
                Ok(Ok(_)) => (QueryStatus::Completed, "Query completed.".to_string(), false),
            }
        };
        // Dropping the response stream lets the driver discard remaining frames.
        // An empty simple-query fence proves that it processed ReadyForQuery,
        // including after an ErrorResponse (which ends the public stream early).
        let reusable = if status == QueryStatus::Completed {
            !self.client.is_closed() && self.observer.lock().unwrap().sequence > initial_sequence
        } else {
            let recovery = async {
                if stopped {
                    control.activity(Activity::Cancelling);
                    self.cancel().await?;
                }
                control.activity(Activity::Draining);
                self.client.batch_execute("").await.map_err(safe_error)?;
                Ok::<_, String>(())
            };
            matches!(tokio::time::timeout(RECOVERY, recovery).await, Ok(Ok(())))
                && !self.client.is_closed()
        };
        if self.observer.lock().unwrap().oversized {
            status = QueryStatus::Truncated;
        }
        if reusable {
            let observer = self.observer.lock().unwrap();
            if let Some(transaction) = observer.transaction {
                control.postgres_state(
                    transaction,
                    Affinity::Unknown,
                    observer.transaction_started_at,
                );
            }
        } else {
            self.task.abort();
            message.push_str(" Session state was lost; disconnect explicitly before reconnecting.");
        }
        // Read from the SQL connection itself: SET [LOCAL] search_path in this
        // tab may differ from the role's metadata connection. A failed block
        // cannot answer until it is rolled back, so retain the last good path.
        if reusable && control.state.lock().unwrap().transaction != Transaction::Failed {
            if let Ok(Ok(row)) = tokio::time::timeout(
                Duration::from_secs(3),
                self.client
                    .query_one("SELECT pg_catalog.current_schemas(false)", &[]),
            )
            .await
            {
                control.state.lock().unwrap().search_path = Some(row.get(0));
            }
        }
        *control.messages.lock().unwrap() =
            std::mem::take(&mut self.observer.lock().unwrap().messages);
        ExecutionSummary {
            status,
            rows_seen: rows,
            message,
            reusable,
            committed: self.observer.lock().unwrap().committed,
        }
    }
}
struct PostgresFailure {
    status: QueryStatus,
    message: String,
}
fn execution_error(error: tokio_postgres::Error) -> PostgresFailure {
    let status = if error.code().is_some_and(|code| code.code() == "57014") {
        // 57014 covers both timeout and external cancellation. PostgreSQL has
        // no timeout-specific SQLSTATE; do not call every server cancel a timeout.
        if error
            .as_db_error()
            .is_some_and(|db| db.message() == "canceling statement due to statement timeout")
        {
            QueryStatus::TimedOut
        } else {
            QueryStatus::Cancelled
        }
    } else {
        QueryStatus::Failed
    };
    let message = match status {
        QueryStatus::TimedOut => "PostgreSQL statement timeout reached.".into(),
        QueryStatus::Cancelled => "PostgreSQL stopped the query (SQLSTATE 57014): cancellation or statement timeout; the server message could not distinguish them.".into(),
        _ => safe_error(error),
    };
    PostgresFailure { status, message }
}
fn safe_error(error: tokio_postgres::Error) -> String {
    match error.code() {
        Some(code) => format!(
            "PostgreSQL rejected the operation (SQLSTATE {}).",
            code.code()
        ),
        None => {
            "PostgreSQL operation failed. Check the connection, TLS and server settings.".into()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn observer_fragmented_ready_statuses() {
        let mut observer = Observer::default();
        for (byte, expected) in [
            (b'I', Transaction::None),
            (b'T', Transaction::Active),
            (b'E', Transaction::Failed),
        ] {
            for part in [b'Z', 0, 0, 0, 5, byte] {
                observer.feed(&[part]).unwrap();
            }
            assert_eq!(observer.transaction, Some(expected));
        }
        assert_eq!(observer.sequence, 3);
    }
    #[test]
    fn observer_skips_payload_without_treating_embedded_z_as_status() {
        let mut observer = Observer::default();
        observer.feed(&[b'D', 0, 0, 0, 10]).unwrap();
        observer.feed(&[b'Z', 0, 0, 0, 5, b'T']).unwrap();
        assert_eq!(observer.sequence, 0);
        observer.feed(&[b'Z', 0, 0, 0, 5, b'I']).unwrap();
        assert_eq!(observer.transaction, Some(Transaction::None));
        assert!(std::mem::size_of::<Observer>() < 256);
    }
    #[test]
    fn observer_rejects_invalid_and_unbounded_frames() {
        for bytes in [
            &[b'D', 0, 0, 0, 3][..],
            &[b'T', 0, 0, 0, 3],
            &[b'Z', 0, 0, 0, 6],
            &[b'Z', 0, 0, 0, 5, b'X'],
            &[b'D', 0x7f, 0xff, 0xff, 0xff],
        ] {
            assert!(Observer::default().feed(bytes).is_err());
        }
    }
}

#[cfg(test)]
mod live_tests;
