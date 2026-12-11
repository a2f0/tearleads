//! Pure-Rust `KeePass` 2 (KDBX 3.1 & 4) reader, KDBX 4 writer, passcode
//! bidirectional mappers, and safe `0600` non-overwriting file I/O
//! (`packages/keepass` + `packages/cli/src/keepass` parity).

pub(crate) mod crypto;
pub(crate) mod file_io;
pub(crate) mod kdbx_format;
pub(crate) mod kdbx_header;
pub(crate) mod kdbx_time;
pub(crate) mod kdbx_xml;
pub(crate) mod kdbx_xml_write;
pub(crate) mod passcode_map;
pub(crate) mod streams;
pub(crate) mod xml;

use std::fmt;

use tearleads_client::ports::RngPort;
use tearleads_host::clock_rng::NativeRng;
use zeroize::{Zeroize, Zeroizing};

/// Maximum `.kdbx` file size accepted (`64 MiB`, matching `KEEPASS_MAX_FILE_BYTES`).
pub(crate) const KEEPASS_MAX_FILE_BYTES: usize = 64 * 1024 * 1024;

/// Maximum key file size accepted (`1 MiB`, matching `KEY_FILE_MAX_BYTES`).
pub(crate) const KEEPASS_KEY_FILE_MAX_BYTES: usize = 1024 * 1024;

/// Argon2id parameters used when writing production KDBX 4 exports
/// (`KEEPASS_WRITE_KDF` parity: 64 MiB memory, 10 iterations, 2 lanes).
pub(crate) const KEEPASS_WRITE_KDF: KeepassKdfConfig = KeepassKdfConfig {
    memory_bytes: 64 * 1024 * 1024,
    iterations: 10,
    parallelism: 2,
};

/// KDF parameters for writing a KDBX 4 database (Argon2id).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct KeepassKdfConfig {
    /// Memory cost in bytes (must be a multiple of 1024).
    pub(crate) memory_bytes: u64,
    /// Iteration count (`t_cost`).
    pub(crate) iterations: u64,
    /// Degree of parallelism (`p_cost`).
    pub(crate) parallelism: u32,
}

/// Typed `KeePass` read/write error categories matching `KeepassReadErrorCode`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum KeepassErrorKind {
    /// Missing both password and key file.
    NoCredentials,
    /// Input exceeds `KEEPASS_MAX_FILE_BYTES`.
    TooLarge,
    /// Magic signature is not KDBX 2.x.
    NotKdbx,
    /// Unsupported KDBX version, cipher, KDF, compression, or inner stream.
    Unsupported,
    /// Wrong master password or key file (header HMAC or stream-start mismatch).
    WrongKey,
    /// Truncated, tampered, or malformed KDBX / XML data.
    Corrupt,
}

/// Error returned by `KeePass` KDBX reading or writing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct KeepassError {
    /// Structured error category.
    pub(crate) kind: KeepassErrorKind,
    /// User-facing error message.
    pub(crate) message: String,
}

impl KeepassError {
    pub(crate) fn new(kind: KeepassErrorKind, message: impl Into<String>) -> Self {
        Self {
            kind,
            message: message.into(),
        }
    }
}

impl fmt::Display for KeepassError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for KeepassError {}

/// Credentials supplied to unlock or write a `KeePass` database.
pub(crate) struct KeepassCredentials<'a> {
    /// Optional master password (`None` = omitted, `Some("")` = empty password).
    pub(crate) password: Option<&'a str>,
    /// Optional raw key file bytes (XML v1/v2, 32-byte raw, 64-hex, or arbitrary file).
    pub(crate) key_file: Option<&'a [u8]>,
}

impl fmt::Debug for KeepassCredentials<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("KeepassCredentials")
            .field("has_password", &self.password.is_some())
            .field("has_key_file", &self.key_file.is_some())
            .finish()
    }
}

/// Counts of recycle-bin items skipped during [`read_keepass_database`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct KeepassSkipped {
    /// Entries found inside the recycle bin subtree.
    pub(crate) recycled_entries: usize,
    /// Groups found inside the recycle bin subtree (including the bin itself).
    pub(crate) recycled_groups: usize,
}

/// Non-standard custom string attribute on a `KeePass` entry.
#[derive(Clone, PartialEq, Eq)]
pub(crate) struct KeepassCustomField {
    /// Attribute key name.
    pub(crate) name: String,
    /// Decrypted attribute value.
    pub(crate) value: String,
    /// Whether the attribute was marked `Protected="True"` in `KeePass`.
    pub(crate) protected: bool,
}

impl Drop for KeepassCustomField {
    fn drop(&mut self) {
        self.value.zeroize();
    }
}

impl fmt::Debug for KeepassCustomField {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("KeepassCustomField")
            .field("name", &self.name)
            .field("protected", &self.protected)
            .field(
                "value",
                if self.protected {
                    &"[REDACTED]"
                } else {
                    &self.value
                },
            )
            .finish()
    }
}

/// Attachment metadata summary on a `KeePass` entry.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct KeepassAttachment {
    /// Attachment filename.
    pub(crate) name: String,
    /// Uncompressed attachment byte length.
    pub(crate) byte_length: usize,
}

/// Decrypted `KeePass` entry record.
#[derive(Clone, PartialEq, Eq)]
pub(crate) struct KeepassEntry {
    /// Entry UUID encoded as canonical base64 (16 bytes -> 24 chars).
    pub(crate) id: String,
    /// Entry title (`Title`).
    pub(crate) title: String,
    /// Entry username (`UserName`).
    pub(crate) username: String,
    /// Entry password (`Password`).
    pub(crate) password: String,
    /// Entry URL (`URL`).
    pub(crate) url: String,
    /// Entry notes (`Notes`).
    pub(crate) notes: String,
    /// Entry tags.
    pub(crate) tags: Vec<String>,
    /// UTC ISO-8601 expiry instant when `Expires == True`.
    pub(crate) expires_at: Option<String>,
    /// UTC ISO-8601 creation instant.
    pub(crate) created_at: Option<String>,
    /// UTC ISO-8601 modification instant.
    pub(crate) modified_at: Option<String>,
    /// Extra string fields beyond the five standard ones, in file order.
    pub(crate) custom_fields: Vec<KeepassCustomField>,
    /// Entry attachments (counted and reported as left out).
    pub(crate) attachments: Vec<KeepassAttachment>,
    /// Number of historical entry revisions (counted and reported as left out).
    pub(crate) history_count: usize,
}

impl Drop for KeepassEntry {
    fn drop(&mut self) {
        self.password.zeroize();
        self.notes.zeroize();
    }
}

impl fmt::Debug for KeepassEntry {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("KeepassEntry")
            .field("id", &self.id)
            .field("title", &self.title)
            .field("username", &self.username)
            .field("password", &"[REDACTED]")
            .field("tags", &self.tags)
            .field("custom_fields_count", &self.custom_fields.len())
            .field("attachments_count", &self.attachments.len())
            .field("history_count", &self.history_count)
            .finish_non_exhaustive()
    }
}

/// Decrypted `KeePass` group tree node.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct KeepassGroup {
    /// Group UUID encoded as canonical base64.
    pub(crate) id: String,
    /// Group display name.
    pub(crate) name: String,
    /// Child groups (recycle bin excluded).
    pub(crate) groups: Vec<Self>,
    /// Entries directly in this group.
    pub(crate) entries: Vec<KeepassEntry>,
}

/// Decrypted `KeePass` 2 database.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct KeepassDatabase {
    /// Database name from `<Meta><DatabaseName>`.
    pub(crate) name: String,
    /// Root group.
    pub(crate) root: KeepassGroup,
    /// Recycled groups and entries left out.
    pub(crate) skipped: KeepassSkipped,
}

/// Entry specification for writing a KDBX 4 database.
#[derive(Clone, PartialEq, Eq)]
pub(crate) struct KeepassOutputEntry {
    /// Optional base64 16-byte `KeePass` UUID to preserve.
    pub(crate) id: Option<String>,
    /// Entry title.
    pub(crate) title: String,
    /// Entry username.
    pub(crate) username: String,
    /// Entry password.
    pub(crate) password: String,
    /// Entry URL.
    pub(crate) url: String,
    /// Entry notes.
    pub(crate) notes: String,
    /// Entry tags.
    pub(crate) tags: Vec<String>,
    /// Optional UTC ISO-8601 expiry instant (`None` => does not expire).
    pub(crate) expires_at: Option<String>,
    /// Optional UTC ISO-8601 creation instant (`None` => write timestamp).
    pub(crate) created_at: Option<String>,
    /// Custom fields beyond the five standard ones.
    pub(crate) custom_fields: Vec<KeepassCustomField>,
}

impl Drop for KeepassOutputEntry {
    fn drop(&mut self) {
        self.password.zeroize();
        self.notes.zeroize();
    }
}

impl fmt::Debug for KeepassOutputEntry {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("KeepassOutputEntry")
            .field("id", &self.id)
            .field("title", &self.title)
            .field("password", &"[REDACTED]")
            .finish_non_exhaustive()
    }
}

/// Group tree specification for writing a KDBX 4 database.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct KeepassOutputGroup {
    /// Optional base64 16-byte `KeePass` UUID to preserve.
    pub(crate) id: Option<String>,
    /// Group display name.
    pub(crate) name: String,
    /// Child groups.
    pub(crate) groups: Vec<Self>,
    /// Entries directly in this group.
    pub(crate) entries: Vec<KeepassOutputEntry>,
}

/// Options for writing a KDBX 4 database.
pub(crate) struct KeepassWriteOptions<'a> {
    /// Database metadata name (`<DatabaseName>`).
    pub(crate) name: &'a str,
    /// Master password (may be empty only if `key_file` is supplied).
    pub(crate) password: Option<&'a str>,
    /// Optional key file bytes.
    pub(crate) key_file: Option<&'a [u8]>,
    /// Current UTC ISO-8601 timestamp for write stamps.
    pub(crate) now_iso: &'a str,
    /// Argon2id KDF cost configuration.
    pub(crate) kdf: KeepassKdfConfig,
}

impl fmt::Debug for KeepassWriteOptions<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("KeepassWriteOptions")
            .field("name", &self.name)
            .field("has_password", &self.password.is_some())
            .field("has_key_file", &self.key_file.is_some())
            .field("now_iso", &self.now_iso)
            .field("kdf", &self.kdf)
            .finish()
    }
}

/// Decrypts a `KeePass` 2 database (KDBX 3.1 or 4) using `credentials`, matching
/// `packages/keepass/src/readKeepassDatabase.ts` credential retry and recycle-bin
/// filtering semantics.
///
/// # Errors
/// Returns [`KeepassError`] on size limit, bad signature, unsupported format,
/// wrong password/key file, or corrupt KDBX/XML data.
pub(crate) fn read_keepass_database(
    bytes: &[u8],
    credentials: &KeepassCredentials<'_>,
) -> Result<KeepassDatabase, KeepassError> {
    if bytes.len() > KEEPASS_MAX_FILE_BYTES {
        return Err(KeepassError::new(
            KeepassErrorKind::TooLarge,
            format!(
                "The file is larger than {} MiB.",
                KEEPASS_MAX_FILE_BYTES / (1024 * 1024)
            ),
        ));
    }
    let attempts = build_composite_key_attempts(credentials)?;
    let mut last_err = KeepassError::new(KeepassErrorKind::NoCredentials, "No key was tried.");
    for (idx, composite_key) in attempts.iter().enumerate() {
        match kdbx_format::decrypt_kdbx(bytes, composite_key) {
            Ok(decrypted) => return kdbx_xml::parse_kdbx_xml(decrypted),
            Err(err) if err.kind == KeepassErrorKind::WrongKey && idx + 1 < attempts.len() => {
                last_err = err;
            }
            Err(err) => return Err(err),
        }
    }
    Err(last_err)
}

/// Encrypts `root` as a KDBX 4 (AES-256-CBC, Argon2id, `ChaCha20` inner stream,
/// `GZip`) database file.
///
/// # Errors
/// Returns [`KeepassError`] if credentials are empty, timestamps are invalid,
/// or encryption/compression fails.
pub(crate) fn write_keepass_database(
    root: &KeepassOutputGroup,
    options: &KeepassWriteOptions<'_>,
) -> Result<Vec<u8>, KeepassError> {
    let mut rng = NativeRng;
    write_keepass_database_with_rng(root, options, &mut rng)
}

/// Deterministic-RNG variant of [`write_keepass_database`] for testing.
pub(crate) fn write_keepass_database_with_rng<R: RngPort + ?Sized>(
    root: &KeepassOutputGroup,
    options: &KeepassWriteOptions<'_>,
    rng: &mut R,
) -> Result<Vec<u8>, KeepassError> {
    let pw = options.password.filter(|p| !p.is_empty());
    if pw.is_none() && options.key_file.is_none() {
        return Err(KeepassError::new(
            KeepassErrorKind::NoCredentials,
            "A master password is required.",
        ));
    }
    let composite_key = crypto::build_composite_key(pw, options.key_file)?;
    kdbx_format::encrypt_kdbx4(root, options, &composite_key, rng)
}

fn build_composite_key_attempts(
    credentials: &KeepassCredentials<'_>,
) -> Result<Vec<Zeroizing<[u8; 32]>>, KeepassError> {
    match (credentials.password, credentials.key_file) {
        (None, None) => Err(KeepassError::new(
            KeepassErrorKind::NoCredentials,
            "A master password or key file is required.",
        )),
        (Some(""), None) => Ok(vec![crypto::build_composite_key(Some(""), None)?]),
        (None, Some(kf)) => Ok(vec![crypto::build_composite_key(None, Some(kf))?]),
        (Some(""), Some(kf)) => {
            // Like KeePassXC and `kdbxweb`, try key-file-only first, then empty password + key file.
            Ok(vec![
                crypto::build_composite_key(None, Some(kf))?,
                crypto::build_composite_key(Some(""), Some(kf))?,
            ])
        }
        (Some(pw), kf) => Ok(vec![crypto::build_composite_key(Some(pw), kf)?]),
    }
}
