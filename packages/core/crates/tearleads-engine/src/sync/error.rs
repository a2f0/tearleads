//! Error types for the Rust imperative sync engine.

use serde_json::Value;
use tearleads_client::ports::{HttpHeader, HttpResponse, PortError};
use tearleads_client::repos::RepoError;
use tearleads_core::CoreError;
use tearleads_core::keying::KeyingRefusal;
use thiserror::Error;

use super::recipient_checkpoints::Recipient;
use crate::blobs::BlobError;
use crate::crdt::EngineCrdtError;

/// Structured error returned by sync transport, cryptographic verification,
/// identity/device-chain sync, and principal policy sync.
#[derive(Debug, Error)]
pub enum SyncError {
    /// Non-2xx HTTP response carrying structured server error metadata.
    #[error("HTTP {status} ({code:?}): {message}")]
    HttpStatus {
        /// HTTP status code (e.g. `400`, `403`, `404`, `409`, `503`).
        status: u16,
        /// Optional machine-readable server error code (`body.code`).
        code: Option<String>,
        /// Human-readable server error message (`body.error` or fallback).
        message: String,
        /// Optional `Retry-After` hint parsed into milliseconds.
        retry_after_ms: Option<u64>,
        /// Parsed JSON error body when present.
        body: Option<Value>,
    },
    /// HTTP `402` billing/payment-required pause for an organization.
    #[cfg(feature = "billing")]
    #[error("organization payment required: {message}")]
    PaymentRequired {
        /// Organization identifier named by the billing error, if present.
        organization_id: Option<String>,
        /// Server billing error message.
        message: String,
    },
    /// Authentication requires a two-factor code or is rate-limited (`401`/`429`).
    #[error("two-factor authentication required ({code}): {message}")]
    TwoFactorRequired {
        /// Exact error code (`two_factor_required`, `two_factor_invalid`, `two_factor_locked`).
        code: String,
        /// Human-readable message.
        message: String,
        /// Optional `Retry-After` lockout duration in milliseconds (for `429 two_factor_locked`).
        retry_after_ms: Option<u64>,
    },
    /// HTTP `403` `account_suspended` (terminal for this account/session).
    #[error("account suspended: {0}")]
    AccountSuspended(String),
    /// Server remained in `202 principal_history_preparation_pending` past max retries.
    #[error("principal history preparation did not settle after {attempts} attempts")]
    PreparationExhausted {
        /// Total attempts performed.
        attempts: u32,
        /// Last `progressToken` returned by the server, if any.
        progress_token: Option<String>,
        /// Optional `Retry-After` delay hint in milliseconds from the final `202`.
        retry_after_ms: Option<u64>,
    },
    /// Server `503` did NOT prove `principal_history_preparation_unavailable` + `committed: false`.
    /// Preserves the underlying [`SyncError`] (`status`, `code`, `retry_after_ms`, `body`).
    #[error("ambiguous 503 during principal history preparation (rollback unproven): {0}")]
    AmbiguousPreparationOutcome(Box<SyncError>),
    /// Session retry violated `SessionRetryIdentity.tla` by switching actors.
    #[error("session actor changed from {expected_user_id} to {actual_user_id}")]
    SessionActorChanged {
        /// User ID bound to the active session.
        expected_user_id: String,
        /// Conflicting user ID returned on retry/renewal.
        actual_user_id: String,
    },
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
    /// Stale ancestor KEK cannot be repaired by this caller (`ContainerKekRepairInaccessibleError`).
    #[error("container KEK repair inaccessible for container {container_id}")]
    ContainerKekRepairInaccessible {
        /// Stale container ID that this caller cannot rekey.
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
    /// Container path exceeds `MAX_CONTAINER_PATH_LENGTH` (`container_path_too_deep`).
    #[error("container path exceeds maximum depth")]
    ContainerPathTooDeep,
    /// Rotation or structural change exceeds `MAX_ROTATION_CONTAINER_REKEYS` (`container_carried_rekey_limit_reached`).
    #[error("container carried rekey limit reached")]
    ContainerCarriedRekeyLimit,
    /// Attachment blob exceeds the runtime's local hydration limit (terminal for this host).
    #[error(
        "attachment blob {blob_id} size {byte_length} exceeds hydration limit {limit_bytes} bytes"
    )]
    BlobExceedsHydrationLimit {
        /// Server blob identifier.
        blob_id: String,
        /// Server-reported encrypted byte length.
        byte_length: u64,
        /// Enforced limit in bytes.
        limit_bytes: u64,
    },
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

impl From<KeyingRefusal> for SyncError {
    fn from(refusal: KeyingRefusal) -> Self {
        Self::Keying(refusal)
    }
}

impl SyncError {
    /// Returns `true` when the request got no answer from the server, so the
    /// failure is neither a refusal nor a local fault and a retry may succeed.
    #[must_use]
    pub const fn is_transport_failure(&self) -> bool {
        matches!(self, Self::Port(PortError::Network(_)))
    }

    /// Returns `true` when the failure is temporary (no answer, rate limit, `5xx`,
    /// `202` preparation pending, expired session, or a recipient to read again),
    /// so the engine retries it without raising a user-facing refusal code.
    #[must_use]
    pub const fn is_transient_failure(&self) -> bool {
        matches!(
            self,
            Self::Port(PortError::Network(_))
                | Self::PreparationExhausted { .. }
                | Self::AmbiguousPreparationOutcome(_)
                | Self::RecipientBehind(_)
                | Self::HttpStatus {
                    status: 401 | 408 | 429 | 500..=599,
                    ..
                }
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
            Self::HttpStatus {
                status: 404,
                code: Some(code),
                ..
            } if code == expected_code
        )
    }

    /// Returns `true` when the server returned HTTP `409` with the exact `code`.
    #[must_use]
    pub fn is_conflict_with_code(&self, expected_code: &str) -> bool {
        matches!(
            self,
            Self::HttpStatus {
                status: 409,
                code: Some(code),
                ..
            } if code == expected_code
        )
    }

    /// Returns `true` when the server returned a `503` that explicitly proves
    /// `code === "principal_history_preparation_unavailable"` and
    /// `committed === false`.
    #[must_use]
    pub fn proves_preparation_rollback(&self) -> bool {
        matches!(
            self,
            Self::HttpStatus {
                status: 503,
                code: Some(code),
                body: Some(body),
                ..
            } if code == "principal_history_preparation_unavailable"
                && body.get("committed").and_then(Value::as_bool) == Some(false)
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
}

pub(super) fn parse_retry_after_ms(headers: &[HttpHeader]) -> Option<u64> {
    find_header(headers, "retry-after")
        .and_then(|raw| raw.trim().parse::<u64>().ok())
        .map(|secs| secs.saturating_mul(1_000))
}

pub(super) fn parse_json_body(body: &[u8]) -> Result<Value, SyncError> {
    serde_json::from_slice(body)
        .map_err(|err| SyncError::Protocol(format!("invalid JSON response body: {err}")))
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
    let parsed_body = serde_json::from_slice::<Value>(&resp.body).ok();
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
        return SyncError::PaymentRequired {
            organization_id,
            message,
        };
    }
    if resp.status == 403 && code.as_deref() == Some("account_suspended") {
        return SyncError::AccountSuspended(message);
    }
    if matches!(
        (resp.status, code.as_deref()),
        (401, Some("two_factor_required" | "two_factor_invalid"))
            | (429, Some("two_factor_locked"))
    ) {
        return SyncError::TwoFactorRequired {
            code: code.unwrap_or_default(),
            message,
            retry_after_ms,
        };
    }

    SyncError::HttpStatus {
        status: resp.status,
        code,
        message,
        retry_after_ms,
        body: parsed_body,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn resp(status: u16, content_type: Option<&str>, body: &[u8]) -> HttpResponse {
        HttpResponse {
            status,
            headers: content_type
                .map(|value| {
                    vec![HttpHeader {
                        name: "Content-Type".to_owned(),
                        value: value.to_owned(),
                    }]
                })
                .unwrap_or_default(),
            body: body.to_vec(),
        }
    }

    #[test]
    fn captive_portal_html_and_redirects_classify_as_transient_network() {
        let html = resp(200, Some("text/html; charset=utf-8"), b"<html>login</html>");
        let err = parse_json_response_body(&html).unwrap_err();
        assert!(err.is_transport_failure());
        assert!(err.is_transient_failure());

        let redirect = resp(302, Some("text/html"), b"");
        let redirect_err = classify_http_error(&redirect);
        assert!(redirect_err.is_transport_failure());
        assert!(redirect_err.is_transient_failure());
    }

    #[test]
    fn malformed_json_with_json_or_missing_content_type_stays_protocol_error() {
        let broken_json = resp(200, Some("application/json; charset=utf-8"), b"{bad");
        assert!(matches!(
            parse_json_response_body(&broken_json),
            Err(SyncError::Protocol(_))
        ));

        let broken_problem_json = resp(200, Some("application/problem+json"), b"{bad");
        assert!(matches!(
            parse_json_response_body(&broken_problem_json),
            Err(SyncError::Protocol(_))
        ));

        let missing_header = resp(200, None, b"{bad");
        assert!(matches!(
            parse_json_response_body(&missing_header),
            Err(SyncError::Protocol(_))
        ));
    }

    #[test]
    fn unauthorized_401_vs_two_factor_401_classification() {
        let expired = classify_http_error(&resp(
            401,
            Some("application/json"),
            br#"{"error":"expired token"}"#,
        ));
        assert!(expired.is_transient_failure());
        assert!(matches!(expired, SyncError::HttpStatus { status: 401, .. }));

        let two_factor = classify_http_error(&resp(
            401,
            Some("application/json"),
            br#"{"code":"two_factor_required","error":"2FA code needed"}"#,
        ));
        assert!(!two_factor.is_transient_failure());
        assert!(matches!(two_factor, SyncError::TwoFactorRequired { .. }));
    }

    #[test]
    fn classify_sync_error_handles_transient_and_refusal_variants() {
        use crate::sync::coordinator::classify_sync_error;
        use tearleads_client::sync::attention::SyncRefusalCode;

        let http = |status: u16, code: Option<&str>| SyncError::HttpStatus {
            status,
            code: code.map(str::to_owned),
            message: format!("HTTP {status}"),
            retry_after_ms: None,
            body: None,
        };
        for status in [401, 408, 429, 500, 502, 503, 504] {
            assert_eq!(classify_sync_error(&http(status, None)), None);
        }
        assert_eq!(
            classify_sync_error(&SyncError::Port(PortError::Network("drop".to_owned()))),
            None
        );
        assert_eq!(
            classify_sync_error(&SyncError::PreparationExhausted {
                attempts: 4,
                progress_token: None,
                retry_after_ms: None,
            }),
            None
        );
        assert_eq!(
            classify_sync_error(&SyncError::AmbiguousPreparationOutcome(Box::new(http(
                503, None
            )))),
            None
        );
        assert_eq!(
            classify_sync_error(&SyncError::TwoFactorRequired {
                code: "two_factor_required".to_owned(),
                message: "2FA".to_owned(),
                retry_after_ms: None,
            }),
            Some(SyncRefusalCode::TwoFactorRequired)
        );
        #[cfg(feature = "billing")]
        assert_eq!(
            classify_sync_error(&SyncError::PaymentRequired {
                organization_id: Some("org-1".to_owned()),
                message: "billing paused".to_owned(),
            }),
            Some(SyncRefusalCode::BillingPaused)
        );
        assert_eq!(
            classify_sync_error(&http(403, Some("write_access_denied"))),
            Some(SyncRefusalCode::WriteAccessDenied)
        );
        assert_eq!(
            classify_sync_error(&http(400, None)),
            Some(SyncRefusalCode::ServerRejected)
        );
    }
}
