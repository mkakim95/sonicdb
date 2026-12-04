use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

const PROTOCOL_ERROR: &str = "The local SSH forwarding handshake was refused.";

/// Only RFC 1929 authentication and a CONNECT to this profile's exact target
/// are accepted. Length fields are single bytes, bounding every allocation.
async fn handshake<S: AsyncRead + AsyncWrite + Unpin>(
    socket: &mut S,
    host: &str,
    port: u16,
    username: &str,
    password: &str,
) -> Result<(), String> {
    let exchange = async {
        let version = socket.read_u8().await?;
        let count = socket.read_u8().await?;
        let mut methods = vec![0; count as usize];
        socket.read_exact(&mut methods).await?;
        if version != 5 || !methods.contains(&2) {
            socket.write_all(&[5, 255]).await?;
            return Ok(false);
        }
        socket.write_all(&[5, 2]).await?;
        let version = socket.read_u8().await?;
        let count = socket.read_u8().await?;
        let mut supplied_user = vec![0; count as usize];
        socket.read_exact(&mut supplied_user).await?;
        let count = socket.read_u8().await?;
        let mut supplied_password = vec![0; count as usize];
        socket.read_exact(&mut supplied_password).await?;
        if version != 1
            || supplied_user != username.as_bytes()
            || supplied_password != password.as_bytes()
        {
            socket.write_all(&[1, 1]).await?;
            return Ok(false);
        }
        socket.write_all(&[1, 0]).await?;
        let mut request = [0; 4];
        socket.read_exact(&mut request).await?;
        if request[..3] != [5, 1, 0] {
            return Ok(false);
        }
        let target = match request[3] {
            1 => {
                let mut ip = [0; 4];
                socket.read_exact(&mut ip).await?;
                std::net::Ipv4Addr::from(ip).to_string()
            }
            4 => {
                let mut ip = [0; 16];
                socket.read_exact(&mut ip).await?;
                std::net::Ipv6Addr::from(ip).to_string()
            }
            3 => {
                let count = socket.read_u8().await?;
                let mut name = vec![0; count as usize];
                socket.read_exact(&mut name).await?;
                match String::from_utf8(name) {
                    Ok(name) => name,
                    Err(_) => return Ok(false),
                }
            }
            _ => return Ok(false),
        };
        let supplied_port = socket.read_u16().await?;
        // URL parsing canonicalizes DNS case and textual IP forms. Compare
        // addresses numerically; never resolve names on the local machine.
        let expected = host.trim_start_matches('[').trim_end_matches(']');
        let same_host = match (
            expected.parse::<std::net::IpAddr>(),
            target.parse::<std::net::IpAddr>(),
        ) {
            (Ok(expected), Ok(target)) => expected == target,
            _ => expected.eq_ignore_ascii_case(&target),
        };
        Ok::<_, std::io::Error>(same_host && supplied_port == port)
    };
    match exchange.await {
        Ok(true) => Ok(()),
        _ => Err(PROTOCOL_ERROR.into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    async fn authenticate<S: AsyncRead + AsyncWrite + Unpin>(
        socket: &mut S,
        password: &str,
    ) -> [u8; 2] {
        socket.write_all(&[5, 1, 2]).await.unwrap();
        let mut response = [0; 2];
        socket.read_exact(&mut response).await.unwrap();
        assert_eq!(response, [5, 2]);
        let mut auth = vec![1, 4];
        auth.extend_from_slice(b"user");
        auth.push(password.len() as u8);
        auth.extend_from_slice(password.as_bytes());
        socket.write_all(&auth).await.unwrap();
        socket.read_exact(&mut response).await.unwrap();
        response
    }

    #[test]
    fn forwarding_refuses_non_loopback_peers() {
        assert!(allowed_peer("127.0.0.1:12345".parse().unwrap()));
        assert!(!allowed_peer("192.168.1.2:12345".parse().unwrap()));
        assert!(!allowed_peer("10.0.0.2:12345".parse().unwrap()));
    }

    #[tokio::test]
    async fn authenticated_handshake_preserves_dns_and_ip_targets_and_rejects_another_target() {
        for (host, encoded) in [
            ("ch", vec![3, 2, b'c', b'h']),
            ("10.20.30.40", vec![1, 10, 20, 30, 40]),
            ("::1", {
                let mut v = vec![4];
                v.extend_from_slice(&[0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]);
                v
            }),
        ] {
            for port in [8123, 9999] {
                let (mut client, mut server) = tokio::io::duplex(512);
                let worker = tokio::spawn(async move {
                    handshake(&mut server, host, 8123, "user", "secret").await
                });
                assert_eq!(authenticate(&mut client, "secret").await, [1, 0]);
                let mut request = vec![5, 1, 0];
                request.extend_from_slice(&encoded);
                request.extend_from_slice(&u16::to_be_bytes(port));
                client.write_all(&request).await.unwrap();
                let result = worker.await.unwrap();
                assert_eq!(result.is_ok(), port == 8123, "{result:?}");
            }
        }
    }

    #[tokio::test]
    async fn handshake_refuses_unknown_auth_and_never_accepts_no_auth() {
        let (mut client, mut server) = tokio::io::duplex(512);
        let worker =
            tokio::spawn(async move { handshake(&mut server, "ch", 8123, "user", "secret").await });
        assert_eq!(authenticate(&mut client, "wrong").await, [1, 1]);
        assert!(worker.await.unwrap().is_err());
        let (mut client, mut server) = tokio::io::duplex(512);
        let worker =
            tokio::spawn(async move { handshake(&mut server, "ch", 8123, "user", "secret").await });
        client.write_all(&[5, 1, 0]).await.unwrap();
        let mut response = [0; 2];
        client.read_exact(&mut response).await.unwrap();
        assert_eq!(response, [5, 255]);
        assert!(worker.await.unwrap().is_err());
    }
}

/// Lifetime owner for the loopback listener and every socket it accepts.
/// URL rewriting / `.resolve()` cannot route IP literals or explicit ports
/// correctly. A local SOCKS5h hop instead keeps the original URL, TLS identity
/// and Host intact; its random credentials never reach the database server.
pub struct Forwarder {
    address: std::net::SocketAddr,
    username: String,
    password: String,
    failure: std::sync::Arc<std::sync::Mutex<Option<String>>>,
    task: tokio::task::JoinHandle<()>,
}

/// Where an authenticated SOCKS client is connected: a channel through the
/// bastion, or the loopback listener of a `kubectl port-forward`.
#[derive(Clone)]
pub enum Upstream {
    Ssh(super::SshLease),
    Kube(crate::kube::KubeLease),
}

trait Duplex: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> Duplex for T {}

impl Upstream {
    fn is_closed(&self) -> bool {
        match self {
            Self::Ssh(lease) => lease.is_closed(),
            Self::Kube(lease) => lease.is_closed(),
        }
    }

    fn closed_message(&self) -> &'static str {
        match self {
            Self::Ssh(_) => "The SSH session has closed.",
            Self::Kube(_) => "The Kubernetes port-forward has ended.",
        }
    }

    /// The Kubernetes forward already names one remote port, so the host and
    /// port the client asked for are checked by the handshake and not reused.
    async fn open(&self, host: &str, port: u16) -> Result<Box<dyn Duplex>, String> {
        match self {
            Self::Ssh(lease) => Ok(Box::new(lease.open(host, port).await?)),
            Self::Kube(lease) => Ok(Box::new(lease.open().await?)),
        }
    }
}

impl From<super::SshLease> for Upstream {
    fn from(lease: super::SshLease) -> Self {
        Self::Ssh(lease)
    }
}

impl Forwarder {
    pub async fn open(
        lease: impl Into<Upstream>,
        host: &str,
        port: u16,
        timeout: std::time::Duration,
    ) -> Result<Self, String> {
        let lease: Upstream = lease.into();
        crate::connections::model::validate_host(host)?;
        if port == 0 || timeout.is_zero() {
            return Err("The SSH forwarding target or timeout is invalid.".into());
        }
        if lease.is_closed() {
            return Err(lease.closed_message().into());
        }
        // The first target connection belongs to the caller's original SSH
        // connect budget, not to the later HTTP query timeout. Keep it for the
        // first authenticated client instead of probing and discarding it.
        let first = tokio::time::timeout(timeout, lease.open(host, port))
            .await
            .map_err(|_| "Opening the forwarded connection timed out.".to_string())??;
        let first = std::sync::Arc::new(std::sync::Mutex::new(Some(first)));
        let listener = tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
            .await
            .map_err(|_| "The local forwarding listener could not be opened.".to_string())?;
        let address = listener
            .local_addr()
            .map_err(|_| "The local forwarding address could not be read.".to_string())?;
        let username = uuid::Uuid::new_v4().to_string();
        let password = uuid::Uuid::new_v4().to_string();
        let credentials = std::sync::Arc::new((username.clone(), password.clone()));
        let failure = std::sync::Arc::new(std::sync::Mutex::new(None));
        let failures = failure.clone();
        let host = std::sync::Arc::new(host.to_string());
        let task = tokio::spawn(async move {
            // Dropping the owning task drops this set and aborts every accepted
            // socket too, including workers blocked inside SSH channel open.
            let mut workers = tokio::task::JoinSet::new();
            let mut liveness = tokio::time::interval(std::time::Duration::from_millis(100));
            liveness.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                tokio::select! {
                    _ = liveness.tick() => {
                        if lease.is_closed() {
                            *failures.lock().unwrap() = Some(lease.closed_message().into());
                            break;
                        }
                    }
                    accepted = listener.accept() => {
                        let (mut socket, peer) = match accepted {
                            Ok(accepted) => accepted,
                            Err(_) => {
                                *failures.lock().unwrap() = Some("The local forwarding listener has closed.".into());
                                break;
                            }
                        };
                        // One profile cannot allocate unbounded sockets/tasks.
                        // Loopback binding and the explicit peer check are both
                        // retained; authentication protects against other local
                        // processes that discover the ephemeral listener.
                        if !allowed_peer(peer) || workers.len() >= 64 {
                            continue;
                        }
                        let lease = lease.clone();
                        let host = host.clone();
                        let credentials = credentials.clone();
                        let failures = failures.clone();
                        let first = first.clone();
                        workers.spawn(async move {
                            let deadline = tokio::time::Instant::now() + timeout;
                            if !matches!(tokio::time::timeout_at(deadline,
                                handshake(&mut socket, &host, port, &credentials.0, &credentials.1)
                            ).await, Ok(Ok(()))) {
                                return;
                            }
                            // Invalid/stalled local clients never claim the
                            // pre-opened stream. The lock is released before
                            // opening any additional independent channel.
                            let retained = first.lock().unwrap().take();
                            let mut channel = match retained {
                                Some(channel) => channel,
                                None => match tokio::time::timeout_at(deadline, lease.open(&host, port)).await {
                                    Ok(Ok(channel)) => {
                                        *failures.lock().unwrap() = None;
                                        channel
                                    },
                                    Ok(Err(error)) => {
                                        *failures.lock().unwrap() = Some(error);
                                        return;
                                    },
                                    Err(_) => {
                                        *failures.lock().unwrap() = Some("Opening the forwarded connection timed out.".into());
                                        return;
                                    }
                                }
                            };
                            // A success reply means the bastion has opened the
                            // target, never merely that the local TCP connected.
                            if socket.write_all(&[5, 0, 0, 1, 127, 0, 0, 1, 0, 0]).await.is_err() {
                                return;
                            }
                            let _ = tokio::io::copy_bidirectional(&mut socket, &mut channel).await;
                        });
                    }
                    _ = workers.join_next(), if !workers.is_empty() => {}
                }
            }
        });
        Ok(Self {
            address,
            username,
            password,
            failure,
            task,
        })
    }

    pub fn configure(
        &self,
        builder: reqwest::ClientBuilder,
    ) -> Result<reqwest::ClientBuilder, String> {
        // `socks5h` delegates target-name resolution to the bastion; `socks5`
        // would incorrectly require the user's machine to resolve private DNS.
        let proxy = reqwest::Proxy::all(format!("socks5h://{}", self.address))
            .map_err(|_| "The local forwarding route could not be configured.".to_string())?
            .basic_auth(&self.username, &self.password);
        Ok(builder
            .no_proxy()
            .proxy(proxy)
            .redirect(reqwest::redirect::Policy::none()))
    }

    /// Only application-generated SSH/channel failures are retained; never
    /// forward a SOCKS client's input, a driver error, or any credential.
    pub fn error(&self) -> Option<String> {
        self.failure.lock().unwrap().clone()
    }
}

fn allowed_peer(peer: std::net::SocketAddr) -> bool {
    peer.ip().is_loopback()
}

impl Drop for Forwarder {
    fn drop(&mut self) {
        self.task.abort();
    }
}

#[cfg(test)]
mod live_tests {
    use super::*;
    use std::time::Duration;

    async fn forwarded_socket(forward: &Forwarder) -> tokio::net::TcpStream {
        let mut socket = tokio::net::TcpStream::connect(forward.address)
            .await
            .unwrap();
        socket.write_all(&[5, 1, 2]).await.unwrap();
        let mut reply = [0; 2];
        socket.read_exact(&mut reply).await.unwrap();
        assert_eq!(reply, [5, 2]);
        let mut auth = vec![1, forward.username.len() as u8];
        auth.extend_from_slice(forward.username.as_bytes());
        auth.push(forward.password.len() as u8);
        auth.extend_from_slice(forward.password.as_bytes());
        socket.write_all(&auth).await.unwrap();
        socket.read_exact(&mut reply).await.unwrap();
        assert_eq!(reply, [1, 0]);
        socket
            .write_all(&[5, 1, 0, 3, 2, b'c', b'h', 0x1f, 0xbb])
            .await
            .unwrap();
        let mut opened = [0; 10];
        socket.read_exact(&mut opened).await.unwrap();
        assert_eq!(&opened[..2], &[5, 0]);
        socket
    }

    #[tokio::test]
    #[ignore = "requires the disposable bastion from scripts/test-connections-live.sh"]
    async fn live_forwarder_preserves_http_host_and_uses_independent_channels() {
        let forward = Forwarder::open(
            crate::ssh::live_tests::lease().await,
            "ch",
            8123,
            Duration::from_secs(5),
        )
        .await
        .unwrap();
        let client = forward
            .configure(reqwest::Client::builder())
            .unwrap()
            .build()
            .unwrap();
        // The first channel is confirmed open and held idle while another
        // socket must make progress. A sequential accept/forward loop hangs.
        let mut first = forwarded_socket(&forward).await;
        let ping = tokio::time::timeout(
            Duration::from_secs(2),
            client.get("http://ch:8123/ping").send(),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(ping.text().await.unwrap(), "Ok.\n");
        first
            .write_all(b"GET /ping HTTP/1.0\r\nHost: ch:8123\r\n\r\n")
            .await
            .unwrap();
        let mut response = String::new();
        tokio::time::timeout(Duration::from_secs(2), first.read_to_string(&mut response))
            .await
            .unwrap()
            .unwrap();
        assert!(response.contains("200 OK"));
        let host = client
            .get("http://ch:8123/")
            .basic_auth("sonicdb", Some("sonicdb-test-only"))
            .query(&[(
                "query",
                "SELECT getClientHTTPHeader('Host') SETTINGS allow_get_client_http_header=1",
            )])
            .send()
            .await
            .unwrap();
        assert_eq!(host.text().await.unwrap(), "ch:8123\n");
    }
    #[tokio::test]
    #[ignore = "requires the disposable bastion from scripts/test-connections-live.sh"]
    async fn live_forwarder_drop_closes_the_listener_and_accepted_workers() {
        let forward = Forwarder::open(
            crate::ssh::live_tests::lease().await,
            "ch",
            8123,
            Duration::from_secs(5),
        )
        .await
        .unwrap();
        assert_eq!(forward.address.ip(), std::net::Ipv4Addr::LOCALHOST);
        assert_ne!(forward.address.port(), 0);
        let mut forwarded = forwarded_socket(&forward).await;
        let mut waiting = tokio::net::TcpStream::connect(forward.address)
            .await
            .unwrap();
        // Wait for a protocol reply to establish that the worker was accepted.
        waiting.write_all(&[5, 1, 2]).await.unwrap();
        let mut reply = [0; 2];
        waiting.read_exact(&mut reply).await.unwrap();
        assert_eq!(reply, [5, 2]);
        let address = forward.address;
        drop(forward);
        let mut byte = [0];
        let closed = tokio::time::timeout(Duration::from_secs(1), waiting.read(&mut byte))
            .await
            .unwrap();
        assert!(closed.is_err() || closed.unwrap() == 0);
        let closed = tokio::time::timeout(Duration::from_secs(1), forwarded.read(&mut byte))
            .await
            .unwrap();
        assert!(closed.is_err() || closed.unwrap() == 0);
        assert!(tokio::net::TcpStream::connect(address).await.is_err());
    }

    #[tokio::test]
    #[ignore = "requires the disposable bastion from scripts/test-connections-live.sh"]
    async fn live_forwarder_reports_the_failed_ssh_target_before_returning() {
        let error = Forwarder::open(
            crate::ssh::live_tests::lease().await,
            "ch",
            9,
            Duration::from_secs(2),
        )
        .await
        .err()
        .expect("the first SSH target connection must succeed before the forwarder is returned");
        assert!(error.contains("SSH"), "{error}");
        assert!(!error.contains("secret"));
    }

    #[tokio::test]
    #[ignore = "requires the disposable bastion from scripts/test-connections-live.sh"]
    async fn live_forwarder_routes_ip_literals_and_keeps_original_tls_identity() {
        let ip = std::env::var("SONICDB_TEST_CH_IP").unwrap();
        let ca = reqwest::Certificate::from_pem(
            &std::fs::read(std::env::var("SONICDB_TEST_CA").unwrap()).unwrap(),
        )
        .unwrap();
        let lease = crate::ssh::live_tests::lease().await;
        let forward = Forwarder::open(lease.clone(), &ip, 8123, Duration::from_secs(5))
            .await
            .unwrap();
        let client = forward
            .configure(reqwest::Client::builder())
            .unwrap()
            .build()
            .unwrap();
        assert_eq!(
            client
                .get(format!("http://{ip}:8123/ping"))
                .send()
                .await
                .unwrap()
                .text()
                .await
                .unwrap(),
            "Ok.\n"
        );

        let forward = Forwarder::open(lease.clone(), "ch", 8443, Duration::from_secs(5))
            .await
            .unwrap();
        let client = forward
            .configure(reqwest::Client::builder().add_root_certificate(ca.clone()))
            .unwrap()
            .build()
            .unwrap();
        assert_eq!(
            client
                .get("https://ch:8443/ping")
                .send()
                .await
                .unwrap()
                .text()
                .await
                .unwrap(),
            "Ok.\n"
        );
        let untrusted = forward
            .configure(reqwest::Client::builder())
            .unwrap()
            .build()
            .unwrap();
        assert!(untrusted.get("https://ch:8443/ping").send().await.is_err());
        assert!(
            forward.error().is_none(),
            "TLS failure must not be mislabeled as an SSH failure"
        );

        // The certificate has DNS:ch, but deliberately no IP SAN. The same
        // trusted certificate must be rejected when the URL names an IP.
        let forward = Forwarder::open(lease, &ip, 8443, Duration::from_secs(5))
            .await
            .unwrap();
        let client = forward
            .configure(reqwest::Client::builder().add_root_certificate(ca))
            .unwrap()
            .build()
            .unwrap();
        assert!(client
            .get(format!("https://{ip}:8443/ping"))
            .send()
            .await
            .is_err());
        assert!(forward.error().is_none());
    }
    #[tokio::test]
    #[ignore = "requires the disposable bastion from scripts/test-connections-live.sh"]
    async fn live_forwarder_expires_stalled_handshakes_without_reporting_a_bastion_failure() {
        let forward = Forwarder::open(
            crate::ssh::live_tests::lease().await,
            "ch",
            8123,
            Duration::from_millis(100),
        )
        .await
        .unwrap();
        let mut socket = tokio::net::TcpStream::connect(forward.address)
            .await
            .unwrap();
        socket.write_all(&[5, 1, 2]).await.unwrap();
        let mut reply = [0; 2];
        socket.read_exact(&mut reply).await.unwrap();
        assert_eq!(reply, [5, 2]);
        let mut byte = [0];
        let closed = tokio::time::timeout(Duration::from_secs(2), socket.read(&mut byte))
            .await
            .unwrap();
        assert!(closed.is_err() || closed.unwrap() == 0);
        assert!(forward.error().is_none());
    }
}
