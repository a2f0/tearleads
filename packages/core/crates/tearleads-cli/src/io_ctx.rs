//! Injectable CLI runtime context (`CliIo`, `CliEnv`), identity key derivation,
//! printable terminal sanitization, and RAII authenticated session execution
//! that always revokes its session token on exit.

use std::fmt;
use std::path::PathBuf;
use std::time::Duration;

use tearleads_client::ports::{ClockPort, HttpPort, RngPort};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::identity::{IdentityKeyPairs, derive_identity_key_pairs, read_seed_phrase};
use tearleads_engine::crdt::derive_peer_id;
use tearleads_engine::sync::auth::{
    AuthenticateOptions, AuthenticatedSession, authenticate_with_signing_key, logout_session,
};
use tearleads_engine::sync::hex_lower;
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_host::account_store::NativeAccountStore;
use tearleads_host::clock_rng::{NativeClock, NativeRng};
use tearleads_host::identity_index::SavedIdentity;
use tearleads_host::identity_store::RecoveryKeyStore;
use tearleads_host::keychain::KeychainBackend;
use tearleads_host::targets::TargetName;
use zeroize::Zeroizing;

use crate::args::GlobalOptions;
use crate::error::CliError;
#[cfg(unix)]
pub(crate) use crate::io_format::EchoOffGuard;
pub(crate) use crate::io_format::{
    MAX_SECRET_BYTES, format_bytes, format_cli_error, printable, read_bounded_secret,
    read_bounded_utf8, short_fingerprint,
};
use crate::trace::{TraceLineWriter, Tracer, TracingHttpPort};

/// Abstract terminal I/O seam for zero-`print_stdout` production output and
/// deterministic in-memory CLI tests.
pub(crate) trait CliIo {
    /// Writes raw bytes to stdout (used by `fs cat` and line writers).
    ///
    /// # Errors
    /// Returns [`std::io::Error`] on write failure.
    fn write_stdout_bytes(&mut self, bytes: &[u8]) -> Result<(), std::io::Error>;

    /// Writes one line (plus trailing `\n`) to stdout.
    ///
    /// # Errors
    /// Returns [`std::io::Error`] on write failure.
    fn write_stdout_line(&mut self, line: &str) -> Result<(), std::io::Error> {
        self.write_stdout_bytes(line.as_bytes())?;
        self.write_stdout_bytes(b"\n")
    }

    /// Writes one line (plus trailing `\n`) to stderr.
    ///
    /// # Errors
    /// Returns [`std::io::Error`] on write failure.
    fn write_stderr_line(&mut self, line: &str) -> Result<(), std::io::Error>;

    /// Reads a secret (recovery key or backup password) with echo disabled when
    /// attached to an interactive TTY, returning a [`Zeroizing`] buffer.
    ///
    /// # Errors
    /// Returns [`CliError`] on I/O failure or empty input.
    fn read_secret(&mut self, prompt: &str) -> Result<Zeroizing<String>, CliError>;

    /// Reads one plain line from stdin (prompting on stderr if interactive).
    ///
    /// # Errors
    /// Returns [`CliError`] on I/O or EOF failure.
    fn read_line(&mut self, prompt: &str) -> Result<String, CliError>;

    /// Reads all remaining UTF-8 text from stdin up to `max_bytes` (used by `fs update-note`).
    ///
    /// # Errors
    /// Returns [`CliError`] on I/O, UTF-8, or size-limit failure.
    fn read_stdin_to_string(&mut self, max_bytes: usize) -> Result<String, CliError>;

    /// Returns `true` when stdin is attached to an interactive terminal.
    fn stdin_is_terminal(&self) -> bool;

    /// Optional live stderr writer for streaming `--trace` output while `self` is borrowed.
    fn live_stderr_writer(&self) -> Option<TraceLineWriter> {
        None
    }
}

/// Factory creating an [`HttpPort`] bound to a validated API origin.
pub(crate) trait HttpPortFactory {
    /// Concrete [`HttpPort`] produced by this factory.
    type Port: HttpPort;

    /// Effective API origin used for `identityTrustDomain` binding and HTTP URLs
    /// in loopback integration tests targeting a local API server with named targets.
    #[cfg(test)]
    fn effective_origin<'a>(&'a self, api_origin: &'a str) -> &'a str {
        api_origin
    }

    /// Constructs a transport bound to `api_origin`.
    ///
    /// # Errors
    /// Returns [`CliError`] if the origin is invalid or transport setup fails.
    fn create(&self, api_origin: &str) -> Result<Self::Port, CliError>;
}

/// Injectable environment uniting Keychain storage, HTTP transport factory,
/// data directory, clock, and RNG.
pub(crate) struct CliEnv<K: KeychainBackend, F: HttpPortFactory> {
    /// Multi-identity recovery key store.
    pub(crate) key_store: RecoveryKeyStore<K>,
    /// HTTP transport factory.
    pub(crate) http_factory: F,
    /// Optional local data directory (`None` forces ephemeral/error where required).
    pub(crate) data_dir: Option<PathBuf>,
    /// Wall clock.
    pub(crate) clock: NativeClock,
    /// OS CSPRNG.
    pub(crate) rng: NativeRng,
    /// Enable tracing by default (`TEARLEADS_TRACE=1`).
    pub(crate) trace_by_default: bool,
}

impl<K: KeychainBackend + fmt::Debug, F: HttpPortFactory> fmt::Debug for CliEnv<K, F> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CliEnv")
            .field("key_store", &self.key_store)
            .field("data_dir", &self.data_dir)
            .finish_non_exhaustive()
    }
}

/// Derived identity key material + normalized BIP-39 phrase + signing fingerprint.
pub(crate) struct DerivedIdentity {
    /// Normalized lowercase single-space BIP-39 recovery key.
    pub(crate) normalized_phrase: Zeroizing<String>,
    /// 64-hex lowercase SHA-256 fingerprint of the ML-DSA-87 signing public key.
    pub(crate) signing_fingerprint: String,
    /// ML-DSA-87 + ML-KEM-1024 key pairs.
    pub(crate) keys: IdentityKeyPairs,
}

tearleads_core::debug_fields! { DerivedIdentity { signing_fingerprint, .. } }

impl DerivedIdentity {
    /// Opens an empty in-memory store of this account.
    pub(crate) fn open_memory_store(
        &self,
        target: TargetName,
        now_ms: i64,
    ) -> Result<NativeAccountStore, CliError> {
        Ok(NativeAccountStore::open_ephemeral(
            target,
            &self.signing_fingerprint,
            now_ms,
        )?)
    }
}

/// Validates a 24-word English BIP-39 recovery key and derives its ML-DSA-87 +
/// ML-KEM-1024 key pairs and SHA-256 signing fingerprint.
///
/// # Errors
/// Returns [`CliError::Runtime`] if the recovery phrase is invalid.
pub(crate) fn derive_identity_from_phrase(raw_phrase: &str) -> Result<DerivedIdentity, CliError> {
    let phrase = read_seed_phrase(raw_phrase).map_err(|err| {
        CliError::Runtime(format!(
            "invalid recovery key ({err:?}): expected a valid 24-word BIP-39 seed phrase"
        ))
    })?;
    let keys = derive_identity_key_pairs(&phrase.entropy)?;
    let signing_fingerprint = hex_lower(&sha256_bytes(&keys.signing_public_key));
    Ok(DerivedIdentity {
        normalized_phrase: phrase.normalized,
        signing_fingerprint,
        keys,
    })
}

/// Resolved credential ready for signing in or opening the local account store.
#[derive(Debug)]
pub(crate) struct LoadedCredential {
    /// Derived ML-DSA-87 / ML-KEM-1024 key material and signing fingerprint.
    pub(crate) derived: DerivedIdentity,
    /// Saved identity metadata when loaded from OS Keychain (`None` for `--key-stdin`).
    pub(crate) saved: Option<SavedIdentity>,
}

impl LoadedCredential {
    /// The user id saved with this identity, if it is a saved one.
    pub(crate) fn user_id(&self) -> Option<&str> {
        self.saved.as_ref().map(|saved| saved.user_id.as_str())
    }
}

/// Resolves the active (or `--identity`) saved identity from Keychain, or reads
/// a one-time recovery key from stdin when `--key-stdin` is set.
///
/// # Errors
/// Returns [`CliError`] if no identity is saved, the recovery key is missing,
/// or the stored fingerprint disagrees with the derived signing public key.
pub(crate) fn resolve_credential<K: KeychainBackend, F: HttpPortFactory, I: CliIo>(
    env: &CliEnv<K, F>,
    global: &GlobalOptions,
    io: &mut I,
) -> Result<LoadedCredential, CliError> {
    if global.key_stdin {
        let secret = io.read_secret("Recovery key: ")?;
        let derived = derive_identity_from_phrase(&secret)?;
        return Ok(LoadedCredential {
            derived,
            saved: None,
        });
    }
    let saved = env
        .key_store
        .resolve_identity(global.target, global.identity.as_deref())?;
    let secret = env
        .key_store
        .read_recovery_key(global.target, &saved.signing_fingerprint)?
        .ok_or_else(|| {
            CliError::Runtime(format!(
                "recovery key for {} is missing from {}; run `tearleads login` again",
                short_fingerprint(&saved.signing_fingerprint),
                env.key_store.label()
            ))
        })?;
    let derived = derive_identity_from_phrase(&secret)?;
    if derived.signing_fingerprint != saved.signing_fingerprint {
        return Err(CliError::Runtime(
            "stored recovery key fingerprint does not match saved identity index".to_owned(),
        ));
    }
    Ok(LoadedCredential {
        derived,
        saved: Some(saved),
    })
}

/// Resolves the API origin for `global` (`--api-url` override or target default).
#[must_use]
pub(crate) fn resolve_api_origin<'a, K: KeychainBackend, F: HttpPortFactory>(
    #[cfg_attr(not(test), allow(unused_variables))] env: &'a CliEnv<K, F>,
    global: &'a GlobalOptions,
) -> &'a str {
    let raw = global
        .api_url
        .as_deref()
        .unwrap_or_else(|| global.target.api_origin());
    #[cfg(test)]
    {
        env.http_factory.effective_origin(raw)
    }
    #[cfg(not(test))]
    {
        raw
    }
}

/// Opens the identity's persistent lock-guarded [`NativeAccountStore`] in
/// `env.data_dir`.
///
/// # Errors
/// Returns [`CliError`] if no data directory is configured or if opening or
/// migrating SQLite/blobs fails.
pub(crate) fn open_account_store<K: KeychainBackend, F: HttpPortFactory>(
    env: &CliEnv<K, F>,
    global: &GlobalOptions,
    cred: &LoadedCredential,
) -> Result<NativeAccountStore, CliError> {
    let now_ms = i64::try_from(env.clock.now_ms()).unwrap_or(i64::MAX);
    let data_dir = env.data_dir.as_deref().ok_or_else(|| {
        CliError::Runtime(
            "no local data directory is configured; set TEARLEADS_DATA_DIR to an absolute path"
                .to_owned(),
        )
    })?;
    Ok(NativeAccountStore::open_persistent(
        data_dir,
        global.target,
        &cred.derived.signing_fingerprint,
        &cred.derived.keys.signing_secret_key,
        now_ms,
    )?)
}

/// Draws a fresh random CRDT peer id.
///
/// # Errors
/// Returns [`CliError`] when the random source fails.
pub(crate) fn random_peer_id<R: RngPort + ?Sized>(rng: &mut R) -> Result<u64, CliError> {
    let mut peer_seed = [0_u8; 32];
    rng.fill_bytes(&mut peer_seed).map_err(CliError::runtime)?;
    Ok(derive_peer_id(&peer_seed))
}

/// Returns `true` when an online command must use an ephemeral in-memory store
/// (`--ephemeral`, `--key-stdin`, `--api-url`, or absent `data_dir`).
#[must_use]
pub(crate) const fn should_use_ephemeral_store<K: KeychainBackend, F: HttpPortFactory>(
    env: &CliEnv<K, F>,
    global: &GlobalOptions,
) -> bool {
    global.ephemeral || global.key_stdin || global.api_url.is_some() || env.data_dir.is_none()
}

/// Refuses `--key-stdin` for a command that also asks for `second_secret`, unless a person types
/// both.
///
/// # Errors
/// Returns [`CliError::Runtime`] if the recovery key would come from a pipe.
pub(crate) fn refuse_two_piped_secrets(
    global: &GlobalOptions,
    io: &impl CliIo,
    command: &str,
    second_secret: &str,
) -> Result<(), CliError> {
    if !global.key_stdin || io.stdin_is_terminal() {
        return Ok(());
    }
    Err(CliError::Runtime(format!(
        "{command} --key-stdin reads the recovery key and then the {second_secret}, so it needs a terminal: piped stdin carries only one of them."
    )))
}

/// Opens an account store for an online command: ephemeral in-memory when
/// [`should_use_ephemeral_store`] holds, otherwise persistent under `StoreLock`.
///
/// # Errors
/// Returns [`CliError`] if SQLite, blob store, or lock setup fails.
pub(crate) fn open_sync_account_store<K: KeychainBackend, F: HttpPortFactory>(
    env: &CliEnv<K, F>,
    global: &GlobalOptions,
    cred: &LoadedCredential,
) -> Result<NativeAccountStore, CliError> {
    if should_use_ephemeral_store(env, global) {
        return open_empty_account_store(env, global, cred);
    }
    open_account_store(env, global, cred)
}

/// Opens an empty in-memory account store, for a command that has to list everything anew.
///
/// # Errors
/// Returns [`CliError`] if SQLite or the blob store cannot be set up.
pub(crate) fn open_empty_account_store<K: KeychainBackend, F: HttpPortFactory>(
    env: &CliEnv<K, F>,
    global: &GlobalOptions,
    cred: &LoadedCredential,
) -> Result<NativeAccountStore, CliError> {
    let now_ms = i64::try_from(env.clock.now_ms()).unwrap_or(i64::MAX);
    cred.derived.open_memory_store(global.target, now_ms)
}

/// Optional environment variable carrying a serialized
/// [`tearleads_core::transparency::TransparencyTrustManifest`] JSON string to
/// enforce online transparency proofs on CLI HTTP traffic.
pub(crate) const TRANSPARENCY_MANIFEST_ENV_VAR: &str = "TEARLEADS_TRANSPARENCY_TRUST_MANIFEST_JSON";

/// Parses a `std::env::var` outcome for [`TRANSPARENCY_MANIFEST_ENV_VAR`],
/// returning `Ok(None)` only when unset or empty and failing closed on
/// non-Unicode or malformed JSON values.
pub(crate) fn parse_transparency_manifest_var(
    var: Result<String, std::env::VarError>,
) -> Result<Option<tearleads_core::transparency::TransparencyTrustManifest>, CliError> {
    let raw = match var {
        Ok(val) => val,
        Err(std::env::VarError::NotPresent) => return Ok(None),
        Err(std::env::VarError::NotUnicode(_)) => {
            return Err(CliError::Runtime(format!(
                "invalid {TRANSPARENCY_MANIFEST_ENV_VAR}: value is not valid UTF-8"
            )));
        }
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    tearleads_core::transparency::parse_transparency_trust_manifest(trimmed)
        .map(Some)
        .map_err(|err| CliError::Runtime(format!("invalid {TRANSPARENCY_MANIFEST_ENV_VAR}: {err}")))
}

/// Parses [`TRANSPARENCY_MANIFEST_ENV_VAR`] when set and non-empty.
pub(crate) fn load_env_transparency_manifest()
-> Result<Option<tearleads_core::transparency::TransparencyTrustManifest>, CliError> {
    parse_transparency_manifest_var(std::env::var(TRANSPARENCY_MANIFEST_ENV_VAR))
}

/// Creates a CLI [`SyncHttpClient`] wired with `manifest` and a tracing
/// 202-preparation backoff hook.
pub(crate) fn new_cli_sync_client_with_manifest<'a, H: HttpPort + ?Sized>(
    api_origin: &str,
    http: &'a mut H,
    clock: &'a NativeClock,
    tracer: &Tracer,
    manifest: Option<tearleads_core::transparency::TransparencyTrustManifest>,
) -> Result<SyncHttpClient<'a, H, NativeClock>, CliError> {
    let mut client = SyncHttpClient::new(api_origin, http, clock)?;
    client.set_transparency_manifest(manifest);
    let wait_tracer = tracer.clone();
    client.set_preparation_wait_hook(move |delay_ms| {
        wait_tracer.event(&format!("waiting {delay_ms}ms for server preparation"));
        std::thread::sleep(Duration::from_millis(delay_ms.min(5_000)));
    });
    Ok(client)
}

/// Creates a CLI [`SyncHttpClient`] wired with any configured transparency
/// trust manifest and a tracing 202-preparation backoff hook.
pub(crate) fn new_cli_sync_client<'a, H: HttpPort + ?Sized>(
    api_origin: &str,
    http: &'a mut H,
    clock: &'a NativeClock,
    tracer: &Tracer,
) -> Result<SyncHttpClient<'a, H, NativeClock>, CliError> {
    new_cli_sync_client_with_manifest(
        api_origin,
        http,
        clock,
        tracer,
        load_env_transparency_manifest()?,
    )
}

/// Signs `client` in with the keys of `derived`.
pub(crate) fn sign_in<H: HttpPort + ?Sized>(
    client: &mut SyncHttpClient<'_, H, NativeClock>,
    rng: &mut NativeRng,
    derived: &DerivedIdentity,
    expected_user_id: Option<&str>,
    tracer: &Tracer,
) -> Result<AuthenticatedSession, CliError> {
    tracer.span("sign in", || {
        authenticate_with_signing_key(
            client,
            rng,
            &derived.keys.signing_public_key,
            &derived.keys.signing_secret_key,
            &AuthenticateOptions {
                user_id: expected_user_id,
                ..AuthenticateOptions::default()
            },
        )
        .map_err(CliError::from)
    })
}

/// Revokes the session of `client`, and warns on stderr if the server refuses.
pub(crate) fn sign_out<H: HttpPort + ?Sized, I: CliIo>(
    client: &mut SyncHttpClient<'_, H, NativeClock>,
    tracer: &Tracer,
    io: &mut I,
) {
    let logout_res = tracer.span("sign out", || {
        logout_session(client).map_err(CliError::from)
    });
    tracer.flush(io);
    if let Err(logout_err) = logout_res {
        let _ = io.write_stderr_line(&printable(&format!(
            "Warning: failed to revoke CLI session via POST /auth/logout: {logout_err}"
        )));
    }
}

/// Runs `work` inside an authenticated ML-DSA-87 API session and always calls
/// `POST /auth/logout` before returning (emitting a warning on stderr if server
/// revocation fails so a lingering bearer token is never hidden silently).
///
/// # Errors
/// Returns [`CliError`] if authentication fails or `work` fails.
pub(crate) fn with_authenticated_session<K, F, I, T, W>(
    env: &mut CliEnv<K, F>,
    api_origin: &str,
    derived: &DerivedIdentity,
    expected_user_id: Option<&str>,
    tracer: &Tracer,
    io: &mut I,
    work: W,
) -> Result<T, CliError>
where
    K: KeychainBackend,
    F: HttpPortFactory,
    I: CliIo,
    W: FnOnce(
        &mut SyncHttpClient<'_, TracingHttpPort<F::Port>, NativeClock>,
        &AuthenticatedSession,
        &mut NativeRng,
    ) -> Result<T, CliError>,
{
    let raw_http = env.http_factory.create(api_origin)?;
    let mut http = TracingHttpPort::new(raw_http, api_origin, tracer.clone());
    let mut client = new_cli_sync_client(api_origin, &mut http, &env.clock, tracer)?;
    let auth = sign_in(&mut client, &mut env.rng, derived, expected_user_id, tracer)?;
    let result = work(&mut client, &auth, &mut env.rng);
    sign_out(&mut client, tracer, io);
    result
}
