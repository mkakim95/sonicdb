use super::*;
use std::{
    future::Future,
    io,
    pin::Pin,
    task::{Context, Poll},
};
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio_postgres::tls::{ChannelBinding, TlsConnect, TlsStream};

// Bounded observer of decrypted frames. Only native column descriptions are
// buffered; the driver remains protocol owner and SQL is never replayed.
#[derive(Default)]
pub(super) struct Observer {
    header: [u8; 5],
    header_len: usize,
    remaining: usize,
    ready: bool,
    pub transaction: Option<Transaction>,
    pub transaction_started_at: Option<u64>,
    pub submission_started_at: u64,
    pub rollback_hints: Option<std::collections::VecDeque<bool>>,
    // A commit is only reported by its own command tag. The ReadyForQuery that
    // ends the submission says a transaction is open again when COMMIT is
    // followed by BEGIN, which would otherwise hide the commit entirely.
    pub committed: bool,
    pub sequence: u64,
    pub oversized: bool,
    description: bool,
    message: bool,
    message_truncated: bool,
    pub messages: super::super::model::MessageLog,
    payload: Vec<u8>,
    pub descriptions: std::collections::VecDeque<Vec<super::super::results::ColumnDescriptor>>,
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
                self.description = self.header[0] == b'T';
                self.message = matches!(self.header[0], b'N' | b'E' | b'C');
                self.message_truncated = false;
                if self.message {
                    self.payload = Vec::with_capacity((length - 4).min(16384));
                }
                if self.description {
                    if length > 1024 * 1024 || self.descriptions.len() >= 32 {
                        self.oversized = true;
                        return Err(io::ErrorKind::InvalidData.into());
                    }
                    self.payload = Vec::with_capacity(length - 4);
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
                if self.transaction == Some(Transaction::None) {
                    self.transaction_started_at = None;
                } else if self.transaction_started_at.is_none() {
                    self.transaction_started_at = Some(self.submission_started_at);
                }
                self.sequence += 1;
            }
            if self.description {
                self.payload.extend_from_slice(&input[..take]);
            }
            if self.message {
                let kept = take.min(16384usize.saturating_sub(self.payload.len()));
                self.payload.extend_from_slice(&input[..kept]);
                self.message_truncated |= kept < take;
            }
            self.remaining -= take;
            if self.message && self.remaining == 0 {
                // PostgreSQL tags COMMIT, END and COMMIT AND CHAIN alike, and
                // reports ROLLBACK for a COMMIT that found a failed
                // transaction — which leaves the session idle, where the
                // submission's own end state settles it instead. ROLLBACK TO
                // SAVEPOINT carries that same ROLLBACK tag without ending
                // anything, so only this tag is trusted.
                self.committed |= self.header[0] == b'C'
                    && self.payload.strip_suffix(&[0]).unwrap_or(&self.payload) == b"COMMIT";
                if self.header[0] == b'C' {
                    match self.payload.strip_suffix(&[0]).unwrap_or(&self.payload) {
                        b"BEGIN" => {
                            self.transaction_started_at
                                .get_or_insert(self.submission_started_at);
                        }
                        b"COMMIT" => {
                            self.transaction_started_at = None;
                            if let Some(hints) = self.rollback_hints.as_mut() {
                                hints.pop_front();
                            }
                        }
                        b"ROLLBACK" => {
                            let savepoint = self
                                .rollback_hints
                                .as_mut()
                                .and_then(|hints| hints.pop_front())
                                .unwrap_or(true);
                            if !savepoint {
                                self.transaction_started_at = None;
                            }
                        }
                        _ => {}
                    }
                }
                self.messages.push(parse_message(
                    self.header[0],
                    &self.payload,
                    self.message_truncated,
                ));
                self.payload = Vec::new();
            }
            if self.description && self.remaining == 0 {
                let columns = parse_description(&self.payload)?;
                self.descriptions.push_back(columns);
                self.payload = Vec::new();
            }
            input = &input[take..];
        }
        Ok(())
    }
}

fn parse_description(payload: &[u8]) -> io::Result<Vec<super::super::results::ColumnDescriptor>> {
    use super::super::results::ColumnDescriptor;
    let invalid = || io::Error::from(io::ErrorKind::InvalidData);
    if payload.len() < 2 {
        return Err(invalid());
    }
    let count = u16::from_be_bytes(payload[..2].try_into().unwrap()) as usize;
    if count > super::super::results::MAX_COLUMNS {
        return Err(invalid());
    }
    let mut cursor = 2;
    let mut columns = Vec::with_capacity(count);
    for _ in 0..count {
        let end = payload[cursor..]
            .iter()
            .position(|b| *b == 0)
            .ok_or_else(invalid)?
            + cursor;
        if end - cursor > 4096 || end + 19 > payload.len() {
            return Err(invalid());
        }
        let name = std::str::from_utf8(&payload[cursor..end])
            .map_err(|_| invalid())?
            .to_string();
        cursor = end + 1;
        let oid = u32::from_be_bytes(payload[cursor + 6..cursor + 10].try_into().unwrap());
        let modifier = i32::from_be_bytes(payload[cursor + 12..cursor + 16].try_into().unwrap());
        let mut native = tokio_postgres::types::Type::from_oid(oid)
            .map(|t| t.name().to_string())
            .unwrap_or_else(|| format!("oid:{oid}"));
        if modifier >= 4 {
            match oid {
                1700 => {
                    let v = modifier - 4;
                    let precision = (v >> 16) & 65535;
                    let scale = ((v & 2047) ^ 1024) - 1024;
                    native = format!("numeric({precision},{scale})");
                }
                1042 | 1043 => native = format!("{native}({})", modifier - 4),
                _ => {}
            }
        }
        columns.push(ColumnDescriptor {
            name,
            native_type: native,
            native_type_id: Some(oid),
            type_modifier: Some(modifier),
            nullable: None,
            representation: "textOrBinary".into(),
        });
        cursor += 18;
    }
    if cursor != payload.len() {
        return Err(invalid());
    }
    Ok(columns)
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
// Generic over the stream, because the same driver call carries either a socket
// or a forwarded SSH channel. TLS is still terminated against the database's
// own hostname either way: a tunnel changes the route, never who is verified.
impl<S: AsyncRead + AsyncWrite + Unpin + Send + 'static> TlsConnect<S> for ObservedTls {
    type Stream = Observed<postgres_native_tls::TlsStream<S>>;
    type Error = native_tls::Error;
    type Future = Pin<Box<dyn Future<Output = Result<Self::Stream, Self::Error>> + Send>>;
    fn connect(self, stream: S) -> Self::Future {
        Box::pin(async move {
            Ok(Observed {
                inner: self.connector.connect(stream).await?,
                observer: self.observer,
            })
        })
    }
}

/// The two routes a PostgreSQL connection can take. Tunnelled sessions consume
/// the SSH channel itself, so the tunnel opens no local port that another
/// process on this machine could reach.
pub(super) enum Stream {
    Tcp(tokio::net::TcpStream),
    Tunnel(russh::ChannelStream<russh::client::Msg>),
}
macro_rules! route {
    ($self:ident, $inner:ident, $call:expr) => {
        match &mut *$self {
            Stream::Tcp($inner) => $call,
            Stream::Tunnel($inner) => $call,
        }
    };
}
impl AsyncRead for Stream {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        route!(self, inner, Pin::new(inner).poll_read(cx, buf))
    }
}
impl AsyncWrite for Stream {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        route!(self, inner, Pin::new(inner).poll_write(cx, buf))
    }
    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        route!(self, inner, Pin::new(inner).poll_flush(cx))
    }
    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        route!(self, inner, Pin::new(inner).poll_shutdown(cx))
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
impl<S: AsyncRead + AsyncWrite + Unpin + Send + 'static> TlsConnect<S> for CancelTls {
    type Stream = CancelStream<postgres_native_tls::TlsStream<S>>;
    type Error = native_tls::Error;
    type Future = Pin<Box<dyn Future<Output = Result<Self::Stream, Self::Error>> + Send>>;
    fn connect(self, stream: S) -> Self::Future {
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

#[cfg(test)]
mod metadata_tests {
    use super::*;
    #[test]
    fn fragmented_native_description_retains_oid_typmod_for_empty_sets() {
        let mut body = Vec::new();
        body.extend(1i16.to_be_bytes());
        body.extend(b"amount\0");
        body.extend(42u32.to_be_bytes());
        body.extend(2i16.to_be_bytes());
        body.extend(1700u32.to_be_bytes());
        body.extend((-1i16).to_be_bytes());
        body.extend(655366i32.to_be_bytes());
        body.extend(0i16.to_be_bytes());
        let mut frame = vec![b'T'];
        frame.extend(((body.len() + 4) as u32).to_be_bytes());
        frame.extend(body);
        let mut observer = Observer::default();
        for byte in frame {
            observer.feed(&[byte]).unwrap();
        }
        let columns = observer.descriptions.pop_front().unwrap();
        assert_eq!(columns[0].native_type_id, Some(1700));
        assert_eq!(columns[0].type_modifier, Some(655366));
        assert_eq!(columns[0].name, "amount");
        assert_eq!(columns[0].native_type, "numeric(10,2)");
    }
}

#[cfg(test)]
mod message_tests {
    use super::*;
    fn frame(kind: u8, body: &[u8]) -> Vec<u8> {
        let mut out = vec![kind];
        out.extend(((body.len() + 4) as u32).to_be_bytes());
        out.extend(body);
        out
    }
    #[test]
    fn messages_preserve_external_position_and_bound_unicode_notices() {
        let mut observer = Observer::default();
        for b in frame(
            b'E',
            b"SERROR\0C42601\0Msyntax error\0P12\0p99\0qinternal query\0\0",
        ) {
            observer.feed(&[b]).unwrap();
        }
        observer.feed(&frame(b'C', b"UPDATE 7\0")).unwrap();
        let notice = format!("SNOTICE\0C00000\0M{}\0\0", "🙂".repeat(20000));
        for _ in 0..200 {
            observer.feed(&frame(b'N', notice.as_bytes())).unwrap();
        }
        assert_eq!(observer.messages.items[0].position, Some(12));
        assert_eq!(
            observer.messages.items[0].sql_state.as_deref(),
            Some("42601")
        );
        assert_eq!(observer.messages.items[1].text, "UPDATE 7");
        assert!(observer.messages.truncated);
        assert!(observer.messages.items.len() <= 128);
        assert!(
            observer
                .messages
                .items
                .iter()
                .map(|m| m.text.len())
                .sum::<usize>()
                <= 65536
        );
        assert!(observer.messages.items[2].text.starts_with("NOTICE: "));
    }
    #[test]
    fn internal_position_is_never_an_editor_position() {
        let mut observer = Observer::default();
        observer
            .feed(&frame(
                b'E',
                b"SERROR\0C42601\0Minternal\0p99\0qSELECT nope\0\0",
            ))
            .unwrap();
        assert_eq!(observer.messages.items[0].position, None);
    }
}

fn parse_message(kind: u8, payload: &[u8], truncated: bool) -> super::super::model::QueryMessage {
    use super::super::model::QueryMessage;
    if kind == b'C' {
        return QueryMessage {
            kind: crate::queries::model::MessageKind::Command,
            text: String::from_utf8_lossy(payload.strip_suffix(&[0]).unwrap_or(payload))
                .into_owned(),
            sql_state: None,
            position: None,
            truncated,
        };
    }
    let mut severity = String::new();
    let mut text = String::new();
    let mut sql_state = None;
    let mut position = None;
    for field in payload.split(|b| *b == 0).filter(|f| !f.is_empty()) {
        let value = String::from_utf8_lossy(&field[1..]);
        match field[0] {
            b'S' => severity = value.chars().take(32).collect(),
            b'M' => text = value.into_owned(),
            b'C' if value.len() == 5 && value.bytes().all(|b| b.is_ascii_alphanumeric()) => {
                sql_state = Some(value.into_owned())
            }
            b'P' => position = value.parse::<u32>().ok().filter(|p| *p > 0),
            _ => {}
        }
    }
    QueryMessage {
        kind: if kind == b'E' {
            crate::queries::model::MessageKind::Error
        } else {
            crate::queries::model::MessageKind::Notice
        },
        text: format!("{severity}: {text}"),
        sql_state,
        position,
        truncated,
    }
}
