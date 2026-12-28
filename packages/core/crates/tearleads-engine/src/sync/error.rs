//! Error types for the Rust imperative sync engine.

use serde_json::Value;
use tearleads_client::ports::{HttpHeader, HttpResponse, PortError};
use tearleads_client::repos::RepoError;
use tearleads_core::CoreError;
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::KeyingRefusal;
use thiserror::Error;

use super::http::json_body::parse_json_body;
use super::recipient_checkpoints::Recipient;
use crate::blobs::BlobError;
use crate::crdt::EngineCrdtError;

#[path = "error_types.rs"]
mod error_types;
#[cfg(feature = "billing")]
pub use error_types::PaymentRequiredError;
pub(crate) use error_types::run_best_effort_savepoint;
pub use error_types::{
    BlobExceedsHydrationLimitError, HttpStatusError, PreparationExhaustedError,
    SessionActorChangedError, TwoFactorRequiredError,
};

#[path = "own_device_fault.rs"]
mod own_device_fault;
pub use own_device_fault::OwnDeviceFault;

/// Sentinel `PortError::Io` payload emitted by step-driven tape HTTP ports
/// when pausing execution until the host delivers an HTTP response.
pub const STEP_HTTP_YIELD_MARKER: &str = "__tearleads_step_http_yield__";

/// Structured error returned by sync transport, cryptographic verification,
/// identity/device-chain sync, and principal policy sync.
#[derive(Debug, Error)]
pub enum SyncError {
    /// Non-2xx HTTP response carrying structured server error metadata.
    #[error(transparent)]
    HttpStatus(Box<HttpStatusError>),
    /// HTTP `402` billing/payment-required pause for an organization.
    #[cfg(feature = "billing")]
    #[error(transparent)]
    PaymentRequired(Box<PaymentRequiredError>),
    /// Authentication requires a two-factor code or is rate-limited (`401`/`429`).
    #[error(transparent)]
    TwoFactorRequired(Box<TwoFactorRequiredError>),
    /// HTTP `403` `account_deleted` (terminal for this account/session).
    #[error("account deleted: {0}")]
    AccountDeleted(String),
    /// HTTP `403` `account_suspended` (terminal for this account/session).
    #[error("account suspended: {0}")]
    AccountSuspended(String),
    /// Server remained in `202 principal_history_preparation_pending` past max retries.
    #[error(transparent)]
    PreparationExhausted(Box<PreparationExhaustedError>),
    /// Server `503` did NOT prove `principal_history_preparation_unavailable` + `committed: false`.
    /// Preserves the underlying [`SyncError`] (`status`, `code`, `retry_after_ms`, `body`).
    #[error("ambiguous 503 during principal history preparation (rollback unproven): {0}")]
    AmbiguousPreparationOutcome(Box<SyncError>),
    /// Session retry violated `SessionRetryIdentity.tla` by switching actors.
    #[error(transparent)]
    SessionActorChanged(Box<SessionActorChangedError>),
    /// Cryptographic keying verifier or ML-DSA-87 obligation refused the artifact.
    #[error("keying verification refused ({:?}): {}", .0.kind, .0.message)]
    Keying(KeyingRefusal),
    /// Low-level cryptographic primitive failure (AEAD, KEM, HKDF, key length, commitment).
    #[error("crypto error: {0}")]
    Crypto(String),
    /// Malformed wire JSON, missing required field, or violated protocol invariant.
    #[error("protocol error: {0}")]
    Protocol(String),
    /// Container writer projection omitted its `metadataDocument` payload.
    #[error("container {container_id} metadataDocument missing")]
    MetadataDocumentMissing {
        /// Container whose metadata document was omitted by the projection response.
        container_id: String,
    },
    /// Server reported `404 document_not_found`, without a purge proof that this device can follow.
    #[error("Remote document deletion is missing its signed purge proof")]
    MissingPurgeProof,
    /// Server returned an empty device chain for a registered account.
    ///
    /// Registration commits version 1 atomically with the user, so an honest
    /// server never serves an empty chain; refusing prevents a dishonest server
    /// from splitting the account into a second root-signed history.
    #[error("The server returned no device history for this account; refusing to start a new one.")]
    EmptyDeviceChain,
    /// This install must not change its user's devices.
    #[error(transparent)]
    OwnDevice(#[from] OwnDeviceFault),
    /// Stale ancestor KEK cannot be repaired by this caller (`ContainerKekRepairInaccessibleError`).
    #[error("container KEK repair inaccessible for container {container_id}")]
    ContainerKekRepairInaccessible {
        /// Stale container ID that this caller cannot rekey.
        container_id: String,
    },
    /// A folder on the path needs a new key before anything is encrypted for it.
    #[error("container {container_id} needs a new key before anything is encrypted for it")]
    ContainerKekRepairRequired {
        /// The folder whose key was made under an older key of the folder above.
        container_id: String,
    },
    /// Author lacks required `write` or `admin` access on the verified container path.
    #[error("container author lacks required access: {0}")]
    ContainerAuthorAccess(String),
    /// Caller does not hold any key able to unwrap the container's KEK on the path.
    #[error("container KEK target unreachable for container {container_id}")]
    ContainerKekTargetUnreachable {
        /// Container ID whose KEK could not be unwrapped.
        container_id: String,
    },
    /// Rebuilt keyring override omits an epoch named by signed lineage (retryable, not tampering).
    #[error(
        "container rekey keyring override omits an epoch the container's signed lineage names; rebuild from current log"
    )]
    ContainerKeyringOverrideStale,
    /// A key was about to be wrapped for a state this device has moved past.
    #[error("the state held for {0} is stale")]
    RecipientBehind(Recipient),
    /// A folder about to get a new key is shared with people whose key this device lacks, or
    /// holds only an older one of than the folder names. Each comes with the device states
    /// that the verified folder names.
    #[error("the keys of the people {0:?} have to be read first")]
    PeopleUnread(Box<StringMap<Vec<String>>>),
    /// Somebody replaced their key, and the folder has to get a new one before it is shared
    /// with them again. It could not now but may later, so nothing was shared. A reason that
    /// means more than that is returned by itself.
    #[error("container {container_id} was not shared, as it got no new key: {reason}")]
    FolderKeyNotRenewed {
        /// The folder that was to be shared.
        container_id: String,
        /// Why it got no key.
        reason: Box<SyncError>,
    },
    /// Folders that get a new key with another one are signed by somebody whose key this
    /// device lacks.
    #[error("the signers of the folders {0:?} have to be read first")]
    SignersUnread(Vec<String>),
    /// Somebody was about to come into the organization with a group, and another admin
    /// may have removed them since this device last read who is in it.
    #[error(
        "The organization's members have changed, so nobody was added. \
         Check who is a member, then try again."
    )]
    MembersChanged,
    /// The signed state of a folder or note that a listing names could not be read
    /// or used yet. The user has not asked for it, so it is no refusal.
    #[error("what a listing names is read again later: {0}")]
    ReadDeferred(String),
    /// Container path exceeds `MAX_CONTAINER_PATH_LENGTH` (`container_path_too_deep`).
    #[error("container path exceeds maximum depth")]
    ContainerPathTooDeep,
    /// Rotation or structural change exceeds `MAX_ROTATION_CONTAINER_REKEYS` (`container_carried_rekey_limit_reached`).
    #[error("container carried rekey limit reached")]
    ContainerCarriedRekeyLimit,
    /// The destination of a folder move is the folder itself or lies inside it.
    #[error("a folder cannot be moved into itself or a folder inside it")]
    ContainerMoveCycle,
    /// The folder's signed head takes away the role it was chosen by. Nothing was sent.
    #[error("the folder is not the system folder it was listed as")]
    FolderRoleRefuted,
    /// The work waits until the user agrees with the signed place of the folder.
    #[error("the folder is signed in a place that the user has not seen")]
    HeldByPlace,
    /// Attachment blob exceeds the runtime's local hydration limit (terminal for this host).
    #[error(transparent)]
    BlobExceedsHydrationLimit(Box<BlobExceedsHydrationLimitError>),
    /// `tearleads-core` envelope/PQC/canonicalization error.
    #[error(transparent)]
    Core(#[from] CoreError),
    /// Underlying I/O port error (`HttpPort`, `WebSocketPort`, `StoragePort`, `RngPort`, `BulkCryptoPort`).
    #[error(transparent)]
    Port(#[from] PortError),
    /// SQLite repository error (including `RollbackDetected`, `EquivocationDetected`, `OwnershipMismatch`).
    #[error(transparent)]
    Repo(#[from] RepoError),
    /// Blob store error.
    #[error(transparent)]
    Blob(#[from] BlobError),
    /// Loro CRDT runtime error.
    #[error(transparent)]
    Crdt(#[from] EngineCrdtError),
}

#[cfg(target_pointer_width = "32")]
const _: () = assert!(std::mem::size_of::<SyncError>() <= 24);

impl From<KeyingRefusal> for SyncError {
    fn from(refusal: KeyingRefusal) -> Self {
        Self::Keying(refusal)
    }
}

impl SyncError {
    /// Returns `true` when this error is the internal yield sentinel emitted by
    /// step-driven tape HTTP ports while waiting for the host to deliver an answer.
    #[must_use]
    pub fn is_step_http_yield(&self) -> bool {
        matches!(self, Self::Port(PortError::Io(text)) if text == STEP_HTTP_YIELD_MARKER)
    }

    /// Returns `true` when this error stems from exhausted local disk space or
    /// browser storage quota.
    #[must_use]
    pub fn is_storage_full(&self) -> bool {
        match self {
            Self::Port(err) => err.is_storage_full(),
            Self::Repo(err) => err.is_storage_full(),
            Self::Blob(err) => err.is_storage_full(),
            Self::FolderKeyNotRenewed { reason, .. } => reason.is_storage_full(),
            Self::AmbiguousPreparationOutcome(inner) => inner.is_storage_full(),
            _ => false,
        }
    }

    /// Returns `true` when sending best-effort follow-up requests (such as
    /// descendant re-citations for already-committed mutations) would be futile
    /// or unsafe because the transport, session, database, or server is
    /// unavailable, or the step tape is yielding.
    #[must_use]
    pub fn blocks_best_effort_followup(&self) -> bool {
        #[cfg(feature = "billing")]
        if matches!(self, Self::PaymentRequired(_)) {
            return true;
        }
        self.is_step_http_yield()
            || self.is_storage_full()
            || matches!(
                self,
                Self::Port(_)
                    | Self::Repo(_)
                    | Self::TwoFactorRequired(_)
                    | Self::AccountDeleted(_)
                    | Self::AccountSuspended(_)
                    | Self::SessionActorChanged(_)
            )
            || matches!(
                self,
                Self::HttpStatus(http) if matches!(http.status, 401 | 402 | 408 | 429 | 500..=599)
            )
    }

    /// Returns `true` when the request got no answer from the server, so the
    /// failure is neither a refusal nor a local fault and a retry may succeed.
    #[must_use]
    pub const fn is_transport_failure(&self) -> bool {
        matches!(self, Self::Port(PortError::Network(_)))
    }

    /// Returns `true` when the failure is temporary (no answer, rate limit, `5xx`,
    /// `202` preparation pending, expired session, a recipient, a listed folder or
    /// the members to read again, or a folder to rekey first), so the engine retries it without a
    /// user-facing refusal code.
    #[must_use]
    pub const fn is_transient_failure(&self) -> bool {
        match self {
            Self::Port(PortError::Network(_))
            | Self::PreparationExhausted(_)
            | Self::AmbiguousPreparationOutcome(_)
            | Self::RecipientBehind(_)
            | Self::PeopleUnread(_)
            | Self::SignersUnread(_)
            | Self::MembersChanged
            | Self::ReadDeferred(_)
            | Self::ContainerKekRepairRequired { .. } => true,
            Self::HttpStatus(http) => matches!(http.status, 401 | 408 | 429 | 500..=599),
            _ => false,
        }
    }

    /// Whether the failure says nothing about what was read or sent.
    #[must_use]
    pub(crate) fn is_temporary(&self) -> bool {
        #[cfg(feature = "billing")]
        if matches!(self, Self::PaymentRequired(_)) {
            return true;
        }
        if matches!(self, Self::Repo(RepoError::FalseGroupPolicy(_))) {
            return false;
        }
        self.is_transient_failure()
            || self.is_storage_full()
            || self.is_unreadable_answer()
            || matches!(
                self,
                Self::Port(_)
                    | Self::Repo(_)
                    | Self::TwoFactorRequired(_)
                    | Self::AccountDeleted(_)
                    | Self::AccountSuspended(_)
                    | Self::SessionActorChanged(_)
            )
            || matches!(
                self,
                Self::HttpStatus(http) if matches!(http.status, 401 | 402 | 409 | 429)
            )
    }

    /// Returns `true` only when the server returned HTTP `404` WITH the exact
    /// typed error `code` (e.g. `"document_not_found"` or `"container_not_found"`).
    /// Bare `404` responses without the authoritative code never authorize
    /// destructive local teardown.
    #[must_use]
    pub fn is_not_found_with_code(&self, expected_code: &str) -> bool {
        matches!(
            self,
            Self::HttpStatus(http)
                if http.status == 404 && http.code.as_deref() == Some(expected_code)
        )
    }

    /// Returns `true` when the server returned HTTP `409` with the exact `code`.
    #[must_use]
    pub fn is_conflict_with_code(&self, expected_code: &str) -> bool {
        matches!(
            self,
            Self::HttpStatus(http)
                if http.status == 409 && http.code.as_deref() == Some(expected_code)
        )
    }

    /// Returns `true` when the server returned a `503` that explicitly proves
    /// `code === "principal_history_preparation_unavailable"` and
    /// `committed === false`.
    #[must_use]
    pub fn proves_preparation_rollback(&self) -> bool {
        matches!(
            self,
            Self::HttpStatus(http)
                if http.status == 503
                    && http.code.as_deref() == Some("principal_history_preparation_unavailable")
                    && http
                        .body
                        .as_ref()
                        .and_then(|b| b.get("committed"))
                        .and_then(Value::as_bool)
                        == Some(false)
        )
    }
}

/// Case-insensitive HTTP header lookup.
#[must_use]
pub fn find_header<'a>(headers: &'a [HttpHeader], name: &str) -> Option<&'a str> {
    headers
        .iter()
        .find(|h| h.name.eq_ignore_ascii_case(name))
        .map(|h| h.value.as_str())
}

impl SyncError {
    /// Out-of-line constructor for borrowed protocol error messages so WASM
    /// call sites do not inline `str::to_owned` allocation and enum layout.
    #[inline(never)]
    #[must_use]
    pub fn protocol(msg: &str) -> Self {
        Self::Protocol(msg.to_owned())
    }

    /// Out-of-line constructor for borrowed crypto error messages.
    #[inline(never)]
    #[must_use]
    pub fn crypto(msg: &str) -> Self {
        Self::Crypto(msg.to_owned())
    }

    /// Returns `true` when this error is an HTTP status error with `status`.
    #[must_use]
    pub const fn is_http_status(&self, status: u16) -> bool {
        matches!(self, Self::HttpStatus(http) if http.status == status)
    }
}

pub(super) fn parse_retry_after_ms(headers: &[HttpHeader]) -> Option<u64> {
    find_header(headers, "retry-after")
        .and_then(|raw| raw.trim().parse::<u64>().ok())
        .map(|secs| secs.saturating_mul(1_000))
}

fn non_json_content_type(headers: &[HttpHeader]) -> Option<&str> {
    let raw = find_header(headers, "content-type")?;
    let media_type = raw.split(';').next().unwrap_or("").trim();
    if media_type.is_empty()
        || media_type.eq_ignore_ascii_case("application/json")
        || media_type
            .len()
            .checked_sub(5)
            .and_then(|idx| media_type.get(idx..))
            .is_some_and(|suffix| suffix.eq_ignore_ascii_case("+json"))
    {
        return None;
    }
    Some(media_type)
}

/// Returns `true` when an HTTP response looks like a captive portal (`3xx`
/// redirect, or a `2xx` response with a non-JSON `Content-Type` and non-JSON
/// body). Non-JSON `4xx`/`5xx` answers stay status-classified.
#[must_use]
pub fn is_captive_portal_http_response(resp: &HttpResponse) -> bool {
    (300..400).contains(&resp.status)
        || ((200..300).contains(&resp.status)
            && non_json_content_type(&resp.headers).is_some()
            && parse_json_body(&resp.body).is_err())
}

/// Parses a JSON HTTP response body. When parsing fails on a response carrying
/// a non-JSON `Content-Type` (such as a captive portal or proxy HTML page),
/// classifies it as a transient [`PortError::Network`] failure rather than a
/// server protocol refusal.
pub(super) fn parse_json_response_body(resp: &HttpResponse) -> Result<Value, SyncError> {
    match parse_json_body(&resp.body) {
        Ok(value) => Ok(value),
        Err(err) => {
            if let Some(media_type) = non_json_content_type(&resp.headers) {
                Err(SyncError::Port(PortError::Network(format!(
                    "unexpected non-JSON response ({media_type})"
                ))))
            } else {
                Err(err)
            }
        }
    }
}

pub(super) fn classify_http_error(resp: &HttpResponse) -> SyncError {
    if (300..400).contains(&resp.status) {
        return SyncError::Port(PortError::Network(format!(
            "unexpected HTTP {} redirect",
            resp.status
        )));
    }
    let parsed_body = crate::json_build::parse_json_slice(&resp.body).ok();
    let code = parsed_body
        .as_ref()
        .and_then(|v| v.get("code"))
        .and_then(Value::as_str)
        .map(str::to_owned);
    let message = parsed_body
        .as_ref()
        .and_then(|v| v.get("error").or_else(|| v.get("message")))
        .and_then(Value::as_str)
        .map_or_else(|| format!("HTTP {}", resp.status), str::to_owned);
    let retry_after_ms = parse_retry_after_ms(&resp.headers);

    #[cfg(feature = "billing")]
    if resp.status == 402 {
        let organization_id = parsed_body
            .as_ref()
            .and_then(|v| v.get("organizationId"))
            .and_then(Value::as_str)
            .map(str::to_owned);
        return SyncError::payment_required(organization_id, message);
    }
    if resp.status == 403 && code.as_deref() == Some("account_deleted") {
        return SyncError::AccountDeleted(message);
    }
    if resp.status == 403 && code.as_deref() == Some("account_suspended") {
        return SyncError::AccountSuspended(message);
    }
    if matches!(
        (resp.status, code.as_deref()),
        (401, Some("two_factor_required" | "two_factor_invalid"))
            | (429, Some("two_factor_locked"))
    ) {
        return SyncError::two_factor_required(code.unwrap_or_default(), message, retry_after_ms);
    }

    SyncError::http_status(resp.status, code, message, retry_after_ms, parsed_body)
}

#[cfg(test)]
#[path = "error_tests.rs"]
mod tests;
