//! The HTTP server that the CLI's mock APIs run on, and the answers they share.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;

use serde_json::{Value, json};
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_core::pqc::ml_dsa87_verify;
use tearleads_engine::sync::crypto::auth_challenge_signing_bytes;

use crate::error::CliError;

/// A request, without the query of its path.
pub(crate) struct MockRequest {
    pub(crate) method: String,
    pub(crate) path: String,
    /// The session token, or nothing.
    pub(crate) token: String,
    /// The JSON body, or null.
    pub(crate) body: Value,
}

pub(crate) enum MockBody {
    Json(Value),
    Raw(Vec<u8>),
}

/// A bound address whose requests are not answered yet.
pub(crate) struct MockListener {
    listener: TcpListener,
    pub(crate) origin: String,
}

impl MockListener {
    pub(crate) fn bind() -> Result<Self, CliError> {
        let listener = TcpListener::bind("127.0.0.1:0")?;
        listener.set_nonblocking(true)?;
        let origin = format!("http://127.0.0.1:{}", listener.local_addr()?.port());
        Ok(Self { listener, origin })
    }

    /// The origin that a sign-in has to name: `expected`, or the server's own if empty.
    pub(crate) fn sign_origin(&self, expected: String) -> String {
        if expected.is_empty() {
            self.origin.clone()
        } else {
            expected
        }
    }

    /// Answers each request with `answer`, one at a time, until the server is dropped.
    pub(crate) fn serve<A>(self, answer: A) -> MockHttpServer
    where
        A: Fn(&MockRequest) -> (u16, MockBody) + Send + 'static,
    {
        let stop = Arc::new(AtomicBool::new(false));
        let stop_bg = Arc::clone(&stop);
        let handle = thread::spawn(move || {
            while !stop_bg.load(Ordering::Relaxed) {
                match self.listener.accept() {
                    Ok((mut stream, _)) => {
                        let _ = stream.set_nonblocking(false);
                        if let Some(request) = read_request(&stream) {
                            let (status, body) = answer(&request);
                            write_response(&mut stream, status, body);
                        }
                    }
                    Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(std::time::Duration::from_millis(5));
                    }
                    Err(_) => break,
                }
            }
        });
        MockHttpServer {
            stop,
            handle: Some(handle),
        }
    }
}

/// Runs until it is dropped.
pub(crate) struct MockHttpServer {
    stop: Arc<AtomicBool>,
    handle: Option<thread::JoinHandle<()>>,
}

impl Drop for MockHttpServer {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(h) = self.handle.take() {
            let _ = h.join();
        }
    }
}

fn read_request(stream: &TcpStream) -> Option<MockRequest> {
    let mut reader = BufReader::new(stream.try_clone().ok()?);
    let mut req_line = String::new();
    reader.read_line(&mut req_line).ok()?;
    let mut parts = req_line.split_whitespace();
    let method = parts.next().unwrap_or("").to_owned();
    let raw_path = parts.next().unwrap_or("");
    let path = raw_path.split('?').next().unwrap_or(raw_path).to_owned();
    let mut content_len = 0_usize;
    let mut token = String::new();
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line).is_err() || line.trim_end().is_empty() {
            break;
        }
        let Some((name, value)) = line.split_once(':') else {
            continue;
        };
        if name.eq_ignore_ascii_case("content-length") {
            content_len = value.trim().parse().unwrap_or(0);
        } else if name.eq_ignore_ascii_case("authorization") {
            value
                .trim()
                .strip_prefix("Bearer ")
                .unwrap_or("")
                .clone_into(&mut token);
        }
    }
    let mut body_bytes = vec![0_u8; content_len];
    reader.read_exact(&mut body_bytes).ok()?;
    Some(MockRequest {
        method,
        path,
        token,
        body: serde_json::from_slice(&body_bytes).unwrap_or(Value::Null),
    })
}

fn write_response(stream: &mut TcpStream, status: u16, body: MockBody) {
    let (content_type, payload) = match body {
        MockBody::Json(value) => ("application/json", value.to_string().into_bytes()),
        MockBody::Raw(raw) => ("application/octet-stream", raw),
    };
    let header = format!(
        "HTTP/1.1 {status} OK\r\nContent-Type: {content_type}\r\nX-Tearleads-Api-Version: 7\r\nServer-Timing: total;dur=2.4, db;dur=0.8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        payload.len()
    );
    let _ = stream.write_all(header.as_bytes());
    let _ = stream.write_all(&payload);
    let _ = stream.flush();
}

/// The account that a sign-in opens, and its session's token.
pub(crate) struct MockAccount<'a> {
    pub(crate) token: &'a str,
    pub(crate) user_id: &'a str,
    pub(crate) organization_id: &'a str,
    pub(crate) root_container_id: &'a str,
}

/// The key fingerprint that a sign-in names.
pub(crate) fn sign_in_fingerprint(body: &Value) -> &str {
    body.get("fingerprint")
        .and_then(Value::as_str)
        .unwrap_or_default()
}

/// Whether `public_key` signed `challenge_hex` for `sign_origin` in the sign-in `body`.
pub(crate) fn has_signed_challenge(
    body: &Value,
    sign_origin: &str,
    challenge_hex: &str,
    public_key: &[u8],
) -> bool {
    let signature = body
        .get("signature")
        .and_then(Value::as_str)
        .unwrap_or_default();
    decode_canonical_base64(signature).is_some_and(|sig| {
        auth_challenge_signing_bytes(sign_origin, challenge_hex, sign_in_fingerprint(body))
            .is_ok_and(|msg| ml_dsa87_verify(&sig, &msg, public_key, &[]))
    })
}

/// Opens a session for `account`, or refuses the signature if there is none.
pub(crate) fn sign_in_answer(account: Option<&MockAccount<'_>>) -> (u16, Value) {
    account.map_or_else(
        || (401, json!({ "error": "invalid signature" })),
        |account| {
            (
                200,
                json!({
                    "authenticated": true,
                    "token": account.token,
                    "userId": account.user_id,
                    "organizationId": account.organization_id,
                    "rootContainerId": account.root_container_id,
                    "isRoot": false,
                }),
            )
        },
    )
}
