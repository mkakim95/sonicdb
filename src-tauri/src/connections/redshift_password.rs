//! Redshift adds a SHA-256 challenge to the PostgreSQL v3 authentication messages.
use sha2::{Digest, Sha256};
use std::{
    future::Future,
    io,
    pin::Pin,
    task::{ready, Context, Poll},
};
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio_postgres::tls::{ChannelBinding, TlsConnect, TlsStream};
use zeroize::Zeroizing;

enum Startup {
    Inspect {
        prefix: Vec<u8>,
        needed: usize,
        password: Zeroizing<String>,
    },
    Send {
        response: Zeroizing<Vec<u8>>,
        sent: usize,
    },
    Replay {
        prefix: Vec<u8>,
        returned: usize,
    },
    Done,
}

pub(crate) struct RedshiftPassword<S> {
    inner: S,
    startup: Startup,
}

impl<S> RedshiftPassword<S> {
    pub(crate) fn new(inner: S, password: Option<Zeroizing<String>>) -> Self {
        Self {
            inner,
            startup: match password {
                Some(password) => Startup::Inspect {
                    prefix: Vec::with_capacity(9),
                    needed: 5,
                    password,
                },
                None => Startup::Done,
            },
        }
    }
}

fn invalid() -> io::Error {
    io::Error::new(
        io::ErrorKind::InvalidData,
        "Invalid Redshift authentication challenge",
    )
}

fn integer(bytes: &[u8]) -> io::Result<u32> {
    Ok(u32::from_be_bytes(
        bytes.get(..4).ok_or_else(invalid)?.try_into().unwrap(),
    ))
}

fn read_value<'a>(bytes: &mut &'a [u8]) -> io::Result<&'a [u8]> {
    let size = integer(bytes)? as usize;
    *bytes = &bytes[4..];
    if size == 0 || size > bytes.len() {
        return Err(invalid());
    }
    let (value, rest) = bytes.split_at(size);
    *bytes = rest;
    Ok(value)
}

fn response(password: &[u8], mut challenge: &[u8], nonce: &[u8]) -> io::Result<Zeroizing<Vec<u8>>> {
    if integer(challenge)? != 0 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Unsupported Redshift password hashing algorithm",
        ));
    }
    challenge = &challenge[4..];
    let salt = read_value(&mut challenge)?;
    let server_nonce = read_value(&mut challenge)?;
    if !challenge.is_empty() {
        return Err(invalid());
    }

    // AWS Redshift JDBC's ExtensibleDigest computes a second hash over both
    // nonces and the raw first hash. The wire message uses binary lengths.
    let mut hash = Sha256::new();
    hash.update(password);
    hash.update(salt);
    let stored = Zeroizing::new(<[u8; 32]>::from(hash.finalize_reset()));
    hash.update(stored.as_slice());
    hash.update(server_nonce);
    hash.update(nonce);
    let digest = Zeroizing::new(<[u8; 32]>::from(hash.finalize()));
    let mut reply = Zeroizing::new(Vec::new());
    reply.push(b'd');
    reply.extend_from_slice(&(12 + digest.len() as u32 + nonce.len() as u32).to_be_bytes());
    reply.extend_from_slice(&(digest.len() as u32).to_be_bytes());
    reply.extend_from_slice(digest.as_slice());
    reply.extend_from_slice(&(nonce.len() as u32).to_be_bytes());
    reply.extend_from_slice(nonce);
    Ok(reply)
}

impl<S: AsyncRead + AsyncWrite + Unpin> AsyncRead for RedshiftPassword<S> {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        let self_ = self.get_mut();
        if buf.remaining() == 0 {
            return Poll::Ready(Ok(()));
        }
        loop {
            match &mut self_.startup {
                Startup::Inspect {
                    prefix,
                    needed,
                    password,
                } => {
                    let mut bytes = [0; 512];
                    while prefix.len() < *needed {
                        let take = (*needed - prefix.len()).min(bytes.len());
                        let mut fragment = ReadBuf::new(&mut bytes[..take]);
                        ready!(Pin::new(&mut self_.inner).poll_read(cx, &mut fragment))?;
                        if fragment.filled().is_empty() {
                            return Poll::Ready(Err(io::ErrorKind::UnexpectedEof.into()));
                        }
                        prefix.extend_from_slice(fragment.filled());
                    }
                    match *needed {
                        5 if prefix[0] == b'R' && integer(&prefix[1..])? >= 8 => *needed = 9,
                        9 if integer(&prefix[5..])? == 13 => {
                            *needed = (integer(&prefix[1..])? as usize).saturating_add(1);
                            if !(21..=4096).contains(needed) {
                                return Poll::Ready(Err(invalid()));
                            }
                        }
                        5 | 9 => {
                            self_.startup = Startup::Replay {
                                prefix: std::mem::take(prefix),
                                returned: 0,
                            }
                        }
                        _ => {
                            let now = std::time::SystemTime::now()
                                .duration_since(std::time::UNIX_EPOCH)
                                .map_err(|_| invalid())?
                                .as_millis()
                                .to_string();
                            let response =
                                response(password.as_bytes(), &prefix[9..], now.as_bytes())?;
                            self_.startup = Startup::Send { response, sent: 0 };
                        }
                    }
                }
                Startup::Send { response, sent } => {
                    // The driver is waiting for authentication. Answer the
                    // Redshift-only challenge before yielding it the next frame.
                    while *sent < response.len() {
                        let count =
                            ready!(Pin::new(&mut self_.inner).poll_write(cx, &response[*sent..]))?;
                        if count == 0 {
                            return Poll::Ready(Err(io::ErrorKind::WriteZero.into()));
                        }
                        *sent += count;
                    }
                    ready!(Pin::new(&mut self_.inner).poll_flush(cx))?;
                    self_.startup = Startup::Done;
                }
                Startup::Replay { prefix, returned } => {
                    let count = (prefix.len() - *returned).min(buf.remaining());
                    buf.put_slice(&prefix[*returned..*returned + count]);
                    *returned += count;
                    if *returned == prefix.len() {
                        self_.startup = Startup::Done;
                    }
                    return Poll::Ready(Ok(()));
                }
                Startup::Done => return Pin::new(&mut self_.inner).poll_read(cx, buf),
            }
        }
    }
}

impl<S: AsyncWrite + Unpin> AsyncWrite for RedshiftPassword<S> {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        bytes: &[u8],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.inner).poll_write(cx, bytes)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}

impl<S: TlsStream + Unpin> TlsStream for RedshiftPassword<S> {
    fn channel_binding(&self) -> ChannelBinding {
        self.inner.channel_binding()
    }
}

pub(crate) struct Connector<C> {
    pub inner: C,
    pub password: Option<Zeroizing<String>>,
}

impl<S, C> TlsConnect<S> for Connector<C>
where
    C: TlsConnect<S>,
    C::Future: Send + 'static,
    C::Stream: Unpin,
{
    type Stream = RedshiftPassword<C::Stream>;
    type Error = C::Error;
    type Future = Pin<Box<dyn Future<Output = Result<Self::Stream, Self::Error>> + Send>>;

    fn connect(self, socket: S) -> Self::Future {
        let connect = self.inner.connect(socket);
        let password = self.password;
        Box::pin(async move { Ok(RedshiftPassword::new(connect.await?, password)) })
    }
}
