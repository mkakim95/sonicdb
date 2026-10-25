//! PostgreSQL startup over a channel; the database still owns TLS identity.
use crate::connections::model::ConnectionDraft;
use crate::connections::postgres_tls::connector;
use tokio_postgres::{Client, Config};

pub async fn connect(
    mut config: Config,
    draft: &ConnectionDraft,
    tunnel: &super::SshLease,
) -> Result<
    (
        Client,
        tokio::task::JoinHandle<Result<(), tokio_postgres::Error>>,
    ),
    String,
> {
    let stream = tunnel.open(&draft.host, draft.port).await?;
    let failed = |_| {
        "Could not connect to PostgreSQL through SSH. Check database credentials, permissions and TLS settings.".to_string()
    };
    if let Some(tls) = connector(
        &draft.tls_mode,
        draft.ca_certificate_pem.as_deref(),
        crate::connections::client_identity::read(draft)?.as_ref(),
    )? {
        config.ssl_mode(tokio_postgres::config::SslMode::Require);

        let (client, connection) = config
            .connect_raw(
                stream,
                postgres_native_tls::TlsConnector::new(tls, &draft.host),
            )
            .await
            .map_err(failed)?;
        Ok((client, tokio::spawn(connection)))
    } else {
        config.ssl_mode(tokio_postgres::config::SslMode::Disable);
        let (client, connection) = config
            .connect_raw(stream, tokio_postgres::NoTls)
            .await
            .map_err(failed)?;
        Ok((client, tokio::spawn(connection)))
    }
}
