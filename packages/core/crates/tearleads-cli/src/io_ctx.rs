//! Injectable CLI runtime context (`CliIo`, `CliEnv`), identity key derivation,
//! printable terminal sanitization, and RAII authenticated session execution
//! that always revokes its session token on exit.

use std::fmt::{self, Write as _};
use std::io::Read;
use std::path::PathBuf;

use tearleads_client::ports::{ClockPort, HttpPort};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::identity::{IdentityKeyPairs, derive_identity_key_pairs, read_seed_phrase};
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
use zeroize::Zeroizing;

use crate::args::GlobalOptions;
use crate::error::CliError;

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
}

/// Factory creating an [`HttpPort`] bound to a validated API origin.
pub(crate) trait HttpPortFactory {
    /// Concrete [`HttpPort`] produced by this factory.
    type Port: HttpPort;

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

impl fmt::Debug for DerivedIdentity {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DerivedIdentity")
            .field("signing_fingerprint", &self.signing_fingerprint)
            .finish_non_exhaustive()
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
pub(crate) fn resolve_api_origin(global: &GlobalOptions) -> &str {
    global
        .api_url
        .as_deref()
        .unwrap_or_else(|| global.target.api_origin())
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
    io: &mut I,
    work: W,
) -> Result<T, CliError>
where
    K: KeychainBackend,
    F: HttpPortFactory,
    I: CliIo,
    W: FnOnce(
        &mut SyncHttpClient<'_, F::Port, NativeClock>,
        &AuthenticatedSession,
    ) -> Result<T, CliError>,
{
    let mut http = env.http_factory.create(api_origin)?;
    let mut client = SyncHttpClient::new(api_origin, &mut http, &env.clock)?;
    let auth = authenticate_with_signing_key(
        &mut client,
        &mut env.rng,
        &derived.keys.signing_public_key,
        &derived.keys.signing_secret_key,
        &AuthenticateOptions {
            user_id: expected_user_id,
            two_factor: None,
            two_factor_device_token: None,
        },
    )?;
    let result = work(&mut client, &auth);
    if let Err(logout_err) = logout_session(&mut client) {
        let _ = io.write_stderr_line(&printable(&format!(
            "Warning: failed to revoke CLI session via POST /auth/logout: {logout_err}"
        )));
    }
    result
}

/// Maximum single-line secret size accepted from stdin (`read_secret`, 4 KiB).
pub(crate) const MAX_SECRET_BYTES: usize = 4096;

/// Reads all UTF-8 bytes from `reader` up to `max_bytes` (refusing larger inputs
/// before allocating unbounded memory).
pub(crate) fn read_bounded_utf8<R: Read>(reader: R, max_bytes: usize) -> Result<String, CliError> {
    let cap = u64::try_from(max_bytes).unwrap_or(u64::MAX);
    let mut raw = Vec::new();
    let _ = reader.take(cap.saturating_add(1)).read_to_end(&mut raw)?;
    if raw.len() > max_bytes {
        return Err(CliError::Runtime(format!(
            "stdin input exceeds maximum supported size ({max_bytes} bytes)"
        )));
    }
    String::from_utf8(raw)
        .map_err(|err| CliError::Runtime(format!("stdin input is not valid UTF-8: {err}")))
}

/// Reads a single secret line from `reader` directly into a pre-allocated
/// [`Zeroizing`] byte buffer up to `max_bytes` without intermediate `BufReader`
/// buffering or heap reallocation copies.
pub(crate) fn read_bounded_secret<R: Read>(
    mut reader: R,
    max_bytes: usize,
) -> Result<Zeroizing<String>, CliError> {
    let mut buf = Zeroizing::new(Vec::with_capacity(max_bytes.min(512)));
    let mut byte = [0_u8; 1];
    let mut saw_any = false;
    loop {
        match reader.read(&mut byte) {
            Ok(0) => break,
            Ok(_) => {
                saw_any = true;
                if byte[0] == b'\n' {
                    break;
                }
                if buf.len() >= max_bytes {
                    return Err(CliError::Runtime(format!(
                        "secret input exceeds maximum supported size ({max_bytes} bytes)"
                    )));
                }
                buf.push(byte[0]);
            }
            Err(err) if err.kind() == std::io::ErrorKind::Interrupted => {}
            Err(err) => return Err(CliError::Io(err)),
        }
    }
    if !saw_any {
        return Err(CliError::Runtime(
            "unexpected end of input while reading secret".to_owned(),
        ));
    }
    if buf.last() == Some(&b'\r') {
        let _ = buf.pop();
    }
    let text = String::from_utf8(std::mem::take(&mut *buf))
        .map_err(|_| CliError::Runtime("secret input is not valid UTF-8".to_owned()))?;
    Ok(Zeroizing::new(text))
}

/// Formats any [`CliError`] for terminal stderr output by escaping control
/// characters and Unicode bidirectional overrides from untrusted sources
/// (such as API error messages or archive manifest fields).
#[must_use]
pub(crate) fn format_cli_error(err: &CliError) -> String {
    printable(&err.to_string())
}

/// Short 12-character fingerprint prefix for concise human output (always safe
/// on arbitrary UTF-8 strings, including untrusted archive metadata).
#[must_use]
pub(crate) fn short_fingerprint(fp: &str) -> String {
    fp.chars().take(12).collect()
}

/// Escapes terminal control characters and Unicode bidirectional overrides
/// (`\p{Cc}`, U+200E–U+200F, U+202A–U+202E, U+2066–U+2069) as `\u{xxxx}`,
/// matching `packages/cli/src/printable.ts`.
#[must_use]
pub(crate) fn printable(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        let is_bidi = matches!(
            ch,
            '\u{200E}' | '\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}'
        );
        if ch.is_control() || is_bidi {
            let code = u32::from(ch);
            let _ = write!(out, "\\u{{{code:04x}}}");
        } else {
            out.push(ch);
        }
    }
    out
}

/// Formats a byte count in human-readable IEC units (`bytes`, `KiB`, `MiB`, `GiB`)
/// using pure integer rounding (zero floating-point precision loss).
#[must_use]
pub(crate) fn format_bytes(bytes: u64) -> String {
    const KIB: u128 = 1024;
    const MIB: u128 = 1024 * 1024;
    const GIB: u128 = 1024 * 1024 * 1024;
    if bytes < 1024 {
        return if bytes == 1 {
            "1 byte".to_owned()
        } else {
            format!("{bytes} bytes")
        };
    }
    let n = u128::from(bytes);
    let (denom, unit) = if n < MIB {
        (KIB, "KiB")
    } else if n < GIB {
        (MIB, "MiB")
    } else {
        (GIB, "GiB")
    };
    let tenths = (n * 10 + denom / 2) / denom;
    let whole = tenths / 10;
    let frac = tenths % 10;
    format!("{whole}.{frac} {unit}")
}

/// Safe RAII Unix terminal echo guard over `rustix::termios` (zero `unsafe`,
/// zero subprocess spawning) restoring the original `Termios` on drop.
///
/// Note: because this crate enforces `unsafe_code = "forbid"` and `panic = "abort"`,
/// interrupting an interactive secret prompt with `SIGINT`/`SIGTERM` bypasses `Drop`;
/// run `stty sane` (or `stty echo`) if a terminal is left with echo disabled.
#[cfg(unix)]
#[derive(Debug)]
pub(crate) struct EchoOffGuard {
    original: Option<rustix::termios::Termios>,
}

#[cfg(unix)]
impl EchoOffGuard {
    /// Disables `ECHO` on stdin if attached to a TTY, returning a guard that
    /// restores the original terminal mode when dropped.
    #[must_use]
    pub(crate) fn disable_stdin() -> Self {
        use rustix::termios::{LocalModes, OptionalActions, tcgetattr, tcsetattr};
        let stdin = std::io::stdin();
        let Ok(original) = tcgetattr(&stdin) else {
            return Self { original: None };
        };
        let mut muted = original.clone();
        muted.local_modes.remove(LocalModes::ECHO);
        if tcsetattr(&stdin, OptionalActions::Now, &muted).is_err() {
            return Self { original: None };
        }
        Self {
            original: Some(original),
        }
    }
}

#[cfg(unix)]
impl Drop for EchoOffGuard {
    fn drop(&mut self) {
        if let Some(ref original) = self.original {
            use rustix::termios::{OptionalActions, tcsetattr};
            let stdin = std::io::stdin();
            let _ = tcsetattr(&stdin, OptionalActions::Now, original);
        }
    }
}
