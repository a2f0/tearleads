//! Production native [`WebSocketPort`] over `tungstenite` + OS-native TLS,
//! enforcing `wss://` for non-loopback hosts and supporting non-blocking
//! frame polling (`try_recv_frame`) for realtime sync event loops.

use std::fmt;
use std::io::ErrorKind;
use std::net::TcpStream;

use tearleads_client::ports::{PortError, WebSocketFrame, WebSocketPort, WebSocketState};
use tungstenite::protocol::CloseFrame;
use tungstenite::protocol::frame::coding::CloseCode;
use tungstenite::stream::MaybeTlsStream;
use tungstenite::{Message, WebSocket};

use crate::targets::{extract_url_origin, is_loopback_host};

/// Native [`WebSocketPort`] backed by `tungstenite` + OS-native TLS.
pub struct NativeWebSocketPort {
    socket: Option<WebSocket<MaybeTlsStream<TcpStream>>>,
    connected_origin: Option<String>,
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
            .field("connected_origin", &self.connected_origin)
            .finish_non_exhaustive()
    }
}

impl NativeWebSocketPort {
    /// Creates a new disconnected [`NativeWebSocketPort`].
    #[must_use]
    pub const fn new() -> Self {
        Self {
            socket: None,
            connected_origin: None,
        }
    }

    /// Non-blocking poll for the next incoming data frame (`Text` or `Binary`).
    ///
    /// Automatically responds to `Ping` frames with `Pong`, transitions to
    /// [`WebSocketState::Closed`] on `Close`, and returns `Ok(None)` when no
    /// frame is currently buffered on the socket.
    ///
    /// # Errors
    /// Returns [`PortError::Unavailable`] if disconnected or [`PortError::Io`]
    /// on socket failure (closing the socket before returning).
    pub fn try_recv_frame(&mut self) -> Result<Option<WebSocketFrame>, PortError> {
        loop {
            let Some(socket) = self.socket.as_mut() else {
                return Err(PortError::Unavailable("WebSocket is not open".to_owned()));
            };
            match socket.read() {
                Ok(Message::Text(text)) => {
                    return Ok(Some(WebSocketFrame::Text(text.to_string())));
                }
                Ok(Message::Binary(bytes)) => {
                    return Ok(Some(WebSocketFrame::Binary(bytes.to_vec())));
                }
                Ok(Message::Ping(payload)) => {
                    if let Err(err) = socket.send(Message::Pong(payload)) {
                        self.drop_socket();
                        return Err(PortError::Io(format!("WebSocket pong failed: {err}")));
                    }
                }
                Ok(Message::Pong(_) | Message::Frame(_)) => {}
                Ok(Message::Close(_))
                | Err(tungstenite::Error::ConnectionClosed | tungstenite::Error::AlreadyClosed) => {
                    self.drop_socket();
                    return Ok(None);
                }
                Err(tungstenite::Error::Io(err)) if err.kind() == ErrorKind::WouldBlock => {
                    return Ok(None);
                }
                Err(err) => {
                    self.drop_socket();
                    return Err(PortError::Io(format!("WebSocket read failed: {err}")));
                }
            }
        }
    }

    fn drop_socket(&mut self) {
        self.socket = None;
        self.connected_origin = None;
    }
}

fn validate_ws_url(url: &str) -> Result<String, PortError> {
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
    Ok(origin)
}

fn set_socket_nonblocking(stream: &mut MaybeTlsStream<TcpStream>) -> Result<(), PortError> {
    let res = match stream {
        MaybeTlsStream::Plain(tcp) => tcp.set_nonblocking(true),
        MaybeTlsStream::NativeTls(tls) => tls.get_mut().set_nonblocking(true),
        _ => return Ok(()),
    };
    res.map_err(|err| PortError::Io(format!("failed to enable non-blocking WebSocket: {err}")))
}

impl WebSocketPort for NativeWebSocketPort {
    fn state(&self) -> WebSocketState {
        if self.socket.is_some() {
            WebSocketState::Open
        } else {
            WebSocketState::Closed
        }
    }

    fn connect(&mut self, url: &str) -> Result<(), PortError> {
        let origin = validate_ws_url(url)?;
        self.close(None, None);
        let (mut socket, _response) = tungstenite::connect(url)
            .map_err(|err| PortError::Io(format!("WebSocket handshake failed: {err}")))?;
        set_socket_nonblocking(socket.get_mut())?;
        self.socket = Some(socket);
        self.connected_origin = Some(origin);
        Ok(())
    }

    fn send(&mut self, frame: WebSocketFrame) -> Result<(), PortError> {
        let Some(socket) = self.socket.as_mut() else {
            return Err(PortError::Unavailable("WebSocket is not open".to_owned()));
        };
        let msg = match frame {
            WebSocketFrame::Text(text) => Message::Text(text.into()),
            WebSocketFrame::Binary(bytes) => Message::Binary(bytes.into()),
        };
        if let Err(err) = socket.send(msg) {
            self.drop_socket();
            return Err(PortError::Io(format!("WebSocket send failed: {err}")));
        }
        Ok(())
    }

    fn close(&mut self, code: Option<u16>, reason: Option<&str>) {
        if let Some(mut socket) = self.socket.take() {
            let frame = code.map(|c| CloseFrame {
                code: CloseCode::from(c),
                reason: reason.unwrap_or_default().into(),
            });
            let _ = socket.close(frame);
        }
        self.connected_origin = None;
    }
}
