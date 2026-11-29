//! AWS Signature Version 4 for regional root API endpoints and RDS login.
use super::Credentials;
use hmac::{Hmac, KeyInit, Mac};
use sha2_11::{Digest, Sha256};
use std::{collections::BTreeMap, fmt::Write};
use zeroize::Zeroizing;

pub(super) fn encode(value: &str) -> String {
    let mut encoded = String::new();
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || b"-._~".contains(&byte) {
            encoded.push(char::from(byte));
        } else {
            write!(encoded, "%{byte:02X}").unwrap();
        }
    }
    encoded
}

pub(super) fn query(params: &[(&str, &str)]) -> String {
    let mut encoded: Vec<_> = params.iter().map(|(k, v)| (encode(k), encode(v))).collect();
    encoded.sort_unstable();
    encoded
        .into_iter()
        .map(|(k, v)| format!("{k}={v}"))
        .collect::<Vec<_>>()
        .join("&")
}

fn mac(key: &[u8], value: &str) -> Zeroizing<Vec<u8>> {
    let mut mac = Hmac::<Sha256>::new_from_slice(key).expect("HMAC accepts keys of any length");
    mac.update(value.as_bytes());
    Zeroizing::new(mac.finalize().into_bytes().to_vec())
}

pub(super) fn hex(bytes: &[u8]) -> String {
    let mut result = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        write!(result, "{byte:02x}").unwrap();
    }
    result
}

fn digest(data: impl AsRef<[u8]>) -> String {
    hex(&Sha256::digest(data))
}

struct Signature<'a> {
    region: &'a str,
    service: &'a str,
    time: String,
    credentials: &'a Credentials,
}

impl Signature<'_> {
    fn date(&self) -> &str {
        &self.time[..8]
    }

    fn scope(&self) -> String {
        format!(
            "{}/{}/{}/aws4_request",
            self.date(),
            self.region,
            self.service
        )
    }

    fn sign(&self, request: &str) -> String {
        let seed = Zeroizing::new(format!("AWS4{}", *self.credentials.secret));
        let date = mac(seed.as_bytes(), self.date());
        let region = mac(&date, self.region);
        let service = mac(&region, self.service);
        let key = mac(&service, "aws4_request");
        let input = format!(
            "AWS4-HMAC-SHA256\n{}\n{}\n{}",
            self.time,
            self.scope(),
            digest(request)
        );
        hex(&mac(&key, &input))
    }
}

pub(super) fn headers(
    host: &str,
    region: &str,
    service: &str,
    body: &str,
    mut headers: BTreeMap<&str, String>,
    creds: &Credentials,
) -> BTreeMap<String, String> {
    let signature = Signature {
        region,
        service,
        credentials: creds,
        time: timestamp(jiff::Timestamp::now()),
    };
    headers.insert("host", host.to_string());
    headers.insert("x-amz-date", signature.time.clone());
    let hash = digest(body);
    headers.insert("x-amz-content-sha256", hash.clone());
    if let Some(token) = &creds.token {
        headers.insert("x-amz-security-token", token.as_str().to_owned());
    }
    let names = headers.keys().copied().collect::<Vec<_>>().join(";");
    let canonical = headers
        .iter()
        .map(|(key, value)| format!("{key}:{}\n", value.trim()))
        .collect::<String>();
    let request = Zeroizing::new(format!("POST\n/\n\n{canonical}\n{names}\n{hash}"));
    let auth = format!(
        "AWS4-HMAC-SHA256 Credential={}/{}, SignedHeaders={names}, Signature={}",
        *creds.key,
        signature.scope(),
        signature.sign(&request)
    );
    let mut headers: BTreeMap<_, _> = headers
        .into_iter()
        .map(|(k, v)| (k.to_owned(), v))
        .collect();
    headers.insert("authorization".into(), auth);
    headers
}

fn timestamp(time: jiff::Timestamp) -> String {
    time.strftime("%Y%m%dT%H%M%SZ").to_string()
}

pub(super) fn rds_token(
    host: &str,
    port: u16,
    user: &str,
    region: &str,
    credentials: &Credentials,
    now: jiff::Timestamp,
) -> Zeroizing<String> {
    let host = if host.contains(':') {
        format!("[{host}]:{port}")
    } else {
        format!("{host}:{port}")
    };
    let sig = Signature {
        region,
        service: "rds-db",
        credentials,
        time: timestamp(now),
    };
    let credential = format!("{}/{}", *credentials.key, sig.scope());
    let mut params = vec![
        ("Action", "connect"),
        ("DBUser", user),
        ("X-Amz-Algorithm", "AWS4-HMAC-SHA256"),
        ("X-Amz-Credential", &credential),
        ("X-Amz-Date", &sig.time),
        ("X-Amz-Expires", "900"),
        ("X-Amz-SignedHeaders", "host"),
    ];
    if let Some(token) = &credentials.token {
        params.push(("X-Amz-Security-Token", token));
    }
    let query = Zeroizing::new(query(&params));
    let request = Zeroizing::new(format!(
        "GET\n/\n{}\nhost:{host}\n\nhost\n{}",
        query.as_str(),
        digest([])
    ));
    Zeroizing::new(format!(
        "{host}/?{}&X-Amz-Signature={}",
        query.as_str(),
        sig.sign(&request)
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn aws_iam_list_users_signature_vector() {
        let credentials = Credentials::new(
            "AKIDEXAMPLE".into(),
            "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY".into(),
            None,
            None,
        )
        .unwrap();
        let sig = Signature {
            region: "us-east-1",
            service: "iam",
            time: "20150830T123600Z".into(),
            credentials: &credentials,
        };
        let request = format!("GET\n/\nAction=ListUsers&Version=2010-05-08\ncontent-type:application/x-www-form-urlencoded; charset=utf-8\nhost:iam.amazonaws.com\nx-amz-date:20150830T123600Z\n\ncontent-type;host;x-amz-date\n{}", digest([]));
        assert_eq!(
            sig.sign(&request),
            "5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7"
        );
    }

    #[test]
    fn rds_token_signs_database_host_port_and_encodes_session_credentials() {
        let credentials =
            Credentials::new("example".into(), "secret".into(), Some("a+/=".into()), None).unwrap();
        let token = rds_token(
            "db.example",
            5432,
            "user @",
            "us-east-1",
            &credentials,
            "2026-01-01T00:00:00Z".parse().unwrap(),
        );
        assert!(token.starts_with("db.example:5432/?Action=connect&DBUser=user%20%40"));
        assert!(token.contains("X-Amz-Security-Token=a%2B%2F%3D"));
        assert!(token.contains("X-Amz-Expires=900"));
    }
}
