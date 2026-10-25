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
        .pool_max_idle_per_host(pool_max_idle_per_host as usize);

    if let Some(timeout) = request_timeout {
        builder = builder.timeout(timeout);
    }

    if let Some(pem) = &draft.ca_certificate_pem {
        builder = builder.add_root_certificate(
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

    if let Some(forwarder) = forwarder {
        builder = forwarder.configure(builder)?;
    }

    Ok(builder)
}

pub(crate) async fn open_clickhouse_forwarder(
    draft: &ConnectionDraft,
    tunnel: Option<&crate::ssh::SshLease>,
    budget: Duration,
) -> Result<Option<crate::ssh::forward::Forwarder>, String> {
    let forwarder = match tunnel {
        Some(tunnel) => Some(
            tokio::time::timeout(
                budget,
                crate::ssh::forward::Forwarder::open(
                    tunnel.clone(),
                    &draft.host,
                    draft.port,
                    budget,
                ),
            )
            .await
            .map_err(|_| "The SSH connection timed out.")??,
        ),
        None => None,
    };
    Ok(forwarder)
}
