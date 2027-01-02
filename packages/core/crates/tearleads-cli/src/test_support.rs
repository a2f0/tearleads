use std::collections::{BTreeMap, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

use serde_json::{Value, json};
use tearleads_client::ports::{HttpPort, HttpRequest, HttpResponse, PortError, RngPort};
use tearleads_client::repos::containers::ContainerRecord;
use tearleads_client::repos::documents::{DocumentRecord, DocumentSyncFailure};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::identity::{derive_identity_key_pairs, seed_phrase_from_entropy};
use tearleads_engine::sync::hex_lower;
use tearleads_host::account_store::NativeAccountStore;
use tearleads_host::clock_rng::{NativeClock, NativeRng};
use tearleads_host::http_port::{NativeHttpConfig, NativeHttpPort};
use tearleads_host::identity_index::SavedIdentity;
use tearleads_host::identity_store::RecoveryKeyStore;
use tearleads_host::keychain::{KeychainBackend, MemoryKeychain};
use tearleads_host::targets::TargetName;
use zeroize::Zeroizing;

use crate::args::parse_cli_args;
use crate::error::CliError;
use crate::io_ctx::{CliEnv, CliIo, HttpPortFactory};
use crate::mock_http::{
    MockAccount, MockBody, MockHttpServer, MockListener, MockRequest, has_signed_challenge,
    sign_in_answer, sign_in_fingerprint,
};
use crate::runner::run_cli;
use crate::sync_transfer_doc_read::PulledDocumentSnapshot;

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

    /// A terminal whose user answers the prompts with `secrets` and `lines`.
    pub(crate) fn on_terminal(secrets: &[&str], lines: &[&str]) -> Self {
        Self {
            secrets: secrets.iter().map(|s| (*s).to_owned()).collect(),
            lines: lines.iter().map(|s| (*s).to_owned()).collect(),
            is_tty: true,
            ..Self::new()
        }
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

/// Runs the CLI with `args` on `io`, which holds any secrets, and returns `io` with what was
/// written to it.
pub(crate) fn run_on<K: KeychainBackend, F: HttpPortFactory>(
    env: &mut CliEnv<K, F>,
    mut io: MockIo,
    args: &[&str],
) -> Result<MockIo, CliError> {
    run_cli(&argv(args), env, &mut io)?;
    Ok(io)
}

/// [`run_on`] input that is no terminal and answers the first prompt with `secret`.
pub(crate) fn run_with_secret<K: KeychainBackend, F: HttpPortFactory>(
    env: &mut CliEnv<K, F>,
    secret: &str,
    args: &[&str],
) -> Result<MockIo, CliError> {
    run_on(env, MockIo::with_secret(secret), args)
}

/// Runs the CLI with `args` and returns what it wrote to stdout.
pub(crate) fn run_stdout<K: KeychainBackend, F: HttpPortFactory>(
    env: &mut CliEnv<K, F>,
    args: &[&str],
) -> Result<String, CliError> {
    Ok(run_on(env, MockIo::new(), args)?.stdout_str())
}

/// Runs the CLI with `args` and parses its stdout as JSON.
pub(crate) fn run_json<K: KeychainBackend, F: HttpPortFactory>(
    env: &mut CliEnv<K, F>,
    args: &[&str],
) -> Result<Value, CliError> {
    serde_json::from_str(&run_stdout(env, args)?).map_err(CliError::runtime)
}

pub(crate) struct TempDirGuard(pub(crate) PathBuf);

impl TempDirGuard {
    pub(crate) fn new(prefix: &str) -> Result<Self, CliError> {
        let mut rand = [0_u8; 8];
        let mut rng = NativeRng;
        rng.fill_bytes(&mut rand).map_err(CliError::runtime)?;
        let dir = std::env::temp_dir().join(format!("tearleads-cli-{prefix}-{}", hex_lower(&rand)));
        std::fs::create_dir_all(&dir)?;
        Ok(Self(dir))
    }

    /// A new directory, and the empty data directory that it holds.
    pub(crate) fn with_data_dir(prefix: &str) -> Result<(Self, PathBuf), CliError> {
        let dir = Self::new(prefix)?;
        let data_dir = dir.path().join("data");
        fs::create_dir_all(&data_dir)?;
        Ok((dir, data_dir))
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

impl TestIdentity {
    /// Saves this identity under `label`, as signing in does.
    pub(crate) fn save_in(
        &self,
        key_store: &RecoveryKeyStore<MemoryKeychain>,
        target: TargetName,
        user_id: &str,
        label: &str,
    ) -> Result<(), CliError> {
        let saved = SavedIdentity {
            signing_fingerprint: self.fingerprint.clone(),
            user_id: user_id.to_owned(),
            label: Some(label.to_owned()),
        };
        let _ = key_store.save_identity(target, saved, &Zeroizing::new(self.phrase.clone()))?;
        Ok(())
    }

    /// Opens this identity's store in `data_dir`.
    pub(crate) fn open_store(
        &self,
        data_dir: &Path,
        target: TargetName,
    ) -> Result<NativeAccountStore, CliError> {
        self.open_store_at(data_dir, target, 1_700_000_000_000)
    }

    pub(crate) fn open_store_at(
        &self,
        data_dir: &Path,
        target: TargetName,
        now_ms: i64,
    ) -> Result<NativeAccountStore, CliError> {
        Ok(NativeAccountStore::open_persistent(
            data_dir,
            target,
            &self.fingerprint,
            &self.secret_key,
            now_ms,
        )?)
    }
}

/// An in-memory store of the account that `fingerprint` names.
pub(crate) fn memory_store(fingerprint: &str, now_ms: i64) -> Result<NativeAccountStore, CliError> {
    Ok(NativeAccountStore::open_ephemeral(
        TargetName::Development,
        fingerprint,
        now_ms,
    )?)
}

/// A document to export, without attachments.
pub(crate) fn pulled_document(
    kind: &str,
    title: &str,
    fields: BTreeMap<String, String>,
    rows: Vec<BTreeMap<String, String>>,
) -> PulledDocumentSnapshot {
    PulledDocumentSnapshot {
        document_id: String::new(),
        kind: kind.to_owned(),
        title: title.to_owned(),
        fields,
        rows,
        attachment_count: 0,
    }
}

/// Checks that a command failed with a message that contains `text`.
#[track_caller]
pub(crate) fn assert_refused(err: Option<&CliError>, text: &str) {
    assert!(
        matches!(err, Some(CliError::Runtime(message)) if message.contains(text)),
        "expected a refusal that says {text:?}, got {err:?}"
    );
}

/// Checks that `args` are refused with exit code 2 and a message that contains `text`.
#[track_caller]
pub(crate) fn assert_usage_err(args: &[&str], text: &str) {
    let err = parse_cli_args(&argv(args)).err();
    assert!(
        matches!(err, Some(CliError::Usage(_))),
        "expected a usage error for {args:?}, got {err:?}"
    );
    if let Some(err) = err {
        assert_eq!(err.exit_code(), 2);
        assert!(
            err.to_string().contains(text),
            "expected an error that says {text:?}, got: {err}"
        );
    }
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
    _http: MockHttpServer,
}

impl MockAuthServer {
    /// Serves the sign-ins of `identities`: their fingerprints, users and keys.
    pub(crate) fn start(
        expected_sign_origin: String,
        identities: Vec<(String, String, Vec<u8>)>,
    ) -> Result<Self, CliError> {
        let listener = MockListener::bind()?;
        let sign_origin = listener.sign_origin(expected_sign_origin);
        let logout_calls = Arc::new(AtomicUsize::new(0));
        let fail_logout = Arc::new(AtomicBool::new(false));
        let logouts_bg = Arc::clone(&logout_calls);
        let fail_logout_bg = Arc::clone(&fail_logout);
        Ok(Self {
            origin: listener.origin.clone(),
            logout_calls,
            fail_logout,
            _http: listener.serve(move |request| {
                let (status, answer) = answer_auth_request(
                    request,
                    &sign_origin,
                    &identities,
                    &logouts_bg,
                    &fail_logout_bg,
                );
                (status, MockBody::Json(answer))
            }),
        })
    }
}

fn answer_auth_request(
    request: &MockRequest,
    sign_origin: &str,
    identities: &[(String, String, Vec<u8>)],
    logout_calls: &AtomicUsize,
    fail_logout: &AtomicBool,
) -> (u16, Value) {
    let challenge_hex = "a".repeat(64);
    let signed_in = request.token.starts_with("tok-");
    match (request.method.as_str(), request.path.as_str()) {
        ("POST", "/auth/challenge") => (200, json!({ "challenge": challenge_hex })),
        ("POST", "/auth/verify") => {
            let body = &request.body;
            let user_id = identities
                .iter()
                .find(|(fingerprint, _, _)| fingerprint == sign_in_fingerprint(body))
                .filter(|(_, _, key)| has_signed_challenge(body, sign_origin, &challenge_hex, key))
                .map(|(_, user_id, _)| user_id);
            let token = user_id.map(|user_id| format!("tok-{user_id}"));
            sign_in_answer(
                user_id
                    .zip(token.as_deref())
                    .map(|(user_id, token)| MockAccount {
                        token,
                        user_id,
                        organization_id: "org-personal",
                        root_container_id: "root-1",
                    })
                    .as_ref(),
            )
        }
        ("GET", "/organization-memberships") if signed_in => (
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
        ("POST", "/auth/logout") if signed_in => {
            if fail_logout.load(Ordering::Relaxed) {
                (500, json!({ "error": "logout unavailable" }))
            } else {
                logout_calls.fetch_add(1, Ordering::Relaxed);
                (200, json!({ "ok": true }))
            }
        }
        _ => (404, json!({ "error": "not found" })),
    }
}

/// A CLI environment with `key_store`, the real clock and no tracing.
pub(crate) fn env_with_keys<K: KeychainBackend, F: HttpPortFactory>(
    key_store: RecoveryKeyStore<K>,
    http_factory: F,
    data_dir: Option<PathBuf>,
) -> CliEnv<K, F> {
    CliEnv {
        key_store,
        http_factory,
        data_dir,
        clock: NativeClock,
        rng: NativeRng,
        trace_by_default: false,
    }
}

/// [`env_with_keys`] with no saved identity.
pub(crate) fn empty_env<F: HttpPortFactory>(
    http_factory: F,
    data_dir: Option<PathBuf>,
) -> CliEnv<MemoryKeychain, F> {
    env_with_keys(
        RecoveryKeyStore::new(MemoryKeychain::new()),
        http_factory,
        data_dir,
    )
}

/// A writable top folder that the server has not confirmed.
pub(crate) fn local_folder(
    id: &str,
    organization_id: &str,
    display_name: &str,
    now: &str,
) -> ContainerRecord {
    ContainerRecord {
        id: id.to_owned(),
        organization_id: organization_id.to_owned(),
        parent_id: None,
        metadata_document_id: None,
        system_slot: None,
        display_name: Some(display_name.to_owned()),
        icon: None,
        effective_access_level: "write".to_owned(),
        root_lane_member: true,
        local_created_at: now.to_owned(),
        local_updated_at: now.to_owned(),
        server_created_at: None,
        server_updated_at: None,
    }
}

/// A document that has not been synced.
pub(crate) fn local_document(
    local_id: &str,
    document_id: &str,
    snapshot_end_version: String,
    now: &str,
) -> DocumentRecord {
    DocumentRecord {
        app_kind: "documents".to_owned(),
        local_id: local_id.to_owned(),
        document_id: Some(document_id.to_owned()),
        access_epoch: 1,
        access_state_hash: None,
        effective_access_level: "admin".to_owned(),
        last_commit_lsn: None,
        pending_base_version: None,
        pull_continuation: None,
        peer_salt: None,
        committed_version: None,
        recovery_generation: 0,
        recovery_document_id: None,
        snapshot_end_version,
        restored_from_backup: false,
        sync_failure: DocumentSyncFailure::None,
        updated_at: now.to_owned(),
    }
}

/// Writes `seed` to `dir` as a dataset with no expectations and a valid manifest.
pub(crate) fn write_seed_dataset(dir: &Path, seed: &Value) -> Result<(), CliError> {
    let json_bytes = |value: &Value| serde_json::to_vec_pretty(value).map_err(CliError::runtime);
    let seed_bytes = json_bytes(seed)?;
    let expectations_bytes = b"{}\n";
    fs::create_dir_all(dir.join("tearleads"))?;
    fs::write(dir.join("tearleads/seed.json"), &seed_bytes)?;
    fs::write(dir.join("tearleads/expectations.json"), expectations_bytes)?;
    let manifest = json!({
        "asOf": "2026-10-01",
        "files": [
            {
                "bytes": expectations_bytes.len(),
                "path": "tearleads/expectations.json",
                "sha256": hex_lower(&sha256_bytes(expectations_bytes))
            },
            {
                "bytes": seed_bytes.len(),
                "path": "tearleads/seed.json",
                "sha256": hex_lower(&sha256_bytes(&seed_bytes))
            }
        ]
    });
    fs::write(dir.join("manifest.json"), json_bytes(&manifest)?)?;
    Ok(())
}

pub(crate) fn argv(items: &[&str]) -> Vec<String> {
    items.iter().map(|s| (*s).to_owned()).collect()
}
