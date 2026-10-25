//! Client identity files stay on disk and are read only when connecting.
use super::model::ConnectionDraft;

pub(crate) struct ClientIdentity {
    pub certificate: Vec<u8>,
    pub key: Vec<u8>,
}
pub(crate) fn read(draft: &ConnectionDraft) -> Result<Option<ClientIdentity>, String> {
    if draft.client_certificate_path.is_empty() && draft.client_key_path.is_empty() {
        return Ok(None);
    }
    if draft.client_certificate_path.is_empty() || draft.client_key_path.is_empty() {
        return Err("Choose both the client certificate and its private key.".into());
    }
    let certificate = read_file(&draft.client_certificate_path, 256 * 1024, false)?;
    if !contains(&certificate, "-----BEGIN CERTIFICATE-----") {
        return Err("The client certificate is not a PEM certificate.".into());
    }
    let key = read_file(&draft.client_key_path, 64 * 1024, true)?;
    if contains(&key, "-----BEGIN ENCRYPTED PRIVATE KEY-----") {
        return Err("Encrypted client keys are not supported. Decrypt it with: openssl pkcs8 -topk8 -nocrypt -in <key> -out <new key>".into());
    }
    if contains(&key, "-----BEGIN RSA PRIVATE KEY-----")
        || contains(&key, "-----BEGIN EC PRIVATE KEY-----")
    {
        return Err("Convert the client key to PKCS#8 with: openssl pkcs8 -topk8 -nocrypt -in <key> -out <new key>".into());
    }
    if !contains(&key, "-----BEGIN PRIVATE KEY-----") {
        return Err("The client key is not a PEM private key.".into());
    }
    Ok(Some(ClientIdentity { certificate, key }))
}
fn contains(bytes: &[u8], marker: &str) -> bool {
    bytes
        .windows(marker.len())
        .any(|part| part == marker.as_bytes())
}
fn read_file(path: &str, limit: u64, private: bool) -> Result<Vec<u8>, String> {
    use std::{
        io::Read,
        os::unix::fs::{OpenOptionsExt, PermissionsExt},
    };
    let failed = if private {
        "The client key could not be read. Check the path and try again."
    } else {
        "The client certificate could not be read. Check the path and try again."
    };
    // Opening a FIFO for reading ordinarily waits for a writer before metadata
    // can reject it. Nonblocking open plus descriptor validation closes that race.
    let file = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NONBLOCK)
        .open(path)
        .map_err(|_| failed)?;
    let metadata = file.metadata().map_err(|_| failed)?;
    if !metadata.is_file() || metadata.len() > limit {
        return Err(failed.into());
    }
    if private && metadata.permissions().mode() & 0o077 != 0 {
        return Err(
            "The client key is readable by other users. Tighten its permissions to 600.".into(),
        );
    }
    let mut bytes = Vec::new();
    file.take(limit + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| failed)?;
    if bytes.len() as u64 > limit {
        return Err(failed.into());
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    fn identity() -> (tempfile::TempDir, ConnectionDraft) {
        let dir = tempfile::tempdir().unwrap();
        let cert = dir.path().join("client.crt");
        let key = dir.path().join("client.key");
        assert!(std::process::Command::new("openssl")
            .args([
                "req",
                "-x509",
                "-newkey",
                "rsa:2048",
                "-nodes",
                "-days",
                "1",
                "-subj",
                "/CN=client"
            ])
            .arg("-keyout")
            .arg(&key)
            .arg("-out")
            .arg(&cert)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .unwrap()
            .success());
        std::fs::set_permissions(&key, std::fs::Permissions::from_mode(0o600)).unwrap();
        let mut value = serde_json::to_value(super::super::model::example()).unwrap();
        value["clientCertificatePath"] = cert.to_str().unwrap().into();
        value["clientKeyPath"] = key.to_str().unwrap().into();
        (dir, serde_json::from_value(value).unwrap())
    }
    #[test]
    fn reads_a_matching_identity_without_copying_it_into_the_profile() {
        let (_dir, draft) = identity();
        let bytes = read(&draft).unwrap().expect("identity bytes");
        native_tls::Identity::from_pkcs8(&bytes.certificate, &bytes.key).unwrap();
    }
    #[test]
    fn rejects_keys_readable_by_other_users() {
        let (_dir, draft) = identity();
        std::fs::set_permissions(
            &draft.client_key_path,
            std::fs::Permissions::from_mode(0o644),
        )
        .unwrap();
        assert!(read(&draft).err().unwrap().contains("permissions to 600"));
    }
    #[test]
    fn reports_missing_files_without_disclosing_paths() {
        let (_dir, mut draft) = identity();
        draft.client_key_path = "/var/empty/sonicdb-missing-client-key".into();
        let error = read(&draft).err().unwrap();
        assert!(!error.contains("/var/empty"));
    }
    #[test]
    fn mismatched_certificate_and_key_cannot_build_a_connector() {
        let (_first_dir, first) = identity();
        let (_second_dir, second) = identity();
        let mut first = read(&first).unwrap().unwrap();
        first.key = read(&second).unwrap().unwrap().key;
        assert!(super::super::postgres_tls::connector(
            &super::super::model::TlsMode::VerifyFull,
            None,
            Some(&first)
        )
        .is_err());
    }

    #[test]
    fn a_fifo_is_refused_without_waiting_for_a_writer() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("identity.fifo");
        assert!(std::process::Command::new("mkfifo")
            .arg(&path)
            .status()
            .unwrap()
            .success());
        let (sender, receiver) = std::sync::mpsc::channel();
        let read_path = path.clone();
        let worker = std::thread::spawn(move || {
            sender
                .send(read_file(read_path.to_str().unwrap(), 65536, false).is_err())
                .unwrap()
        });
        let result = receiver.recv_timeout(std::time::Duration::from_secs(1));
        if result.is_err() {
            let _release = std::fs::OpenOptions::new().write(true).open(&path).unwrap();
        }
        worker.join().unwrap();
        assert!(result.expect("non-files must not block"));
    }

    #[test]
    fn empty_paths_mean_no_identity() {
        assert!(read(&super::super::model::example()).unwrap().is_none());
    }
    #[test]
    fn encrypted_and_legacy_keys_explain_the_required_conversion() {
        let (_dir, draft) = identity();
        for (contents, hint) in [
            (
                "-----BEGIN ENCRYPTED PRIVATE KEY-----",
                "Encrypted client keys",
            ),
            ("-----BEGIN RSA PRIVATE KEY-----", "Convert the client key"),
            ("-----BEGIN EC PRIVATE KEY-----", "Convert the client key"),
            ("garbage", "not a PEM private key"),
        ] {
            std::fs::write(&draft.client_key_path, contents).unwrap();
            assert!(read(&draft).err().unwrap().contains(hint));
        }
    }
}

#[cfg(test)]
mod live_tests {
    use super::super::{model::*, probe};
    fn draft(engine: Engine) -> ConnectionDraft {
        let mut draft = example();
        draft.port = std::env::var(if engine == Engine::PostgreSql {
            "SONICDB_TEST_PG_PORT"
        } else {
            "SONICDB_TEST_CH_TLS_PORT"
        })
        .unwrap()
        .parse()
        .unwrap();
        draft.database = if engine == Engine::PostgreSql {
            "sonicdb"
        } else {
            "default"
        }
        .into();
        draft.client_certificate_auth = engine == Engine::ClickHouse;
        draft.engine = engine;
        draft.username = "client_identity".into();
        draft.ca_certificate_pem =
            Some(std::fs::read_to_string(std::env::var("SONICDB_TEST_CA").unwrap()).unwrap());
        draft.client_certificate_path = std::env::var("SONICDB_TEST_CLIENT_CERT").unwrap();
        draft.client_key_path = std::env::var("SONICDB_TEST_CLIENT_KEY").unwrap();
        draft
    }
    #[tokio::test]
    #[ignore = "requires disposable client-certificate database fixtures"]
    async fn live_client_identity_authenticates_both_engines_and_rejects_missing_or_untrusted_keys()
    {
        for engine in [Engine::PostgreSql, Engine::ClickHouse] {
            let trusted = draft(engine);
            probe::test(trusted.clone(), String::new())
                .await
                .expect("certificate login succeeds without a password");
            let mut missing = trusted.clone();
            missing.client_certificate_path.clear();
            missing.client_key_path.clear();
            missing.client_certificate_auth = false;
            assert!(probe::test(missing, String::new()).await.is_err());
            let mut untrusted = trusted.clone();
            untrusted.client_certificate_path =
                std::env::var("SONICDB_TEST_UNTRUSTED_CLIENT_CERT").unwrap();
            untrusted.client_key_path = std::env::var("SONICDB_TEST_UNTRUSTED_CLIENT_KEY").unwrap();
            assert!(probe::test(untrusted, String::new()).await.is_err());
            if trusted.engine == Engine::ClickHouse {
                let mut password = trusted;
                password.client_certificate_auth = false;
                password.username = "sonicdb".into();
                probe::test(password, "sonicdb-test-only".into())
                    .await
                    .expect("a transport identity does not disable password login");
            }
        }
    }
}
