//! A PostgreSQL-wire stream keeps the remote hostname for TLS on every route.
pub(crate) use super::redshift_password::{Connector as RedshiftTls, RedshiftPassword};
use super::{
    model::{ConnectionDraft, Engine},
    postgres_tls,
};
use crate::aws::ConnectError;
use futures_util::{pin_mut, StreamExt};
use std::{
    io,
    net::SocketAddr,
    pin::Pin,
    task::{Context, Poll},
    time::Duration,
};
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio_postgres::{Client, Config};

pub(crate) enum Stream {
    Tcp(tokio::net::TcpStream),
    Tunnel(russh::ChannelStream<russh::client::Msg>),
}
macro_rules! route {
    ($self:ident, $inner:ident, $call:expr) => {
        match &mut *$self {
            Stream::Tcp($inner) => $call,
            Stream::Tunnel($inner) => $call,
        }
    };
}
impl AsyncRead for Stream {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        route!(self, inner, Pin::new(inner).poll_read(cx, buf))
    }
}
impl AsyncWrite for Stream {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        route!(self, inner, Pin::new(inner).poll_write(cx, buf))
    }
    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        route!(self, inner, Pin::new(inner).poll_flush(cx))
    }
    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        route!(self, inner, Pin::new(inner).poll_shutdown(cx))
    }
}

pub(crate) enum Route {
    Direct(SocketAddr),
    Ssh(crate::ssh::SshLease, String, u16),
    Ssm(crate::ssm::SsmLease),
    Kube(crate::kube::KubeLease),
}

impl Route {
    pub(crate) async fn open(&self) -> Result<Stream, String> {
        match self {
            Self::Direct(peer) => tokio::net::TcpStream::connect(peer)
                .await
                .map(Stream::Tcp)
                .map_err(|_| "Could not reach the database.".into()),
            Self::Ssh(lease, host, port) => lease.open(host, *port).await.map(Stream::Tunnel),
            Self::Ssm(lease) => lease.open().await.map(Stream::Tcp),
            Self::Kube(lease) => lease.open().await.map(Stream::Tcp),
        }
    }
}

pub(crate) async fn open(
    draft: &ConnectionDraft,
    ssh: Option<&crate::ssh::SshLease>,
) -> Result<(Stream, Route), String> {
    if let Some(ssh) = ssh {
        let route = Route::Ssh(ssh.clone(), draft.host.clone(), draft.port);
        return Ok((route.open().await?, route));
    }
    if draft.ssh.is_some() {
        return Err("The SSH tunnel was not opened.".into());
    }
    if draft.ssm.is_some() {
        let route = Route::Ssm(crate::ssm::lease(draft).await?);
        return Ok((route.open().await?, route));
    }
    if draft.kube.is_some() {
        let route = Route::Kube(crate::kube::lease(draft).await?);
        return Ok((route.open().await?, route));
    }
    let stream = tokio::net::TcpStream::connect((draft.host.as_str(), draft.port))
        .await
        .map_err(|_| "Could not reach the database. Check the host, port and network.")?;
    let peer = stream
        .peer_addr()
        .map_err(|_| "Could not identify the database connection.")?;
    Ok((Stream::Tcp(stream), Route::Direct(peer)))
}

pub(crate) fn config(
    draft: &ConnectionDraft,
    app_name: &str,
    timeout: Duration,
    read_only: bool,
    tls: bool,
) -> Config {
    let mut config = Config::new();
    config
        .dbname(&draft.database)
        .application_name(app_name)
        .ssl_mode(if tls {
            tokio_postgres::config::SslMode::Require
        } else {
            tokio_postgres::config::SslMode::Disable
        });
    if draft.engine == Engine::PostgreSql {
        let mut options = format!("-c statement_timeout={}", timeout.as_millis());
        if read_only {
            options.push_str(" -c default_transaction_read_only=on");
        }
        config.options(options);
    }
    config
}

pub(crate) async fn setup(
    client: &Client,
    engine: &Engine,
    timeout: Duration,
    read_only: bool,
) -> Result<(), tokio_postgres::Error> {
    if *engine == Engine::Redshift {
        client
            .simple_query(&format!("SET statement_timeout TO {}", timeout.as_millis()))
            .await?;
        if read_only {
            let setup = client
                .simple_query_raw("SET default_transaction_read_only TO on")
                .await?;
            pin_mut!(setup);
            // Redshift deployments without this GUC still use the SQL gate.
            // Read through ReadyForQuery even when the server rejects SET.
            while let Some(message) = setup.next().await {
                if let Err(error) = message {
                    if !matches!(
                        error.code().map(|c| c.code()),
                        Some("42704" | "0A000" | "42601")
                    ) {
                        return Err(error);
                    }
                }
            }
        }
    }
    Ok(())
}

pub(crate) struct Task(pub tokio::task::JoinHandle<Result<(), tokio_postgres::Error>>);
impl Drop for Task {
    fn drop(&mut self) {
        self.0.abort();
    }
}

pub(crate) async fn connect_catalog(
    draft: &ConnectionDraft,
    password: &str,
    tunnel: Option<&crate::ssh::SshLease>,
    app_name: &str,
    timeout: Duration,
) -> Result<(Client, Task, Route), String> {
    let tls = postgres_tls::build_connector(draft).await?;
    let template = config(draft, app_name, timeout, true, tls.is_some());
    crate::aws::authenticate(draft, password, |auth| {
        let mut config = template.clone();
        config.user(&auth.user).password(auth.password.as_bytes());
        let password = (draft.engine == Engine::Redshift).then_some(auth.password);
        let tls = tls.clone();
        async move {
            let (socket, route) = open(draft, tunnel).await?;
            let (client, task) = if let Some(tls) = tls {
                let (client, connection) = config
                    .connect_raw(
                        socket,
                        RedshiftTls {
                            inner: postgres_native_tls::TlsConnector::new(tls, &draft.host),
                            password,
                        },
                    )
                    .await?;
                (client, Task(tokio::spawn(connection)))
            } else {
                let (client, connection) = config
                    .connect_raw(
                        RedshiftPassword::new(socket, password),
                        tokio_postgres::NoTls,
                    )
                    .await?;
                (client, Task(tokio::spawn(connection)))
            };
            setup(&client, &draft.engine, timeout, true).await?;
            Ok::<_, ConnectError>((client, task, route))
        }
    })
    .await
}

pub(crate) async fn redshift_search_path(
    client: &Client,
) -> Result<Vec<String>, tokio_postgres::Error> {
    let current = client.simple_query("SELECT current_user").await?;
    let user = first_value(&current).unwrap_or_default();
    let response = client.simple_query("SHOW search_path").await?;
    Ok(parse_search_path(
        first_value(&response).unwrap_or_default(),
        user,
    ))
}

fn first_value(rows: &[tokio_postgres::SimpleQueryMessage]) -> Option<&str> {
    rows.iter().find_map(|message| match message {
        tokio_postgres::SimpleQueryMessage::Row(row) => row.get(0),
        _ => None,
    })
}

fn parse_search_path(path: &str, user: &str) -> Vec<String> {
    let mut entries = Vec::new();
    let mut value = String::new();
    let mut chars = path.chars().peekable();
    let mut quoted = false;
    let mut quoted_name = false;
    while let Some(ch) = chars.next() {
        match ch {
            '"' if quoted && chars.peek() == Some(&'"') => {
                chars.next();
                value.push('"');
            }
            '"' => {
                quoted = !quoted;
                quoted_name = true;
            }
            ',' if !quoted => {
                let name = if quoted_name {
                    value.as_str()
                } else {
                    value.trim()
                };
                if !name.is_empty() {
                    entries.push(if name == "$user" { user } else { name }.to_owned());
                }
                value.clear();
                quoted_name = false;
            }
            ch if ch.is_whitespace() && !quoted => {}
            ch => value.push(ch),
        }
    }
    if !quoted && !value.is_empty() {
        entries.push(if value == "$user" {
            user.to_owned()
        } else {
            value
        });
    }
    entries
}

#[cfg(test)]
#[test]
fn redshift_search_path_preserves_quoted_identifiers() {
    assert_eq!(
        parse_search_path(r#""$user", "a,b", "a""b", public"#, "analyst"),
        ["analyst", "a,b", "a\"b", "public"]
    );
}
