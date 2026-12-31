//! Core I/O port traits for the Sans-I/O Tearleads client engine.
//!
//! Domain and engine modules never depend on `web_sys`, `wasm_bindgen`,
//! browser globals, or OS syscalls. Host runtimes (Web/Capacitor/Electrobun JS
//! adapters or native Rust/Swift/Kotlin bindings) implement these traits or
//! fulfill the corresponding [`crate::execution::HostEffect`] values.

use thiserror::Error;

pub use tearleads_core::canonical::{StringMap, StringSet};

mod sql_columns;

pub use sql_columns::{SqlColumns, SqlRowLayout};

pub use crate::ports_keyring::{
    CreateManifestResult, KeyringManifestStorePort, LocalKeyringManifest, LocalKeyringScope,
    LocalSecretContext, WrappedLocalSecretEnvelope, WrappingKeyHandle, WrappingKeyPort,
};

/// Canonical names of the nine I/O ports exposed by the client engine.
pub const SUPPORTED_PORT_NAMES: [&str; 9] = [
    "StoragePort",
    "HttpPort",
    "WebSocketPort",
    "ClockPort",
    "RngPort",
    "BulkCryptoPort",
    "HostCapabilityPort",
    "WrappingKeyPort",
    "KeyringManifestStorePort",
];

/// Errors returned by host I/O port implementations.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum PortError {
    /// The host capability or backend is unavailable in the current environment.
    #[error("port unavailable: {0}")]
    Unavailable(String),
    /// The storage backend reported a transient lock or busy condition.
    #[error("storage busy: {0}")]
    Busy(String),
    /// The storage backend ran out of disk space or browser storage quota
    /// (`SQLITE_FULL`, `ENOSPC`, `EDQUOT`, or `QuotaExceededError`).
    #[error("storage full: {0}")]
    StorageFull(String),
    /// The storage backend or host call failed permanently for this request.
    #[error("port I/O failed: {0}")]
    Io(String),
    /// A network request ended without a response (offline, DNS failure, dropped
    /// connection, timeout). It says nothing about what the server would answer.
    #[error("network request failed: {0}")]
    Network(String),
    /// The caller supplied malformed arguments to the port.
    #[error("invalid port input: {0}")]
    InvalidInput(String),
    /// Cryptographic authentication or decryption failed.
    #[error("bulk crypto authentication failed: {0}")]
    CryptoFailed(String),
}

impl PortError {
    /// Returns `true` when this error reports exhausted local disk space or
    /// browser storage quota.
    #[must_use]
    pub const fn is_storage_full(&self) -> bool {
        matches!(self, Self::StorageFull(_))
    }
}

/// Typed SQL parameter or column value crossing [`StoragePort`].
#[derive(Debug, Clone, PartialEq)]
pub enum SqlValue {
    /// SQL `NULL`.
    Null,
    /// 64-bit signed integer.
    Integer(i64),
    /// 64-bit floating-point number.
    Real(f64),
    /// UTF-8 text.
    Text(String),
    /// Raw binary blob.
    Blob(Vec<u8>),
}

impl SqlValue {
    /// Human-readable SQLite type tag for diagnostics without formatting column contents.
    #[must_use]
    pub const fn kind_name(value: Option<&Self>) -> &'static str {
        match value {
            None => "missing",
            Some(Self::Null) => "NULL",
            Some(Self::Integer(_)) => "INTEGER",
            Some(Self::Real(_)) => "REAL",
            Some(Self::Text(_)) => "TEXT",
            Some(Self::Blob(_)) => "BLOB",
        }
    }
}

/// One SQL statement with positional bind parameters.
#[derive(Debug, Clone, PartialEq)]
pub struct SqlQuery {
    /// SQL text to execute.
    pub sql: String,
    /// Positional bind parameters matching `?` placeholders.
    pub bindings: Vec<SqlValue>,
}

/// One row returned by a SQL query.
#[derive(Debug, Clone, PartialEq)]
pub struct SqlRow {
    /// Column values keyed by column name. The names are shared by every
    /// row of one result.
    pub columns: SqlColumns,
}

/// Result of executing a [`SqlQuery`] through [`StoragePort`].
#[derive(Debug, Clone, PartialEq, Default)]
pub struct SqlQueryResult {
    /// Rows returned by the query, if any.
    pub rows: Vec<SqlRow>,
    /// Number of rows modified by a write statement, when reported.
    pub rows_affected: u64,
}

/// Target-neutral SQLite storage port (`ExecSqlClientLike` on Web, native
/// `SQLite3MultipleCiphers` on native hosts).
pub trait StoragePort {
    /// Executes one SQL statement and returns its rows and mutation count.
    ///
    /// # Errors
    /// Returns [`PortError::Busy`] on SQLite lock contention or [`PortError::Io`]
    /// on other execution failures.
    fn exec(&mut self, query: &SqlQuery) -> Result<SqlQueryResult, PortError>;

    /// Executes one parameterized SQL statement across multiple binding rows,
    /// returning the cumulative `rows_affected` count.
    ///
    /// Native implementations override this to prepare `sql` once and reuse the
    /// prepared statement across every binding row via `reset` + `clear_bindings`.
    ///
    /// # Errors
    /// Returns the first statement error encountered while executing the rows.
    fn exec_many(&mut self, sql: &str, batch_bindings: &[Vec<SqlValue>]) -> Result<u64, PortError> {
        let mut total_affected = 0_u64;
        for bindings in batch_bindings {
            let result = self.exec(&SqlQuery {
                sql: sql.to_owned(),
                bindings: bindings.clone(),
            })?;
            total_affected = total_affected.saturating_add(result.rows_affected);
        }
        Ok(total_affected)
    }

    /// Executes a sequence of statements atomically inside a `BEGIN` / `COMMIT`
    /// transaction, issuing `ROLLBACK` if any statement fails.
    ///
    /// # Errors
    /// Returns the first statement error after attempting rollback.
    fn exec_batch(&mut self, queries: &[SqlQuery]) -> Result<Vec<SqlQueryResult>, PortError> {
        let begin = SqlQuery {
            sql: "BEGIN".to_owned(),
            bindings: Vec::new(),
        };
        let commit = SqlQuery {
            sql: "COMMIT".to_owned(),
            bindings: Vec::new(),
        };
        let rollback = SqlQuery {
            sql: "ROLLBACK".to_owned(),
            bindings: Vec::new(),
        };

        self.exec(&begin)?;
        let mut results = Vec::with_capacity(queries.len());
        for query in queries {
            match self.exec(query) {
                Ok(result) => results.push(result),
                Err(err) => {
                    let _ = self.exec(&rollback);
                    return Err(err);
                }
            }
        }
        if let Err(err) = self.exec(&commit) {
            let _ = self.exec(&rollback);
            return Err(err);
        }
        Ok(results)
    }
}

/// Forwarding adapter that lets a `&mut S` (`S: StoragePort + ?Sized`) be
/// coerced to `&mut dyn StoragePort` without double-boxing or dropping
/// overridden `exec_many` / `exec_batch` methods.
pub struct StorageRef<'a, S: StoragePort + ?Sized>(pub &'a mut S);

impl<S: StoragePort + ?Sized> core::fmt::Debug for StorageRef<'_, S> {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        f.debug_struct("StorageRef").finish_non_exhaustive()
    }
}

impl<S: StoragePort + ?Sized> StoragePort for StorageRef<'_, S> {
    fn exec(&mut self, query: &SqlQuery) -> Result<SqlQueryResult, PortError> {
        self.0.exec(query)
    }

    fn exec_many(&mut self, sql: &str, batch_bindings: &[Vec<SqlValue>]) -> Result<u64, PortError> {
        self.0.exec_many(sql, batch_bindings)
    }

    fn exec_batch(&mut self, queries: &[SqlQuery]) -> Result<Vec<SqlQueryResult>, PortError> {
        self.0.exec_batch(queries)
    }
}

/// HTTP methods used by Tearleads API requests.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HttpMethod {
    /// HTTP `GET`.
    Get,
    /// HTTP `POST`.
    Post,
    /// HTTP `PUT`.
    Put,
    /// HTTP `PATCH`.
    Patch,
    /// HTTP `DELETE`.
    Delete,
}

/// One HTTP header key-value pair.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HttpHeader {
    /// Header field name.
    pub name: String,
    /// Header field value.
    pub value: String,
}

/// Outgoing HTTP request crossing [`HttpPort`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HttpRequest {
    /// Request method.
    pub method: HttpMethod,
    /// Request path or absolute URL.
    pub url: String,
    /// Request headers.
    pub headers: Vec<HttpHeader>,
    /// Optional request body bytes.
    pub body: Vec<u8>,
}

/// Incoming HTTP response returned by [`HttpPort`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HttpResponse {
    /// HTTP status code (e.g. 200, 402, 409).
    pub status: u16,
    /// Response headers.
    pub headers: Vec<HttpHeader>,
    /// Response body bytes.
    pub body: Vec<u8>,
}

/// Descendant-recitation candidate snapshot persisted across tape replays so
/// local `containers` or `local_intents` edits made while yielded do not alter
/// replay requests and cause tape divergence after a committed mutation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReciteCandidateSnapshot {
    /// Ordered `(container_id, path_ids)` pairs collected when the pass started.
    pub candidates: Vec<(String, Vec<String>)>,
    /// Container IDs that already held an unsynced local create/move intent.
    pub unsynced_structural_ids: Vec<String>,
}

#[path = "ports_transparency.rs"]
mod transparency;
pub use transparency::{
    RecordedIncidentStatus, RecordedTransparencyViolation, TapedIncidentDurability,
    TransparencyStepTape, TransparencyTapeMode, TransparencyTapeSnapshot,
    TransparencyTapeStepState,
};

/// Target-neutral HTTP transport port.
pub trait HttpPort {
    /// Sends one HTTP request and returns its response.
    ///
    /// # Errors
    /// Returns [`PortError::Network`] when no response arrived, and
    /// [`PortError::Io`] when the host rejected the response it received.
    fn send(&mut self, request: &HttpRequest) -> Result<HttpResponse, PortError>;

    /// When the last answer arrived, if this port repeats answers from before. The clock of
    /// whoever repeats their work stands still meanwhile.
    fn answered_at_ms(&self) -> Option<u64> {
        None
    }

    /// How many more HTTP requests this tape-driven port may issue before
    /// reaching its hard workflow step limit (`None` when unbounded).
    /// Implementations replaying a tape must compute this from the current
    /// replay cursor so repeated passes observe identical budgets.
    fn remaining_step_budget(&self) -> Option<usize> {
        None
    }

    /// Returns the next recorded descendant-recitation candidate snapshot when
    /// replaying a tape pass, or `None` on the first execution / non-tape ports.
    fn replay_recite_snapshot(&mut self) -> Option<ReciteCandidateSnapshot> {
        None
    }

    /// Records the descendant-recitation candidate snapshot captured on the
    /// first execution of a tape pass so subsequent replays stay deterministic.
    fn record_recite_snapshot(&mut self, _snapshot: ReciteCandidateSnapshot) {}

    /// Moves the tape-backed transparency snapshot log out of a tape-driven
    /// [`HttpPort`] for one step-machine invocation (`None` on live ports).
    fn take_transparency_tape(&mut self) -> Option<TransparencyStepTape> {
        None
    }

    /// Restores the updated tape-backed transparency snapshot log after a
    /// step-machine invocation.
    fn restore_transparency_tape(&mut self, _tape: TransparencyStepTape) {}
}

/// Lifecycle state of a realtime WebSocket connection.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WebSocketState {
    /// Disconnected / closed.
    Closed,
    /// Opening a new connection.
    Connecting,
    /// Connected and ready to exchange frames.
    Open,
}

/// Message frame carried over [`WebSocketPort`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WebSocketFrame {
    /// UTF-8 text frame (JSON protocol envelopes).
    Text(String),
    /// Raw binary frame.
    Binary(Vec<u8>),
}

/// Target-neutral realtime WebSocket port.
pub trait WebSocketPort {
    /// Returns the current connection state.
    fn state(&self) -> WebSocketState;

    /// Initiates a connection to `url`.
    ///
    /// # Errors
    /// Returns [`PortError::Network`] if the server cannot be reached, and
    /// [`PortError::Io`] if the transport cannot start connecting.
    fn connect(&mut self, url: &str) -> Result<(), PortError>;

    /// Sends one frame over the open socket.
    ///
    /// # Errors
    /// Returns [`PortError::Unavailable`] when the socket is not open.
    fn send(&mut self, frame: WebSocketFrame) -> Result<(), PortError>;

    /// Closes the socket with an optional status code and reason.
    fn close(&mut self, code: Option<u16>, reason: Option<&str>);
}

/// Deterministic wall-clock port for scheduling, watchdogs, and timestamps.
pub trait ClockPort {
    /// Current Unix epoch time in milliseconds.
    fn now_ms(&self) -> u64;
}

/// Cryptographically secure randomness port.
pub trait RngPort {
    /// Fills `dest` with cryptographically strong random bytes.
    ///
    /// # Errors
    /// Returns [`PortError::Unavailable`] if the host CSPRNG fails.
    fn fill_bytes(&mut self, dest: &mut [u8]) -> Result<(), PortError>;
}

/// Forwarding adapter that lets a `&mut R` (`R: RngPort + ?Sized`) be
/// coerced to `&mut dyn RngPort` without double-boxing.
pub struct RngRef<'a, R: RngPort + ?Sized>(pub &'a mut R);

impl<R: RngPort + ?Sized> core::fmt::Debug for RngRef<'_, R> {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        f.debug_struct("RngRef").finish_non_exhaustive()
    }
}

impl<R: RngPort + ?Sized> RngPort for RngRef<'_, R> {
    fn fill_bytes(&mut self, dest: &mut [u8]) -> Result<(), PortError> {
        self.0.fill_bytes(dest)
    }
}

/// Execution backend selected for bulk symmetric cryptography.
///
/// Per #3682 measurement findings, Web targets keep bulk AES-256-GCM on
/// Chromium/WebKit `WebCrypto` while native targets use hardware-accelerated Rust.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BulkCryptoBackend {
    /// Host `WebCrypto` (`crypto.subtle`) fast path for Web/WebView runtimes.
    WebCrypto,
    /// Native Rust implementation with hardware AES-NI / `ARMv8` Crypto.
    NativeRust,
}

/// Swappable bulk cryptographic operations port.
pub trait BulkCryptoPort {
    /// Identifies which backend satisfies this port.
    fn backend(&self) -> BulkCryptoBackend;

    /// Encrypts `plaintext` with AES-256-GCM using a 32-byte key and 12-byte IV.
    ///
    /// # Errors
    /// Returns [`PortError::InvalidInput`] or [`PortError::CryptoFailed`].
    fn aes_256_gcm_seal(
        &self,
        key: &[u8],
        iv: &[u8],
        aad: &[u8],
        plaintext: &[u8],
    ) -> Result<Vec<u8>, PortError>;

    /// Decrypts AES-256-GCM `ciphertext` using a 32-byte key and 12-byte IV.
    ///
    /// # Errors
    /// Returns [`PortError::InvalidInput`] or [`PortError::CryptoFailed`].
    fn aes_256_gcm_open(
        &self,
        key: &[u8],
        iv: &[u8],
        aad: &[u8],
        ciphertext: &[u8],
    ) -> Result<Vec<u8>, PortError>;

    /// Computes a 32-byte SHA-256 digest.
    fn sha256(&self, data: &[u8]) -> [u8; 32];
}

/// Request to persist or share a user-visible file via the host platform.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SaveFileRequest {
    /// Suggested file name including extension.
    pub file_name: String,
    /// MIME type for the file payload.
    pub mime_type: String,
    /// Raw file bytes.
    pub bytes: Vec<u8>,
}

/// Outcome of requesting subscription management on the host platform.
#[cfg(feature = "billing")]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SubscriptionManagementOutcome {
    /// Opened an external billing portal URL.
    ExternalOpened,
    /// Displayed and dismissed a native platform sheet.
    NativeClosed,
}

/// Target-neutral host capability port mirroring `AppHostConfig.ts`.
pub trait HostCapabilityPort {
    /// Returns the static capability matrix declared by the host runtime.
    fn capabilities(&self) -> crate::capabilities::HostCapabilities;

    /// Saves or exports a file through the host platform.
    ///
    /// # Errors
    /// Returns [`PortError::Unavailable`] when the host has no file saver.
    fn save_file(&mut self, request: &SaveFileRequest) -> Result<(), PortError>;

    /// Opens native or external subscription management for `management_url`.
    ///
    /// # Errors
    /// Returns [`PortError::Unavailable`] when billing management is unsupported.
    #[cfg(feature = "billing")]
    fn open_subscription_management(
        &mut self,
        management_url: &str,
    ) -> Result<SubscriptionManagementOutcome, PortError>;

    /// Clears staged native cache files during a device reset.
    ///
    /// # Errors
    /// Returns [`PortError::Io`] if cleanup fails.
    fn clear_native_cache(&mut self) -> Result<(), PortError>;
}
