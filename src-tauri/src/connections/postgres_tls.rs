/// Keep native TLS certificate and hostname verification enabled, optionally
/// extending the platform trust roots with the connection's custom CA.
pub(crate) fn verified_connector(
    ca_certificate_pem: Option<&str>,
) -> Result<native_tls::TlsConnector, String> {
    let mut builder = native_tls::TlsConnector::builder();
    if let Some(pem) = ca_certificate_pem {
        builder.add_root_certificate(
            native_tls::Certificate::from_pem(pem.as_bytes())
                .map_err(|_| "Invalid CA certificate.")?,
        );
    }
    builder
        .build()
        .map_err(|_| "Could not initialize verified TLS.".into())
}
