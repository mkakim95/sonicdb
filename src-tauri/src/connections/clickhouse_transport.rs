use crate::connections::model::ConnectionDraft;
use std::time::Duration;

fn format_clickhouse_host(host: &str) -> String {
    if host.parse::<std::net::Ipv6Addr>().is_ok() {
        format!("[{host}]")
    } else {
        host.to_string()
    }
}

pub(crate) fn clickhouse_url(
    draft: &ConnectionDraft,
    database: &str,
    query_id: &str,
) -> Result<reqwest::Url, String> {
    let scheme = if !draft.tls_mode.encrypts() {
        "http"
    } else {
        "https"
    };
    let mut url = reqwest::Url::parse(&format!("{scheme}://localhost/")).unwrap();
    let host = format_clickhouse_host(&draft.host);
    url.set_host(Some(&host))
        .map_err(|_| "Invalid ClickHouse host.")?;
    url.set_port(Some(draft.port))
        .map_err(|_| "Invalid ClickHouse port.")?;
    {
        let mut pairs = url.query_pairs_mut();
        // An empty name asks for no `database` parameter at all: it applies to
        // the one query it arrives with and never reaches a session, so a
        // caller that keeps its database in the session must be able to leave
        // it out rather than re-send it with every request.
        if !database.is_empty() {
            pairs.append_pair("database", database);
        }
        pairs.append_pair("query_id", query_id);
    }
    Ok(url)
}

pub(crate) fn clickhouse_client(
    draft: &ConnectionDraft,
    forwarder: Option<&crate::ssh::forward::Forwarder>,
    connect_timeout: Duration,
    request_timeout: Option<Duration>,
    pool_max_idle_per_host: u32,
) -> Result<reqwest::ClientBuilder, String> {
    let mut builder = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(connect_timeout)
        // Same probe schedule as PostgreSQL sockets: idle pooled HTTP
        // connections survive NAT and load-balancer idle timeouts.
        .tcp_keepalive(Duration::from_secs(60))
        .pool_max_idle_per_host(pool_max_idle_per_host as usize);

    if let Some(timeout) = request_timeout {
        builder = builder.timeout(timeout);
    }

    if let Some(pem) = &draft.ca_certificate_pem {
        builder = builder.tls_built_in_root_certs(false).add_root_certificate(
            reqwest::Certificate::from_pem(pem.as_bytes())
                .map_err(|_| "Invalid CA certificate.")?,
        );
    }

    match draft.tls_mode {
        crate::connections::model::TlsMode::VerifyCa => {
            builder = builder.danger_accept_invalid_hostnames(true)
        }
        crate::connections::model::TlsMode::Require => {
            builder = builder
                .danger_accept_invalid_certs(true)
                .danger_accept_invalid_hostnames(true)
        }
        _ => {}
    }

    if let Some(id) = super::client_identity::read(draft)? {
        builder = builder.identity(
            reqwest::Identity::from_pkcs8_pem(&id.certificate, &id.key).map_err(|_| {
                "The client certificate and key do not match or could not be loaded."
            })?,
        );
    }
    if draft.client_certificate_auth {
        let mut headers = reqwest::header::HeaderMap::new();
        headers.insert(
            "X-ClickHouse-SSL-Certificate-Auth",
            reqwest::header::HeaderValue::from_static("on"),
        );
        builder = builder.default_headers(headers);
    }

    if let Some(forwarder) = forwarder {
        builder = forwarder.configure(builder)?;
    }

    Ok(builder)
}

pub(crate) async fn build_clickhouse_client(
    draft: &ConnectionDraft,
    forwarder: Option<std::sync::Arc<crate::ssh::forward::Forwarder>>,
    request_timeout: Option<Duration>,
) -> Result<reqwest::Client, String> {
    let draft = draft.clone();
    tauri::async_runtime::spawn_blocking(move || {
        clickhouse_client(
            &draft,
            forwarder.as_deref(),
            Duration::from_secs(draft.connect_timeout_seconds),
            request_timeout,
            1,
        )?
        .build()
        .map_err(|_| "Could not initialize verified HTTP transport.".into())
    })
    .await
    .map_err(|_| "Could not initialize verified HTTP transport.")?
}

pub(crate) async fn open_clickhouse_forwarder(
    draft: &ConnectionDraft,
    tunnel: Option<&crate::ssh::SshLease>,
    budget: Duration,
) -> Result<Option<crate::ssh::forward::Forwarder>, String> {
    use crate::ssh::forward::{Forwarder, Upstream};
    let (upstream, timed_out) = match tunnel {
        Some(tunnel) => (
            Upstream::Ssh(tunnel.clone()),
            "The SSH connection timed out.",
        ),
        // HTTP keeps the original URL and TLS name; the local SOCKS hop hands
        // every request to the profile's shared kubectl port-forward.
        None if draft.kube.is_some() => (
            Upstream::Kube(crate::kube::lease(draft).await?),
            "The Kubernetes port-forward timed out.",
        ),
        None => return Ok(None),
    };
    let forwarder = tokio::time::timeout(
        budget,
        Forwarder::open(upstream, &draft.host, draft.port, budget),
    )
    .await
    .map_err(|_| timed_out)??;
    Ok(Some(forwarder))
}

/// Certificate login replaces the password header; a transport identity alone does not.
pub(crate) fn authenticate(
    request: reqwest::RequestBuilder,
    draft: &ConnectionDraft,
    password: &str,
) -> reqwest::RequestBuilder {
    let request = request.header("X-ClickHouse-User", &draft.username);
    if draft.client_certificate_auth {
        request.header("X-ClickHouse-SSL-Certificate-Auth", "on")
    } else {
        request.header("X-ClickHouse-Key", password)
    }
}

/// Shared across editor, metadata, diagnostics, cancellation and exports.
pub(crate) trait RequestAuth {
    fn sonicdb_auth(self, draft: &ConnectionDraft, password: &str) -> Self;
}
impl RequestAuth for reqwest::RequestBuilder {
    fn sonicdb_auth(self, draft: &ConnectionDraft, password: &str) -> Self {
        authenticate(self, draft, password)
    }
}

#[cfg(test)]
mod identity_auth_tests {
    use super::*;
    #[test]
    fn certificate_login_uses_the_certificate_header_and_never_the_password() {
        let mut draft = super::super::model::example();
        draft.engine = super::super::model::Engine::ClickHouse;
        draft.client_certificate_auth = true;
        let request = reqwest::Client::new()
            .post("https://localhost/")
            .sonicdb_auth(&draft, "private-password")
            .build()
            .unwrap();
        assert_eq!(request.headers()["X-ClickHouse-SSL-Certificate-Auth"], "on");
        assert!(!request.headers().contains_key("X-ClickHouse-Key"));
        draft.client_certificate_auth = false;
        let request = reqwest::Client::new()
            .post("https://localhost/")
            .sonicdb_auth(&draft, "private-password")
            .build()
            .unwrap();
        assert_eq!(request.headers()["X-ClickHouse-Key"], "private-password");
        assert!(!request
            .headers()
            .contains_key("X-ClickHouse-SSL-Certificate-Auth"));
    }
}
