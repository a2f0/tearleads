//! Boxed payload structs for large [`SyncError`](super::SyncError) variants so
//! `size_of::<SyncError>()` stays compact across `Result<T, SyncError>` frames.

use serde_json::Value;
use tearleads_core::canonical::StringMap;
use thiserror::Error;

use super::SyncError;

/// Boxed payload for [`SyncError::HttpStatus`](super::SyncError::HttpStatus).
#[derive(Debug, Error)]
#[error("HTTP {status} ({code:?}): {message}")]
pub struct HttpStatusError {
    /// HTTP status code (e.g. `400`, `403`, `404`, `409`, `503`).
    pub status: u16,
    /// Optional machine-readable server error code (`body.code`).
    pub code: Option<String>,
    /// Human-readable server error message (`body.error` or fallback).
    pub message: String,
    /// Optional `Retry-After` hint parsed into milliseconds.
    pub retry_after_ms: Option<u64>,
    /// Parsed JSON error body when present.
    pub body: Option<Value>,
}

/// Boxed payload for [`SyncError::PaymentRequired`](super::SyncError::PaymentRequired).
#[cfg(feature = "billing")]
#[derive(Debug, Error)]
#[error("organization payment required: {message}")]
pub struct PaymentRequiredError {
    /// Organization identifier named by the billing error, if present.
    pub organization_id: Option<String>,
    /// Server billing error message.
    pub message: String,
}

/// Boxed payload for [`SyncError::TwoFactorRequired`](super::SyncError::TwoFactorRequired).
#[derive(Debug, Error)]
#[error("two-factor authentication required ({code}): {message}")]
pub struct TwoFactorRequiredError {
    /// Exact error code (`two_factor_required`, `two_factor_invalid`, `two_factor_locked`).
    pub code: String,
    /// Human-readable message.
    pub message: String,
    /// Optional `Retry-After` lockout duration in milliseconds (for `429 two_factor_locked`).
    pub retry_after_ms: Option<u64>,
}

/// Boxed payload for [`SyncError::PreparationExhausted`](super::SyncError::PreparationExhausted).
#[derive(Debug, Error)]
#[error("principal history preparation did not settle after {attempts} attempts")]
pub struct PreparationExhaustedError {
    /// Total attempts performed.
    pub attempts: u32,
    /// Last `progressToken` returned by the server, if any.
    pub progress_token: Option<String>,
    /// Optional `Retry-After` delay hint in milliseconds from the final `202`.
    pub retry_after_ms: Option<u64>,
}

/// Boxed payload for [`SyncError::SessionActorChanged`](super::SyncError::SessionActorChanged).
#[derive(Debug, Error)]
#[error("session actor changed from {expected_user_id} to {actual_user_id}")]
pub struct SessionActorChangedError {
    /// User ID bound to the active session.
    pub expected_user_id: String,
    /// Conflicting user ID returned on retry/renewal.
    pub actual_user_id: String,
}

/// Boxed payload for [`SyncError::BlobExceedsHydrationLimit`](super::SyncError::BlobExceedsHydrationLimit).
#[derive(Debug, Error)]
#[error("attachment blob {blob_id} size {byte_length} exceeds hydration limit {limit_bytes} bytes")]
pub struct BlobExceedsHydrationLimitError {
    /// Server blob identifier.
    pub blob_id: String,
    /// Server-reported encrypted byte length.
    pub byte_length: u64,
    /// Enforced limit in bytes.
    pub limit_bytes: u64,
}

impl SyncError {
    /// Out-of-line constructor for [`SyncError::HttpStatus`].
    #[inline(never)]
    #[must_use]
    pub fn http_status(
        status: u16,
        code: Option<String>,
        message: String,
        retry_after_ms: Option<u64>,
        body: Option<Value>,
    ) -> Self {
        Self::HttpStatus(Box::new(HttpStatusError {
            status,
            code,
            message,
            retry_after_ms,
            body,
        }))
    }

    /// Out-of-line constructor for [`SyncError::PaymentRequired`].
    #[cfg(feature = "billing")]
    #[inline(never)]
    #[must_use]
    pub fn payment_required(organization_id: Option<String>, message: String) -> Self {
        Self::PaymentRequired(Box::new(PaymentRequiredError {
            organization_id,
            message,
        }))
    }

    /// Out-of-line constructor for [`SyncError::TwoFactorRequired`].
    #[inline(never)]
    #[must_use]
    pub fn two_factor_required(code: String, message: String, retry_after_ms: Option<u64>) -> Self {
        Self::TwoFactorRequired(Box::new(TwoFactorRequiredError {
            code,
            message,
            retry_after_ms,
        }))
    }

    /// Out-of-line constructor for [`SyncError::PreparationExhausted`].
    #[inline(never)]
    #[must_use]
    pub fn preparation_exhausted(
        attempts: u32,
        progress_token: Option<String>,
        retry_after_ms: Option<u64>,
    ) -> Self {
        Self::PreparationExhausted(Box::new(PreparationExhaustedError {
            attempts,
            progress_token,
            retry_after_ms,
        }))
    }

    /// Out-of-line constructor for [`SyncError::SessionActorChanged`].
    #[inline(never)]
    #[must_use]
    pub fn session_actor_changed(expected_user_id: String, actual_user_id: String) -> Self {
        Self::SessionActorChanged(Box::new(SessionActorChangedError {
            expected_user_id,
            actual_user_id,
        }))
    }

    /// Out-of-line constructor for [`SyncError::BlobExceedsHydrationLimit`].
    #[inline(never)]
    #[must_use]
    pub fn blob_exceeds_hydration_limit(
        blob_id: String,
        byte_length: u64,
        limit_bytes: u64,
    ) -> Self {
        Self::BlobExceedsHydrationLimit(Box::new(BlobExceedsHydrationLimitError {
            blob_id,
            byte_length,
            limit_bytes,
        }))
    }

    /// Out-of-line constructor for [`SyncError::PeopleUnread`].
    #[inline(never)]
    #[must_use]
    pub fn people_unread(people: StringMap<Vec<String>>) -> Self {
        Self::PeopleUnread(Box::new(people))
    }
}

/// Server served a different content-key commitment for an epoch this device
/// already verified and pinned locally (`ContentKeyCommitment.tla`).
#[derive(Debug, Clone, PartialEq, Eq, Error)]
#[error(
    "server contentKeyBundle for document {document_id} epoch {epoch} conflicts with pinned key commitment"
)]
pub struct ContentKeyEpochPinConflictError {
    /// Document identifier whose content-key epoch conflicted.
    pub document_id: String,
    /// Organization identifier from the verified document projection, if present.
    pub organization_id: Option<String>,
    /// Conflicting content-key epoch.
    pub epoch: u32,
    /// Hex commitment locally pinned for `epoch`.
    pub pinned_commitment: String,
    /// Conflicting hex commitment served by the server for `epoch`.
    pub server_commitment: String,
    /// Whether `assert_push_bundle_matches_pin` succeeded in writing the rich
    /// `document.content_key_epoch` incident to the storage handle it received.
    /// Callers running inside a savepoint that rolls back on `Err` must use
    /// `record_rolled_back_keying_incident` (or
    /// `record_content_key_epoch_pin_conflict_incident`) after rollback rather
    /// than `record_keying_security_incident`.
    pub incident_recorded: bool,
}
