use std::collections::VecDeque;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::thread;

use serde_json::{Value, json};
use tearleads_client::ports::{HttpPort, HttpRequest, HttpResponse, PortError, RngPort};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::identity::{derive_identity_key_pairs, seed_phrase_from_entropy};
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_core::pqc::ml_dsa87_verify;
use tearleads_engine::sync::crypto::auth_challenge_signing_bytes;
use tearleads_engine::sync::hex_lower;
use tearleads_host::clock_rng::NativeRng;
use tearleads_host::http_port::{NativeHttpConfig, NativeHttpPort};
use tearleads_host::keychain::KeychainBackend;
use zeroize::Zeroizing;

use crate::error::CliError;
use crate::io_ctx::{CliEnv, CliIo, HttpPortFactory};
use crate::runner::run_cli;

pub(crate) struct MockIo {
    pub(crate) secrets: VecDeque<String>,
    pub(crate) lines: VecDeque<String>,
    pub(crate) prompts: Vec<String>,
    pub(crate) stdin_body: String,
    pub(crate) is_tty: bool,
    pub(crate) stdout: Vec<u8>,
    pub(crate) stderr: Vec<String>,
}

impl MockIo {
    pub(crate) fn new() -> Self {
        Self {
            secrets: VecDeque::new(),
            lines: VecDeque::new(),
            prompts: Vec::new(),
            stdin_body: String::new(),
            is_tty: false,
            stdout: Vec::new(),
            stderr: Vec::new(),
        }
    }

    pub(crate) fn with_secret(secret: &str) -> Self {
        let mut io = Self::new();
        io.secrets.push_back(secret.to_owned());
        io
    }

    pub(crate) fn stdout_str(&self) -> String {
        String::from_utf8_lossy(&self.stdout).into_owned()
    }
}

impl CliIo for MockIo {
    fn write_stdout_bytes(&mut self, bytes: &[u8]) -> Result<(), std::io::Error> {
        self.stdout.extend_from_slice(bytes);
        Ok(())
    }

    fn write_stderr_line(&mut self, line: &str) -> Result<(), std::io::Error> {
        self.stderr.push(line.to_owned());
        Ok(())
    }

    fn read_secret(&mut self, _prompt: &str) -> Result<Zeroizing<String>, CliError> {
        self.secrets
            .pop_front()
            .map(Zeroizing::new)
            .ok_or_else(|| CliError::Runtime("no mock secret queued".to_owned()))
    }

    fn read_line(&mut self, prompt: &str) -> Result<String, CliError> {
        self.prompts.push(prompt.to_owned());
        self.lines
            .pop_front()
            .ok_or_else(|| CliError::Runtime("no mock line queued".to_owned()))
    }

    fn read_stdin_to_string(&mut self, max_bytes: usize) -> Result<String, CliError> {
        if self.stdin_body.len() > max_bytes {
            return Err(CliError::Runtime(format!(
                "stdin input exceeds maximum supported size ({max_bytes} bytes)"
            )));
        }
        Ok(self.stdin_body.clone())
    }

    fn stdin_is_terminal(&self) -> bool {
        self.is_tty
    }
}

/// Runs the CLI with `args` and returns what it wrote to stdout.
pub(crate) fn run_stdout<K: KeychainBackend, F: HttpPortFactory>(
    env: &mut CliEnv<K, F>,
    args: &[&str],
) -> Result<String, CliError> {
    let mut io = MockIo::new();
    run_cli(&argv(args), env, &mut io)?;
    Ok(io.stdout_str())
}

/// Runs the CLI with `args` and parses its stdout as JSON.
pub(crate) fn run_json<K: KeychainBackend, F: HttpPortFactory>(
    env: &mut CliEnv<K, F>,
    args: &[&str],
) -> Result<Value, CliError> {
    serde_json::from_str(&run_stdout(env, args)?).map_err(|e| CliError::Runtime(e.to_string()))
}

pub(crate) struct TempDirGuard(pub(crate) PathBuf);

impl TempDirGuard {
    pub(crate) fn new(prefix: &str) -> Result<Self, CliError> {
        let mut rand = [0_u8; 8];
        let mut rng = NativeRng;
        rng.fill_bytes(&mut rand)
            .map_err(|e| CliError::Runtime(e.to_string()))?;
        let dir = std::env::temp_dir().join(format!("tearleads-cli-{prefix}-{}", hex_lower(&rand)));
        std::fs::create_dir_all(&dir)?;
        Ok(Self(dir))
    }

    pub(crate) fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

pub(crate) struct TestIdentity {
    pub(crate) phrase: String,
    pub(crate) fingerprint: String,
    pub(crate) public_key: Vec<u8>,
    pub(crate) secret_key: Zeroizing<Vec<u8>>,
}

pub(crate) fn make_identity(fill: u8) -> Result<TestIdentity, CliError> {
    let entropy = [fill; 32];
    let phrase = seed_phrase_from_entropy(&entropy)?;
    let keys = derive_identity_key_pairs(&entropy)?;
    let fingerprint = hex_lower(&sha256_bytes(&keys.signing_public_key));
    Ok(TestIdentity {
        phrase: phrase.to_string(),
        fingerprint,
        public_key: keys.signing_public_key,
        secret_key: keys.signing_secret_key,
    })
}

pub(crate) struct RewriteOriginPort {
    inner: NativeHttpPort,
    from_origin: String,
    to_origin: String,
}

impl HttpPort for RewriteOriginPort {
    fn send(&mut self, request: &HttpRequest) -> Result<HttpResponse, PortError> {
        let mut rewritten = request.clone();
        if let Some(rest) = rewritten.url.strip_prefix(&self.from_origin) {
            rewritten.url = format!("{}{rest}", self.to_origin);
        }
        self.inner.send(&rewritten)
    }
}

pub(crate) struct LoopbackHttpFactory {
    pub(crate) loopback_origin: String,
    pub(crate) expected_origin: String,
}

impl HttpPortFactory for LoopbackHttpFactory {
    type Port = RewriteOriginPort;

    fn create(&self, api_origin: &str) -> Result<Self::Port, CliError> {
        assert_eq!(api_origin, self.expected_origin);
        let cfg = NativeHttpConfig::new(&self.loopback_origin)?;
        Ok(RewriteOriginPort {
            inner: NativeHttpPort::new(cfg)?,
            from_origin: self.expected_origin.clone(),
            to_origin: self.loopback_origin.clone(),
        })
    }
}

pub(crate) struct MockAuthServer {
    pub(crate) origin: String,
    pub(crate) logout_calls: Arc<AtomicUsize>,
    pub(crate) fail_logout: Arc<AtomicBool>,
    stop: Arc<AtomicBool>,
    handle: Option<thread::JoinHandle<()>>,
}

impl MockAuthServer {
    pub(crate) fn start(
        expected_sign_origin: String,
        identities: Vec<(String, String, Vec<u8>)>,
    ) -> Result<Self, CliError> {
        let listener = TcpListener::bind("127.0.0.1:0")?;
        let addr = listener.local_addr()?;
        listener.set_nonblocking(true)?;
        let origin = format!("http://127.0.0.1:{}", addr.port());
        let logout_calls = Arc::new(AtomicUsize::new(0));
        let fail_logout = Arc::new(AtomicBool::new(false));
        let stop = Arc::new(AtomicBool::new(false));
        let logouts_bg = Arc::clone(&logout_calls);
        let fail_logout_bg = Arc::clone(&fail_logout);
        let stop_bg = Arc::clone(&stop);
        let challenge_hex = "a".repeat(64);
        let sign_origin = if expected_sign_origin.is_empty() {
            origin.clone()
        } else {
            expected_sign_origin
        };

        let handle = thread::spawn(move || {
            while !stop_bg.load(Ordering::Relaxed) {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        let _ = stream.set_nonblocking(false);
                        handle_http_conn(
                            &mut stream,
                            &sign_origin,
                            &challenge_hex,
                            &identities,
                            &logouts_bg,
                            &fail_logout_bg,
                        );
                    }
                    Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(std::time::Duration::from_millis(5));
                    }
                    Err(_) => break,
                }
            }
        });

        Ok(Self {
            origin,
            logout_calls,
            fail_logout,
            stop,
            handle: Some(handle),
        })
    }
}

impl Drop for MockAuthServer {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(h) = self.handle.take() {
            let _ = h.join();
        }
    }
}

fn handle_http_conn(
    stream: &mut std::net::TcpStream,
    sign_origin: &str,
    challenge_hex: &str,
    identities: &[(String, String, Vec<u8>)],
    logout_calls: &AtomicUsize,
    fail_logout: &AtomicBool,
) {
    let Ok(cloned) = stream.try_clone() else {
        return;
    };
    let mut reader = BufReader::new(cloned);
    let mut req_line = String::new();
    if reader.read_line(&mut req_line).is_err() {
        return;
    }
    let mut parts = req_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let path = parts.next().unwrap_or("");
    let mut content_len = 0_usize;
    let mut has_bearer = false;
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line).is_err() || line == "\r\n" || line.is_empty() {
            break;
        }
        let lower = line.to_ascii_lowercase();
        if let Some(v) = lower.strip_prefix("content-length:") {
            content_len = v.trim().parse::<usize>().unwrap_or(0);
        }
        if lower.starts_with("authorization: bearer tok-") {
            has_bearer = true;
        }
    }
    let mut body_bytes = vec![0_u8; content_len];
    if content_len > 0 && reader.read_exact(&mut body_bytes).is_err() {
        return;
    }
    let body_json: Value = serde_json::from_slice(&body_bytes).unwrap_or(Value::Null);

    let (status, resp_json) = match (method, path) {
        ("POST", "/auth/challenge") => (200, json!({ "challenge": challenge_hex })),
        ("POST", "/auth/verify") => {
            verify_auth_req(&body_json, sign_origin, challenge_hex, identities)
        }
        ("GET", "/organization-memberships") if has_bearer => (
            200,
            json!({
                "memberships": [
                    {
                        "organizationId": "org-personal",
                        "name": "Personal\x1b[31mVault",
                        "isPersonalOrganizationOwner": true,
                        "syncPaused": false,
                        "leaveRequestedAt": null
                    },
                    {
                        "organizationId": "org-paused",
                        "name": "Team Ops",
                        "isPersonalOrganizationOwner": false,
                        "syncPaused": true,
                        "leaveRequestedAt": "2026-04-01T00:00:00.000Z"
                    }
                ]
            }),
        ),
        ("POST", "/auth/logout") if has_bearer => {
            if fail_logout.load(Ordering::Relaxed) {
                (500, json!({ "error": "logout unavailable" }))
            } else {
                logout_calls.fetch_add(1, Ordering::Relaxed);
                (200, json!({ "ok": true }))
            }
        }
        _ => (404, json!({ "error": "not found" })),
    };

    let payload = resp_json.to_string();
    let header = format!(
        "HTTP/1.1 {status} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        payload.len()
    );
    let _ = stream.write_all(header.as_bytes());
    let _ = stream.write_all(payload.as_bytes());
    let _ = stream.flush();
}

fn verify_auth_req(
    body_json: &Value,
    sign_origin: &str,
    challenge_hex: &str,
    identities: &[(String, String, Vec<u8>)],
) -> (u16, Value) {
    let fp = body_json
        .get("fingerprint")
        .and_then(Value::as_str)
        .unwrap_or("");
    let sig_b64 = body_json
        .get("signature")
        .and_then(Value::as_str)
        .unwrap_or("");
    let matched = identities.iter().find(|(f, _, _)| f == fp);
    let verified = matched.and_then(|(_, uid, pk)| {
        let sig = decode_canonical_base64(sig_b64)?;
        let msg = auth_challenge_signing_bytes(sign_origin, challenge_hex, fp).ok()?;
        ml_dsa87_verify(&sig, &msg, pk, &[]).then_some(uid.clone())
    });
    match verified {
        Some(uid) => (
            200,
            json!({
                "authenticated": true,
                "token": format!("tok-{uid}"),
                "userId": uid,
                "organizationId": "org-personal",
                "rootContainerId": "root-1",
                "isRoot": false
            }),
        ),
        None => (401, json!({ "error": "invalid signature" })),
    }
}

pub(crate) fn argv(items: &[&str]) -> Vec<String> {
    items.iter().map(|s| (*s).to_owned()).collect()
}
