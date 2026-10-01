const MAX_CA_BUNDLE_BYTES: usize = 256 * 1024;
const INVALID_CA_BUNDLE: &str = "Enter a valid PEM CA certificate or bundle (up to 256 KiB).";

/// RDS bundles contain several region/algorithm roots. Parse every certificate
/// consistently for profile validation and connections, and reject partial input.
pub(super) fn ca_certificates(pem: &str) -> Result<Vec<native_tls::Certificate>, String> {
    if pem.len() > MAX_CA_BUNDLE_BYTES {
        return Err(INVALID_CA_BUNDLE.into());
    }
    let count = pem.matches("-----BEGIN CERTIFICATE-----").count();
    if count == 0 || count != pem.matches("-----END CERTIFICATE-----").count() {
        return Err(INVALID_CA_BUNDLE.into());
    }
    let certificates =
        native_tls::Certificate::stack_from_pem(pem.as_bytes()).map_err(|_| INVALID_CA_BUNDLE)?;
    if certificates.len() != count {
        return Err(INVALID_CA_BUNDLE.into());
    }
    Ok(certificates)
}

/// Keep native TLS certificate and hostname verification enabled, optionally
/// extending the platform trust roots with all of the connection's custom CAs.
pub(crate) fn verified_connector(
    ca_certificate_pem: Option<&str>,
) -> Result<native_tls::TlsConnector, String> {
    let mut builder = native_tls::TlsConnector::builder();
    if let Some(pem) = ca_certificate_pem {
        for certificate in ca_certificates(pem)? {
            builder.add_root_certificate(certificate);
        }
    }
    builder
        .build()
        .map_err(|_| "Could not initialize verified TLS.".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    const LOCALHOST_CA: &str = include_str!("../../tests/fixtures/tls/localhost-cert.pem");
    const UNRELATED_CA: &str = include_str!("../../tests/fixtures/tls/unrelated-cert.pem");
    const LOCALHOST_KEY: &[u8] = include_bytes!("../../tests/fixtures/tls/localhost-key.pem");

    fn handshake(pem: Option<&str>, hostname: &str) -> bool {
        use std::io::{Read, Write};
        use std::net::{TcpListener, TcpStream};
        use std::time::Duration;

        let connector = verified_connector(pem).unwrap();
        let identity =
            native_tls::Identity::from_pkcs8(LOCALHOST_CA.as_bytes(), LOCALHOST_KEY).unwrap();
        let acceptor = native_tls::TlsAcceptor::new(identity).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            stream
                .set_write_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            if let Ok(mut tls) = acceptor.accept(stream) {
                let _ = tls.write_all(b"ok");
            }
        });
        let stream = TcpStream::connect_timeout(&address, Duration::from_secs(5)).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        stream
            .set_write_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let accepted = connector.connect(hostname, stream).is_ok_and(|mut tls| {
            let mut message = [0; 2];
            tls.read_exact(&mut message).is_ok() && message == *b"ok"
        });
        server.join().unwrap();
        accepted
    }

    #[test]
    fn a_bundle_trusts_the_matching_root_in_either_position() {
        for pem in [
            format!("{UNRELATED_CA}{LOCALHOST_CA}"),
            format!("{LOCALHOST_CA}{UNRELATED_CA}"),
        ] {
            assert!(handshake(Some(&pem), "localhost"));
        }
    }

    #[test]
    fn single_roots_still_work_and_tls_rejects_untrusted_roots_and_wrong_hostnames() {
        assert!(handshake(Some(LOCALHOST_CA), "localhost"));
        assert!(!handshake(Some(UNRELATED_CA), "localhost"));
        assert!(!handshake(None, "localhost"));
        assert!(!handshake(Some(LOCALHOST_CA), "wrong.example.test"));
    }

    #[test]
    fn empty_garbage_and_malformed_bundles_are_rejected() {
        for pem in [
            String::new(),
            "not a certificate".into(),
            "-----BEGIN CERTIFICATE-----\ninvalid\n-----END CERTIFICATE-----".into(),
            format!(
                "{LOCALHOST_CA}-----BEGIN CERTIFICATE-----\ninvalid\n-----END CERTIFICATE-----"
            ),
            format!("{LOCALHOST_CA}-----BEGIN CERTIFICATE-----\ntruncated"),
        ] {
            assert!(verified_connector(Some(&pem)).is_err());
        }
    }

    #[test]
    fn bundle_parsing_is_bounded_and_keeps_every_root() {
        assert_eq!(ca_certificates(LOCALHOST_CA).unwrap().len(), 1);
        assert_eq!(
            ca_certificates(&format!("{LOCALHOST_CA}{UNRELATED_CA}"))
                .unwrap()
                .len(),
            2
        );
        let large = LOCALHOST_CA.repeat(64);
        assert!(large.len() > 65536);
        assert_eq!(ca_certificates(&large).unwrap().len(), 64);
        let at_limit = format!(
            "{LOCALHOST_CA}{}",
            "\n".repeat(MAX_CA_BUNDLE_BYTES - LOCALHOST_CA.len())
        );
        assert_eq!(ca_certificates(&at_limit).unwrap().len(), 1);
        assert!(ca_certificates(&format!("{at_limit}\n")).is_err());
    }
}
