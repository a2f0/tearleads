#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::panic
)]

use std::io::{Read as _, Write as _};
use std::net::{TcpListener, TcpStream};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::thread;
use std::time::Duration;

use serde_json::{Value, json};
use tungstenite::Message;

#[derive(Clone, Copy)]
pub(crate) enum MockServerMode {
    HealthyRealtime,
    DelayedWsUpgrade {
        ws_delay_ms: u64,
    },
    SessionRefreshRequired,
    ServerError503,
    PaymentRequiredOnMemberships,
    /// Refuses `old_token` with 401 `session_refresh_required`, handles
    /// `/auth/challenge`, `/auth/verify` (returning `new_token`), and
    /// `/auth/logout`, then serves healthy realtime/discovery for `new_token`.
    RenewExpiredToken {
        old_token: &'static str,
        new_token: &'static str,
        user_id: &'static str,
    },
}

pub(crate) fn spawn_mock_api_server(mode: MockServerMode) -> (String, Arc<AtomicBool>) {
    let (origin, stop, _) = spawn_mock_api_server_with_logout_counter(mode);
    (origin, stop)
}

pub(crate) fn spawn_mock_api_server_with_logout_counter(
    mode: MockServerMode,
) -> (String, Arc<AtomicBool>, Arc<AtomicUsize>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    listener.set_nonblocking(true).unwrap();
    let stop = Arc::new(AtomicBool::new(false));
    let stop_flag = Arc::clone(&stop);
    let logout_hits = Arc::new(AtomicUsize::new(0));
    let logout_hits_server = Arc::clone(&logout_hits);

    thread::spawn(move || {
        while !stop_flag.load(Ordering::Acquire) {
            let Ok((mut stream, _)) = listener.accept() else {
                thread::sleep(Duration::from_millis(5));
                continue;
            };
            let _ = stream.set_nonblocking(false);
            let _ = stream.set_read_timeout(Some(Duration::from_secs(3)));
            let stop_conn = Arc::clone(&stop_flag);
            let logout_conn = Arc::clone(&logout_hits_server);
            thread::spawn(move || {
                handle_mock_connection(&mut stream, mode, &stop_conn, &logout_conn);
            });
        }
    });

    (format!("http://{addr}"), stop, logout_hits)
}

fn read_http_request(stream: &mut TcpStream) -> Option<(Vec<u8>, Vec<u8>)> {
    let mut buf = Vec::new();
    let mut chunk = [0_u8; 2048];
    let head_end = loop {
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos + 4;
        }
        let n = stream.read(&mut chunk).ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&chunk[..n]);
        if buf.len() > 64 * 1024 {
            return None;
        }
    };
    let head = buf[..head_end].to_vec();
    let content_len = String::from_utf8_lossy(&head)
        .lines()
        .find_map(|line| {
            let (k, v) = line.split_once(':')?;
            k.eq_ignore_ascii_case("content-length")
                .then(|| v.trim().parse::<usize>().ok())
                .flatten()
        })
        .unwrap_or(0);
    while buf.len() < head_end + content_len {
        let n = stream.read(&mut chunk).ok()?;
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&chunk[..n]);
    }
    let body = buf[head_end..].to_vec();
    Some((head, body))
}

fn build_parent_lanes_response(body: &[u8]) -> String {
    let parsed = serde_json::from_slice::<Value>(body).unwrap_or(Value::Null);
    let results: Vec<Value> = parsed["lanes"]
        .as_array()
        .map(|lanes| {
            lanes
                .iter()
                .map(|lane| {
                    let lid = lane["laneId"].as_str().unwrap_or("");
                    if lane["idsOnly"].as_bool().unwrap_or(false) {
                        json!({
                            "laneId": lid,
                            "idsPage": { "items": [], "hasMore": false, "nextWatermark": Value::Null }
                        })
                    } else {
                        json!({
                            "laneId": lid,
                            "page": { "items": [], "tombstones": [], "hasMore": false, "nextWatermark": Value::Null }
                        })
                    }
                })
                .collect()
        })
        .unwrap_or_default();
    json!({ "results": results }).to_string()
}

fn write_json_response(stream: &mut TcpStream, status: &str, body: &str) {
    let resp = format!(
        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(resp.as_bytes());
    let _ = stream.flush();
}

fn handle_mock_websocket(stream: &mut TcpStream, head: Vec<u8>, stop: &AtomicBool) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    if let Ok(mut ws) = tungstenite::accept_hdr(
        ReplayStream::new(stream, head),
        |_req: &tungstenite::handshake::server::Request,
         resp: tungstenite::handshake::server::Response| Ok(resp),
    ) {
        while !stop.load(Ordering::Acquire) {
            match ws.read() {
                Ok(Message::Text(text)) => {
                    if let Ok(msg) = serde_json::from_str::<Value>(&text)
                        && msg["type"] == "known_containers"
                    {
                        let decl_id = msg["declarationId"].as_str().unwrap_or("decl-1");
                        let cids = msg["containerIds"].clone();
                        let ack = json!({
                            "type": "known_containers_ack",
                            "declarationId": decl_id,
                            "containerIds": cids,
                        });
                        let _ = ws.send(Message::Text(ack.to_string().into()));
                    }
                }
                Ok(Message::Close(_)) | Err(_) => break,
                _ => {}
            }
        }
    }
}

fn handle_mock_connection(
    stream: &mut TcpStream,
    mode: MockServerMode,
    stop: &AtomicBool,
    logout_hits: &AtomicUsize,
) {
    let Some((head, body)) = read_http_request(stream) else {
        return;
    };
    let head_str = String::from_utf8_lossy(&head);
    let first_line = head_str.lines().next().unwrap_or("");
    let path = first_line.split_whitespace().nth(1).unwrap_or("/");

    if head_str.to_ascii_lowercase().contains("upgrade: websocket") {
        if let MockServerMode::DelayedWsUpgrade { ws_delay_ms } = mode {
            thread::sleep(Duration::from_millis(ws_delay_ms));
        }
        handle_mock_websocket(stream, head, stop);
        return;
    }

    if let MockServerMode::RenewExpiredToken {
        old_token,
        new_token,
        user_id,
    } = mode
    {
        if path.starts_with("/auth/challenge") {
            let body = json!({ "challenge": "a".repeat(64) }).to_string();
            write_json_response(stream, "200 OK", &body);
            return;
        }
        if path.starts_with("/auth/verify") {
            let body = json!({
                "authenticated": true,
                "userId": user_id,
                "token": new_token,
                "twoFactorDeviceToken": "tf-renewed-device-token"
            })
            .to_string();
            write_json_response(stream, "200 OK", &body);
            return;
        }
        let has_old_bearer = head_str.lines().any(|line| {
            line.to_ascii_lowercase().starts_with("authorization:") && line.contains(old_token)
        });
        if has_old_bearer && !path.starts_with("/auth/logout") {
            write_json_response(
                stream,
                "401 Unauthorized",
                r#"{"code":"session_refresh_required","error":"expired"}"#,
            );
            return;
        }
    }

    if path.starts_with("/auth/logout") {
        logout_hits.fetch_add(1, Ordering::AcqRel);
        write_json_response(stream, "200 OK", r#"{"revoked":true}"#);
        return;
    }

    if matches!(mode, MockServerMode::ServerError503) {
        write_json_response(
            stream,
            "503 Service Unavailable",
            r#"{"error":"service_unavailable"}"#,
        );
        return;
    }

    if matches!(mode, MockServerMode::SessionRefreshRequired) {
        write_json_response(
            stream,
            "401 Unauthorized",
            r#"{"code":"session_refresh_required","error":"expired"}"#,
        );
        return;
    }

    if path.starts_with("/auth/ws-ticket") {
        write_json_response(stream, "200 OK", r#"{"ticket":"mock-ws-ticket-1"}"#);
    } else if path.starts_with("/containers/parent-lanes/query") {
        let resp = build_parent_lanes_response(&body);
        write_json_response(stream, "200 OK", &resp);
    } else if path.starts_with("/organization-memberships") {
        if matches!(mode, MockServerMode::PaymentRequiredOnMemberships) {
            write_json_response(
                stream,
                "402 Payment Required",
                r#"{"code":"billing_paused","organizationId":"org-pay-live"}"#,
            );
        } else {
            write_json_response(stream, "200 OK", r#"{"memberships":[],"revision":"rev-1"}"#);
        }
    } else {
        write_json_response(stream, "200 OK", r#"{"results":[]}"#);
    }
}

/// Replays already-peeked HTTP upgrade bytes before reading live bytes from `TcpStream`.
struct ReplayStream<'a> {
    inner: &'a mut TcpStream,
    prefix: Vec<u8>,
    offset: usize,
}

impl<'a> ReplayStream<'a> {
    const fn new(inner: &'a mut TcpStream, prefix: Vec<u8>) -> Self {
        Self {
            inner,
            prefix,
            offset: 0,
        }
    }
}

impl std::io::Read for ReplayStream<'_> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if self.offset < self.prefix.len() {
            let rem = &self.prefix[self.offset..];
            let n = rem.len().min(buf.len());
            buf[..n].copy_from_slice(&rem[..n]);
            self.offset += n;
            return Ok(n);
        }
        self.inner.read(buf)
    }
}

impl std::io::Write for ReplayStream<'_> {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.inner.write(buf)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        self.inner.flush()
    }
}
