use super::model::ConnectionDraft;
use crate::aws::model::AwsCaBundle;

const RDS_CA: &str = include_str!("../../certs/aws-rds-global-bundle.pem");
const REDSHIFT_CA: &str = include_str!("../../certs/aws-redshift-ca-bundle.pem");

pub(crate) async fn build_connector(
    draft: &ConnectionDraft,
) -> Result<Option<native_tls::TlsConnector>, String> {
    let draft = draft.clone();
    tauri::async_runtime::spawn_blocking(move || connector_for(&draft))
        .await
        .map_err(|_| "Could not initialize the database TLS connector.")?
}

pub(crate) fn connector_for(
    draft: &ConnectionDraft,
) -> Result<Option<native_tls::TlsConnector>, String> {
    draft.validate_ssm_tls()?;
    let pem = match draft.aws_ca_bundle.unwrap_or_default() {
        AwsCaBundle::None => draft.ca_certificate_pem.as_deref(),
        AwsCaBundle::AwsRds => Some(RDS_CA),
        AwsCaBundle::AwsRedshift => Some(REDSHIFT_CA),
    };
    connector(
        &draft.tls_mode,
        pem,
        super::client_identity::read(draft)?.as_ref(),
    )
}

pub(super) const MAX_CA_BUNDLE_BYTES: usize = 512 * 1024;
pub(super) const INVALID_CA_BUNDLE: &str =
    "Enter a valid PEM CA certificate or bundle (up to 512 KiB).";

/// RDS bundles contain several region/algorithm roots. Parse every certificate
/// consistently for profile validation and connections, and reject partial input.
pub(super) fn ca_certificates(pem: &str) -> Result<Vec<native_tls::Certificate>, String> {
    if pem.len() > MAX_CA_BUNDLE_BYTES {
        return Err(INVALID_CA_BUNDLE.into());
    }
    let count = pem.matches("-----BEGIN CERTIFICATE-----").count();
    if count == 0
        || count != pem.matches("-----END CERTIFICATE-----").count()
        || pem.matches("-----BEGIN ").count() != count
    {
        return Err(INVALID_CA_BUNDLE.into());
    }
    let certificates =
        native_tls::Certificate::stack_from_pem(pem.as_bytes()).map_err(|_| INVALID_CA_BUNDLE)?;
    if certificates.len() != count {
        return Err(INVALID_CA_BUNDLE.into());
    }
    Ok(certificates)
}

#[cfg(test)]
fn verified_connector(ca: Option<&str>) -> Result<native_tls::TlsConnector, String> {
    connector(&super::model::TlsMode::VerifyFull, ca, None)
        .map(|tls| tls.expect("verified TLS has a connector"))
}

/// One TLS decision shared by queries, cancellation, metadata and probes.
pub(crate) fn connector(
    mode: &super::model::TlsMode,
    ca: Option<&str>,
    identity: Option<&super::client_identity::ClientIdentity>,
) -> Result<Option<native_tls::TlsConnector>, String> {
    use super::model::TlsMode;
    if *mode == TlsMode::Disable {
        return Ok(None);
    }
    let mut builder = native_tls::TlsConnector::builder();
    if *mode == TlsMode::Require {
        builder.danger_accept_invalid_certs(true);
    } else if let Some(pem) = ca {
        builder.disable_built_in_roots(true);
        for certificate in ca_certificates(pem)? {
            builder.add_root_certificate(certificate);
        }
    }
    builder.danger_accept_invalid_hostnames(*mode != TlsMode::VerifyFull);
    if let Some(id) = identity {
        builder.identity(
            native_tls::Identity::from_pkcs8(&id.certificate, &id.key).map_err(|_| {
                "The client certificate and key do not match or could not be loaded."
            })?,
        );
    }
    builder
        .build()
        .map(Some)
        .map_err(|_| "Could not initialize verified TLS.".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    // No server presents these. The localhost one is valid for ten years, which
    // macOS refuses for a TLS server, so handshakes use a certificate made per run.
    const LOCALHOST_CA: &str = include_str!("../../tests/fixtures/tls/localhost-cert.pem");
    const UNRELATED_CA: &str = include_str!("../../tests/fixtures/tls/unrelated-cert.pem");

    /// A self-signed localhost certificate and its key, made for one test run.
    /// macOS refuses a TLS server certificate valid for more than 825 days, and
    /// a committed short-lived one would expire in the repository.
    struct Localhost {
        _directory: tempfile::TempDir,
        certificate: String,
        key: Vec<u8>,
    }

    impl Localhost {
        fn generate() -> Self {
            let directory = tempfile::tempdir().unwrap();
            let certificate = directory.path().join("cert.pem");
            let key = directory.path().join("key.pem");
            let status = std::process::Command::new("openssl")
                .args([
                    "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2",
                ])
                .args(["-subj", "/CN=localhost"])
                .args(["-addext", "subjectAltName=DNS:localhost"])
                .args(["-addext", "basicConstraints=critical,CA:TRUE"])
                .args(["-addext", "extendedKeyUsage=serverAuth"])
                .arg("-keyout")
                .arg(&key)
                .arg("-out")
                .arg(&certificate)
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status()
                .expect("the openssl command generates the test certificate");
            assert!(
                status.success(),
                "openssl could not generate the test certificate"
            );
            Self {
                certificate: std::fs::read_to_string(&certificate).unwrap(),
                key: std::fs::read(&key).unwrap(),
                _directory: directory,
            }
        }
    }

    fn handshake(server: &Localhost, connector: native_tls::TlsConnector, hostname: &str) -> bool {
        use std::io::{Read, Write};
        use std::net::{TcpListener, TcpStream};
        use std::time::Duration;

        let identity =
            native_tls::Identity::from_pkcs8(server.certificate.as_bytes(), &server.key).unwrap();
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
        let server = Localhost::generate();
        let root = &server.certificate;
        for pem in [
            format!("{UNRELATED_CA}{root}"),
            format!("{root}{UNRELATED_CA}"),
        ] {
            assert!(handshake(
                &server,
                verified_connector(Some(&pem)).unwrap(),
                "localhost"
            ));
        }
    }

    #[test]
    fn single_roots_still_work_and_tls_rejects_untrusted_roots_and_wrong_hostnames() {
        let server = Localhost::generate();
        let root = server.certificate.as_str();
        assert!(handshake(
            &server,
            verified_connector(Some(root)).unwrap(),
            "localhost"
        ));
        assert!(!handshake(
            &server,
            verified_connector(Some(UNRELATED_CA)).unwrap(),
            "localhost"
        ));
        assert!(!handshake(
            &server,
            verified_connector(None).unwrap(),
            "localhost"
        ));
        assert!(!handshake(
            &server,
            verified_connector(Some(root)).unwrap(),
            "wrong.example.test"
        ));
    }

    #[tokio::test]
    async fn postgres_catalog_verifies_the_endpoint_hostname_over_loopback() {
        use crate::connections::{model::example, postgres_wire};
        use std::io::{Read, Write};
        use std::time::Duration;
        use tokio::net::TcpListener;

        let certificate = Localhost::generate();
        let identity =
            native_tls::Identity::from_pkcs8(certificate.certificate.as_bytes(), &certificate.key)
                .unwrap();
        let acceptor = native_tls::TlsAcceptor::new(identity).unwrap();
        for (hostname, success) in [("localhost", true), ("wrong.example.test", false)] {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let mut draft = serde_json::to_value(example()).unwrap();
            draft["host"] = "127.0.0.1".into();
            draft["port"] = listener.local_addr().unwrap().port().into();
            draft["endpointHostname"] = hostname.into();
            draft["caCertificatePem"] = certificate.certificate.clone().into();
            let draft = serde_json::from_value(draft).unwrap();
            let acceptor = acceptor.clone();
            let server = tokio::spawn(async move {
                let (socket, _) = tokio::time::timeout(Duration::from_secs(5), listener.accept())
                    .await
                    .unwrap()
                    .unwrap();
                let mut socket = socket.into_std().unwrap();
                tokio::task::spawn_blocking(move || {
                    socket.set_nonblocking(false).unwrap();
                    socket
                        .set_read_timeout(Some(Duration::from_secs(5)))
                        .unwrap();
                    let mut request = [0; 8];
                    socket.read_exact(&mut request).unwrap();
                    assert_eq!(request, [0, 0, 0, 8, 4, 210, 22, 47]);
                    socket.write_all(b"S").unwrap();
                    if let Ok(mut tls) = acceptor.accept(socket) {
                        let mut length = [0; 4];
                        if tls.read_exact(&mut length).is_ok() {
                            let mut startup = vec![0; u32::from_be_bytes(length) as usize - 4];
                            tls.read_exact(&mut startup).unwrap();
                            tls.write_all(b"R\0\0\0\x08\0\0\0\0Z\0\0\0\x05I").unwrap();
                            let _ = tls.read(&mut [0; 16]);
                        }
                    }
                })
                .await
                .unwrap();
            });
            let connection = postgres_wire::connect_catalog(
                &draft,
                "",
                None,
                "endpoint test",
                Duration::from_secs(5),
            )
            .await;
            assert_eq!(connection.is_ok(), success, "{hostname}");
            drop(connection);
            server.await.unwrap();
        }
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

    fn mode(value: &str) -> super::super::model::TlsMode {
        serde_json::from_value(serde_json::json!(value)).unwrap()
    }
    #[test]
    fn require_encrypts_without_trusting_the_certificate() {
        let server = Localhost::generate();
        assert!(handshake(
            &server,
            connector(&mode("require"), None, None).unwrap().unwrap(),
            "wrong.example.test"
        ));
    }
    #[test]
    fn verify_ca_checks_the_chain_but_not_the_hostname() {
        let server = Localhost::generate();
        for (ca, accepted) in [
            (Some(server.certificate.as_str()), true),
            (Some(UNRELATED_CA), false),
            (None, false),
        ] {
            assert_eq!(
                handshake(
                    &server,
                    connector(&mode("verify-ca"), ca, None).unwrap().unwrap(),
                    "wrong.example.test"
                ),
                accepted
            );
        }
    }
    #[test]
    fn verify_full_still_checks_the_hostname() {
        let server = Localhost::generate();
        assert!(!handshake(
            &server,
            connector(&mode("verify-full"), Some(&server.certificate), None)
                .unwrap()
                .unwrap(),
            "wrong.example.test"
        ));
    }
    #[test]
    fn disable_has_no_connector() {
        assert!(connector(&mode("disable"), None, None).unwrap().is_none());
    }
}

#[cfg(test)]
#[test]
fn bundled_aws_certificates_parse_as_pem_and_redshift_matches_aws_checksum() {
    use sha2::{Digest, Sha256};
    assert!(ca_certificates(RDS_CA).unwrap().len() > 100);
    assert_eq!(ca_certificates(REDSHIFT_CA).unwrap().len(), 4);
    assert_eq!(
        format!("{:x}", Sha256::digest(REDSHIFT_CA)),
        "36dba8e4b8041cd14b9d60158893963301bcbb92e1c456847784de2acb5bd550"
    );
}
