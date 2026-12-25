//! Production native [`WebSocketPort`] over `tungstenite` + `rustls` (`ring`
//! + WebPKI roots), enforcing `wss://` for non-loopback hosts, bounded
//! connect/handshake timeouts, non-blocking `WouldBlock`-safe send/flush, and
//! frame polling (`try_recv_frame`) for realtime sync event loops.

use std::fmt;
use std::io::ErrorKind;
use std::net::{TcpStream, ToSocketAddrs};
use std::time::Duration;

use tearleads_client::ports::{PortError, WebSocketFrame, WebSocketPort, WebSocketState};
use tungstenite::error::ProtocolError;
use tungstenite::handshake::HandshakeError;
use tungstenite::protocol::CloseFrame;
use tungstenite::protocol::frame::coding::CloseCode;
use tungstenite::stream::MaybeTlsStream;
use tungstenite::{Message, WebSocket};

use crate::targets::{extract_url_origin, is_loopback_host};

/// Default TCP connect and WebSocket/TLS handshake timeout (`30s`).
pub const DEFAULT_WS_CONNECT_TIMEOUT_SECS: u64 = 30;
const CLOSE_FLUSH_TIMEOUT_MS: u64 = 100;

/// Explicit non-blocking poll outcome returned by [`NativeWebSocketPort::try_recv_frame`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WebSocketPoll {
    /// A complete `Text` or `Binary` data frame arrived.
    Frame(WebSocketFrame),
    /// Socket is still open and no frame is buffered yet.
    Pending,
    /// Peer closed the connection cleanly; port has transitioned to [`WebSocketState::Closed`].
    Closed,
}

struct ActiveWebSocket {
    socket: WebSocket<MaybeTlsStream<TcpStream>>,
    origin: String,
}

/// Native [`WebSocketPort`] backed by `tungstenite` + `rustls`.
pub struct NativeWebSocketPort {
    connection: Option<ActiveWebSocket>,
    connect_timeout: Duration,
}

impl Default for NativeWebSocketPort {
    fn default() -> Self {
        Self::new()
    }
}

impl fmt::Debug for NativeWebSocketPort {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        // Deliberately omit query strings / tickets from Debug output.
        f.debug_struct("NativeWebSocketPort")
            .field("state", &self.state())
            .field(
                "connected_origin",
                &self.connection.as_ref().map(|c| c.origin.as_str()),
            )
            .field("connect_timeout", &self.connect_timeout)
            .finish_non_exhaustive()
    }
}

impl NativeWebSocketPort {
    /// Creates a new disconnected [`NativeWebSocketPort`] with the default
    /// `30s` connect/handshake timeout.
    #[must_use]
    pub const fn new() -> Self {
        Self::with_timeout(Duration::from_secs(DEFAULT_WS_CONNECT_TIMEOUT_SECS))
    }

    /// Creates a new disconnected [`NativeWebSocketPort`] with an explicit
    /// TCP connect and WebSocket/TLS handshake timeout.
    #[must_use]
    pub const fn with_timeout(connect_timeout: Duration) -> Self {
        Self {
            connection: None,
            connect_timeout,
        }
    }

    /// Flushes any queued outgoing WebSocket frames buffered after non-blocking
    /// backpressure (`WouldBlock` keeps the socket open and returns `Ok(())`).
    ///
    /// # Errors
    /// Returns [`PortError::Unavailable`] if disconnected or [`PortError::Io`]
    /// on fatal write failure.
    pub fn flush(&mut self) -> Result<(), PortError> {
        let Some(conn) = self.connection.as_mut() else {
            return Err(PortError::Unavailable("WebSocket is not open".to_owned()));
        };
        match conn.socket.flush() {
            Ok(()) => Ok(()),
            Err(tungstenite::Error::Io(err)) if err.kind() == ErrorKind::WouldBlock => Ok(()),
            Err(tungstenite::Error::ConnectionClosed | tungstenite::Error::AlreadyClosed) => {
                self.connection = None;
                Err(PortError::Io("WebSocket closed during flush".to_owned()))
            }
            Err(err) => {
                self.connection = None;
                Err(PortError::Io(format!("WebSocket flush failed: {err}")))
            }
        }
    }

    /// Non-blocking poll for the next incoming data frame (`Text` or `Binary`).
    ///
    /// Drains any pending buffered writes (including `tungstenite`'s automatic
    /// `Pong` replies to incoming `Ping` frames), returning:
    /// - [`WebSocketPoll::Frame`] when a data frame arrives,
    /// - [`WebSocketPoll::Pending`] when the socket is still open with no buffered frame,
    /// - [`WebSocketPoll::Closed`] when the peer closed the connection cleanly.
    ///
    /// # Errors
    /// Returns [`PortError::Unavailable`] if already disconnected or
    /// [`PortError::Io`] on socket failure (closing the socket before returning).
    pub fn try_recv_frame(&mut self) -> Result<WebSocketPoll, PortError> {
        self.flush()?;
        loop {
            let Some(conn) = self.connection.as_mut() else {
                return Err(PortError::Unavailable("WebSocket is not open".to_owned()));
            };
            match conn.socket.read() {
                Ok(Message::Text(text)) => {
                    return Ok(WebSocketPoll::Frame(WebSocketFrame::Text(text.to_string())));
                }
                Ok(Message::Binary(bytes)) => {
                    return Ok(WebSocketPoll::Frame(WebSocketFrame::Binary(bytes.to_vec())));
                }
                Ok(Message::Ping(_)) => {
                    // tungstenite already enqueues the matching Pong reply;
                    // trigger a best-effort flush while tolerating WouldBlock.
                    match conn.socket.flush() {
                        Ok(()) => {}
                        Err(tungstenite::Error::Io(err)) if err.kind() == ErrorKind::WouldBlock => {
                        }
                        Err(err) => {
                            self.connection = None;
                            return Err(PortError::Io(format!(
                                "WebSocket pong flush failed: {err}"
                            )));
                        }
                    }
                }
                Ok(Message::Pong(_) | Message::Frame(_)) => {}
                Ok(Message::Close(_)) => {
                    // Best-effort flush of tungstenite's queued Close reply before drop.
                    let _ = conn.socket.flush();
                    self.connection = None;
                    return Ok(WebSocketPoll::Closed);
                }
                Err(tungstenite::Error::ConnectionClosed | tungstenite::Error::AlreadyClosed) => {
                    self.connection = None;
                    return Ok(WebSocketPoll::Closed);
                }
                Err(tungstenite::Error::Io(err)) if err.kind() == ErrorKind::WouldBlock => {
                    return Ok(WebSocketPoll::Pending);
                }
                Err(err) => {
                    self.connection = None;
                    return Err(PortError::Io(format!("WebSocket read failed: {err}")));
                }
            }
        }
    }
}

struct ParsedWsEndpoint {
    origin: String,
    dial_host: String,
    port: u16,
}

fn parse_and_validate_ws_url(url: &str) -> Result<ParsedWsEndpoint, PortError> {
    let (origin, host) =
        extract_url_origin(url).map_err(|e| PortError::InvalidInput(e.to_string()))?;
    let is_wss = origin.starts_with("wss://");
    let is_ws = origin.starts_with("ws://");
    if !is_wss && !is_ws {
        return Err(PortError::InvalidInput(
            "WebSocket transport only allows wss:// or loopback ws:// URLs".to_owned(),
        ));
    }
    if is_ws && !is_loopback_host(&host) {
        return Err(PortError::InvalidInput(format!(
            "refusing plaintext ws:// connection to non-loopback host '{host}'"
        )));
    }
    let authority = origin.split_once("://").map_or("", |(_, a)| a);
    let default_port: u16 = if is_wss { 443 } else { 80 };
    let (dial_host, port) = if let Some(after_bracket) = authority.strip_prefix('[') {
        let (ipv6, tail) = after_bracket
            .split_once(']')
            .ok_or_else(|| PortError::InvalidInput("invalid IPv6 WebSocket host".to_owned()))?;
        let port = match tail.strip_prefix(':') {
            Some(p) => p
                .parse::<u16>()
                .map_err(|_| PortError::InvalidInput("invalid WebSocket port".to_owned()))?,
            None => default_port,
        };
        (ipv6.to_owned(), port)
    } else if let Some((h, p)) = authority.rsplit_once(':') {
        let port = p
            .parse::<u16>()
            .map_err(|_| PortError::InvalidInput("invalid WebSocket port".to_owned()))?;
        (h.to_owned(), port)
    } else {
        (authority.to_owned(), default_port)
    };
    Ok(ParsedWsEndpoint {
        origin,
        dial_host,
        port,
    })
}

fn connect_tcp_with_timeout(
    host: &str,
    port: u16,
    timeout: Duration,
) -> Result<TcpStream, PortError> {
    let addrs: Vec<_> = (host, port)
        .to_socket_addrs()
        .map_err(|err| PortError::Network(format!("WebSocket DNS resolution failed: {err}")))?
        .collect();
    if addrs.is_empty() {
        return Err(PortError::Network(
            "WebSocket DNS resolution returned no addresses".to_owned(),
        ));
    }
    let mut last_err = None;
    for addr in addrs {
        match TcpStream::connect_timeout(&addr, timeout) {
            Ok(stream) => {
                stream.set_read_timeout(Some(timeout)).map_err(|err| {
                    PortError::Io(format!("failed to set handshake read timeout: {err}"))
                })?;
                stream.set_write_timeout(Some(timeout)).map_err(|err| {
                    PortError::Io(format!("failed to set handshake write timeout: {err}"))
                })?;
                return Ok(stream);
            }
            Err(err) => last_err = Some(err),
        }
    }
    Err(PortError::Network(format!(
        "WebSocket TCP connect failed: {}",
        last_err.map_or_else(|| "unknown error".to_owned(), |e| e.to_string())
    )))
}

/// Types a socket failure. A connection that dropped or closed says nothing about
/// what the server would answer; any other error is a refused or invalid exchange.
const fn socket_error(err: &tungstenite::Error, message: String) -> PortError {
    match err {
        tungstenite::Error::Io(_)
        | tungstenite::Error::ConnectionClosed
        | tungstenite::Error::AlreadyClosed
        | tungstenite::Error::Protocol(
            ProtocolError::HandshakeIncomplete
            | ProtocolError::ResetWithoutClosingHandshake
            | ProtocolError::SendAfterClosing,
        ) => PortError::Network(message),
        _ => PortError::Io(message),
    }
}

fn configure_stream_nonblocking(stream: &mut MaybeTlsStream<TcpStream>) -> Result<(), PortError> {
    let tcp = match stream {
        MaybeTlsStream::Plain(tcp) => tcp,
        MaybeTlsStream::Rustls(tls) => tls.get_mut(),
        _ => {
            return Err(PortError::Unavailable(
                "unsupported WebSocket TLS stream variant cannot be set non-blocking".to_owned(),
            ));
        }
    };
    tcp.set_read_timeout(None)
        .map_err(|err| PortError::Io(format!("failed to clear read timeout: {err}")))?;
    tcp.set_write_timeout(None)
        .map_err(|err| PortError::Io(format!("failed to clear write timeout: {err}")))?;
    tcp.set_nonblocking(true)
        .map_err(|err| PortError::Io(format!("failed to enable non-blocking WebSocket: {err}")))
}

impl WebSocketPort for NativeWebSocketPort {
    fn state(&self) -> WebSocketState {
        if self.connection.is_some() {
            WebSocketState::Open
        } else {
            WebSocketState::Closed
        }
    }

    fn connect(&mut self, url: &str) -> Result<(), PortError> {
        let parsed = parse_and_validate_ws_url(url)?;
        self.close(None, None);
        let tcp = connect_tcp_with_timeout(&parsed.dial_host, parsed.port, self.connect_timeout)?;
        let connector = if parsed.origin.starts_with("wss://") {
            let tls_config = crate::tls::shared_rustls_client_config()
                .map_err(|err| PortError::Unavailable(err.to_string()))?;
            tungstenite::Connector::Rustls(tls_config)
        } else {
            tungstenite::Connector::Plain
        };
        let (mut socket, _response) =
            tungstenite::client_tls_with_config(url, tcp, None, Some(connector)).map_err(
                |err| {
                    let message = format!("WebSocket handshake failed: {err}");
                    match err {
                        HandshakeError::Interrupted(_) => PortError::Network(message),
                        HandshakeError::Failure(err) => socket_error(&err, message),
                    }
                },
            )?;
        configure_stream_nonblocking(socket.get_mut())?;
        self.connection = Some(ActiveWebSocket {
            socket,
            origin: parsed.origin,
        });
        Ok(())
    }

    fn send(&mut self, frame: WebSocketFrame) -> Result<(), PortError> {
        let Some(conn) = self.connection.as_mut() else {
            return Err(PortError::Unavailable("WebSocket is not open".to_owned()));
        };
        let msg = match frame {
            WebSocketFrame::Text(text) => Message::Text(text.into()),
            WebSocketFrame::Binary(bytes) => Message::Binary(bytes.into()),
        };
        match conn.socket.send(msg) {
            Ok(()) => Ok(()),
            // On non-blocking sockets, tungstenite queues the frame before
            // flushing; keep the connection open and drain on subsequent polls.
            Err(tungstenite::Error::Io(err)) if err.kind() == ErrorKind::WouldBlock => Ok(()),
            Err(tungstenite::Error::WriteBufferFull(_)) => Err(PortError::Busy(
                "WebSocket write buffer full; retry after flush".to_owned(),
            )),
            Err(err) => {
                self.connection = None;
                Err(socket_error(&err, format!("WebSocket send failed: {err}")))
            }
        }
    }

    fn close(&mut self, code: Option<u16>, reason: Option<&str>) {
        if let Some(mut conn) = self.connection.take() {
            // Switch to bounded blocking mode briefly so the Close frame flushes
            // onto the wire rather than being dropped on WouldBlock.
            let flush_timeout = Duration::from_millis(CLOSE_FLUSH_TIMEOUT_MS);
            match conn.socket.get_mut() {
                MaybeTlsStream::Plain(tcp) => {
                    let _ = tcp.set_nonblocking(false);
                    let _ = tcp.set_write_timeout(Some(flush_timeout));
                }
                MaybeTlsStream::Rustls(tls) => {
                    let _ = tls.get_mut().set_nonblocking(false);
                    let _ = tls.get_mut().set_write_timeout(Some(flush_timeout));
                }
                _ => {}
            }
            let frame = code.map(|c| CloseFrame {
                code: CloseCode::from(c),
                reason: reason.unwrap_or_default().into(),
            });
            let _ = conn.socket.close(frame);
            let _ = conn.socket.flush();
        }
    }
}
