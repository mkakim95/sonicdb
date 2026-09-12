use super::*;
use std::{
    future::Future,
    io,
    pin::Pin,
    task::{Context, Poll},
};
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio_postgres::tls::{ChannelBinding, TlsConnect, TlsStream};

// Constant-space observer of decrypted backend frames. No SQL inspection and
// no payload buffering; the driver remains the protocol owner.
#[derive(Default)]
pub(super) struct Observer {
    header: [u8; 5],
    header_len: usize,
    remaining: usize,
    ready: bool,
    pub transaction: Option<Transaction>,
    pub sequence: u64,
    pub oversized: bool,
}
impl Observer {
    pub fn feed(&mut self, mut input: &[u8]) -> io::Result<()> {
        while !input.is_empty() {
            if self.remaining == 0 {
                let take = (5 - self.header_len).min(input.len());
                self.header[self.header_len..self.header_len + take]
                    .copy_from_slice(&input[..take]);
                self.header_len += take;
                input = &input[take..];
                if self.header_len < 5 {
                    continue;
                }
                let length = u32::from_be_bytes(self.header[1..5].try_into().unwrap()) as usize;
                if length > MAX_BYTES + 4 {
                    self.oversized = true;
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "PostgreSQL frame exceeds execution budget",
                    ));
                }
                self.ready = self.header[0] == b'Z';
                if length < 4 || (self.ready && length != 5) {
                    return Err(io::ErrorKind::InvalidData.into());
                }
                self.header_len = 0;
                self.remaining = length - 4;
                if self.remaining == 0 {
                    continue;
                }
            }
            let take = self.remaining.min(input.len());
            if self.ready && take > 0 {
                self.transaction = Some(match input[0] {
                    b'I' => Transaction::None,
                    b'T' => Transaction::Active,
                    b'E' => Transaction::Failed,
                    _ => return Err(io::ErrorKind::InvalidData.into()),
                });
                self.sequence += 1;
            }
            self.remaining -= take;
            input = &input[take..];
        }
        Ok(())
    }
}
pub(super) struct Observed<S> {
    pub inner: S,
    pub observer: Arc<Mutex<Observer>>,
}
impl<S: AsyncRead + Unpin> AsyncRead for Observed<S> {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        let before = buf.filled().len();
        match Pin::new(&mut self.inner).poll_read(cx, buf) {
            Poll::Ready(Ok(())) => {
                Poll::Ready(self.observer.lock().unwrap().feed(&buf.filled()[before..]))
            }
            other => other,
        }
    }
}
impl<S: AsyncWrite + Unpin> AsyncWrite for Observed<S> {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.inner).poll_write(cx, buf)
    }
    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_flush(cx)
    }
    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}
impl<S: TlsStream + Unpin> TlsStream for Observed<S> {
    fn channel_binding(&self) -> ChannelBinding {
        self.inner.channel_binding()
    }
}
pub(super) struct ObservedTls {
    pub connector: postgres_native_tls::TlsConnector,
    pub observer: Arc<Mutex<Observer>>,
}
impl TlsConnect<tokio::net::TcpStream> for ObservedTls {
    type Stream = Observed<postgres_native_tls::TlsStream<tokio::net::TcpStream>>;
    type Error = native_tls::Error;
    type Future = Pin<Box<dyn Future<Output = Result<Self::Stream, Self::Error>> + Send>>;
    fn connect(self, stream: tokio::net::TcpStream) -> Self::Future {
        Box::pin(async move {
            Ok(Observed {
                inner: self.connector.connect(stream).await?,
                observer: self.observer,
            })
        })
    }
}

// CancelRequest has no response. Server EOF is the protocol acknowledgement
// that cancellation handling finished. Waiting before the main-connection
// fence prevents a delayed cancel from reaching the next user query.
pub(super) struct CancelStream<S>(pub S);
impl<S: AsyncRead + Unpin> AsyncRead for CancelStream<S> {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        Pin::new(&mut self.0).poll_read(cx, buf)
    }
}
impl<S: AsyncRead + AsyncWrite + Unpin> AsyncWrite for CancelStream<S> {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.0).poll_write(cx, buf)
    }
    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.0).poll_flush(cx)
    }
    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        // The framed request is already flushed. PostgreSQL closes this socket
        // itself after sending the signal; do not close it from our side first.
        let mut bytes = [0; 1];
        let mut buf = ReadBuf::new(&mut bytes);
        match Pin::new(&mut self.0).poll_read(cx, &mut buf) {
            Poll::Ready(Ok(())) if buf.filled().is_empty() => Poll::Ready(Ok(())),
            Poll::Ready(Err(error)) if error.kind() == io::ErrorKind::UnexpectedEof => {
                Poll::Ready(Ok(()))
            }
            Poll::Ready(Ok(())) => Poll::Ready(Err(io::ErrorKind::InvalidData.into())),
            other => other,
        }
    }
}
impl<S: TlsStream + Unpin> TlsStream for CancelStream<S> {
    fn channel_binding(&self) -> ChannelBinding {
        self.0.channel_binding()
    }
}
pub(super) struct CancelTls(pub postgres_native_tls::TlsConnector);
impl TlsConnect<tokio::net::TcpStream> for CancelTls {
    type Stream = CancelStream<postgres_native_tls::TlsStream<tokio::net::TcpStream>>;
    type Error = native_tls::Error;
    type Future = Pin<Box<dyn Future<Output = Result<Self::Stream, Self::Error>> + Send>>;
    fn connect(self, stream: tokio::net::TcpStream) -> Self::Future {
        Box::pin(async move { Ok(CancelStream(self.0.connect(stream).await?)) })
    }
}

#[cfg(test)]
mod cancellation_tests {
    use super::*;
    use tokio::io::AsyncWriteExt;
    #[tokio::test]
    async fn cancellation_waits_for_server_close_before_fencing() {
        let (client, server) = tokio::io::duplex(64);
        let mut stream = CancelStream(client);
        assert!(
            tokio::time::timeout(Duration::from_millis(20), stream.shutdown())
                .await
                .is_err()
        );
        drop(server);
        tokio::time::timeout(Duration::from_secs(1), stream.shutdown())
            .await
            .unwrap()
            .unwrap();
    }
}
