//! Matrix-secrets directory reader, safe exporter, `.env` codec, and
//! passcode/env document mappers (`packages/matrix-secrets` +
//! `packages/cli/src/matrix-secrets` parity).

use std::fmt;

pub(crate) mod documents;
pub(crate) mod env_file;
pub(crate) mod read;
pub(crate) mod write;

/// Maximum secret file size read into memory (`1 MiB`).
pub(crate) const MATRIX_SECRETS_MAX_FILE_BYTES: usize = 1024 * 1024;
/// Maximum cumulative bytes read across an entire matrix-secrets tree (`64 MiB`).
pub(crate) const MATRIX_SECRETS_MAX_TOTAL_BYTES: usize = 64 * 1024 * 1024;
/// Maximum number of entries traversed before refusing the directory.
pub(crate) const MATRIX_SECRETS_MAX_ENTRIES: usize = 10_000;

/// Counts of entries skipped while walking a matrix-secrets directory.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct MatrixSecretsSkipped {
    /// Dot-prefixed entries (`.DS_Store`, `.git`, `.env`, etc.).
    pub(crate) hidden: usize,
    /// Symbolic links inside the tree (never followed).
    pub(crate) links: usize,
    /// Sockets, FIFOs, and device nodes.
    pub(crate) special: usize,
    /// Regular files exceeding `max_file_bytes`.
    pub(crate) too_large: usize,
}

/// Decoded contents of one regular file inside a matrix-secrets directory.
#[derive(Clone, PartialEq, Eq)]
pub(crate) enum MatrixSecretsFileContent {
    /// UTF-8 `.env` file (`app.env`, `app.env.local`, etc.).
    Env(String),
    /// Any other UTF-8 text file without NUL bytes.
    Text(String),
    /// Non-UTF-8 or NUL-containing binary file.
    Binary(Vec<u8>),
}

impl fmt::Debug for MatrixSecretsFileContent {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Env(s) => write!(f, "Env([REDACTED; {} bytes])", s.len()),
            Self::Text(s) => write!(f, "Text([REDACTED; {} bytes])", s.len()),
            Self::Binary(b) => write!(f, "Binary([REDACTED; {} bytes])", b.len()),
        }
    }
}

/// One file read from a matrix-secrets directory.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct MatrixSecretsFile {
    /// Entry filename (single path segment).
    pub(crate) name: String,
    /// Relative `/`-separated path from the tree root.
    pub(crate) path: String,
    /// File modification time as UTC ISO-8601 (`YYYY-MM-DDTHH:MM:SS.mmmZ`).
    pub(crate) modified_at: String,
    /// Classified content.
    pub(crate) content: MatrixSecretsFileContent,
}

/// One directory node in a read matrix-secrets tree.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct MatrixSecretsFolder {
    /// Directory name (basename of canonical root, or child entry name).
    pub(crate) name: String,
    /// Relative `/`-separated path from root (empty for root).
    pub(crate) path: String,
    /// Child subdirectories sorted canonically by name.
    pub(crate) folders: Vec<Self>,
    /// Files in this directory sorted canonically by name.
    pub(crate) files: Vec<MatrixSecretsFile>,
}

/// Result of reading a matrix-secrets directory tree.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct MatrixSecretsTree {
    /// Top-level directory tree.
    pub(crate) root: MatrixSecretsFolder,
    /// Counts of entries left out by reason.
    pub(crate) skipped: MatrixSecretsSkipped,
}

/// File contents ready to write during `export-matrix-secrets`.
#[derive(Clone, PartialEq, Eq)]
pub(crate) enum MatrixSecretsOutputContent {
    /// UTF-8 text written directly.
    Text(String),
    /// Raw binary bytes.
    Binary(Vec<u8>),
}

impl fmt::Debug for MatrixSecretsOutputContent {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Text(s) => write!(f, "Text([REDACTED; {} bytes])", s.len()),
            Self::Binary(b) => write!(f, "Binary([REDACTED; {} bytes])", b.len()),
        }
    }
}

impl MatrixSecretsOutputContent {
    /// Raw bytes to write to disk.
    #[must_use]
    pub(crate) fn as_bytes(&self) -> &[u8] {
        match self {
            Self::Text(text) => text.as_bytes(),
            Self::Binary(bytes) => bytes.as_slice(),
        }
    }
}

/// One file scheduled for writing by `export-matrix-secrets`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct MatrixSecretsOutputFile {
    /// Single-segment output filename.
    pub(crate) name: String,
    /// File payload.
    pub(crate) content: MatrixSecretsOutputContent,
}

/// Directory subtree scheduled for writing by `export-matrix-secrets`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct MatrixSecretsOutputFolder {
    /// Folder display name.
    pub(crate) name: String,
    /// Files in this folder.
    pub(crate) files: Vec<MatrixSecretsOutputFile>,
    /// Child subfolders.
    pub(crate) folders: Vec<Self>,
}
