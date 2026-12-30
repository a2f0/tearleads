//! Boxed payload structs for large [`SyncError`](super::SyncError) variants so
//! `size_of::<SyncError>()` stays compact across `Result<T, SyncError>` frames.

use serde_json::Value;
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};
use thiserror::Error;

use super::SyncError;
use crate::backup::IncidentRecordingOutcome;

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

/// Durable `security_incidents` audit record emitted when a transparency
/// rollback, equivocation, or consistency violation fails closed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TransparencyIncidentReport {
    /// Offending `logId`.
    pub log_id: String,
    /// Optional organization scope recorded with the incident.
    pub organization_id: Option<String>,
    /// Keying verification refusal code (`rollback`, `equivocation`, etc.).
    pub code: KeyingVerificationCode,
    /// Canonical evidence hash entries persisted with the incident.
    pub evidence_hashes: StringMap<String>,
    /// Durability status of the `security_incidents` write.
    pub incident_recording: IncidentRecordingOutcome,
}

/// Boxed payload for [`SyncError::TransparencySecurityViolation`](super::SyncError::TransparencySecurityViolation).
#[derive(Debug, Error)]
#[error("transparency security violation on {log_id}: {refusal}", log_id = .incident.log_id)]
pub struct TransparencySecurityViolationError {
    /// Underlying keying verification refusal (`rollback`, `equivocation`, etc.).
    pub refusal: KeyingRefusal,
    /// Full incident report (`log_id`, `evidence_hashes`, and recording outcome)
    /// preserved so failed durable writes can be retried with full evidence.
    pub incident: TransparencyIncidentReport,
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

/// Runs `work` inside a best-effort nested SQLite `SAVEPOINT`, propagating
/// [`tearleads_client::repos::RepoError::SavepointRollbackFailed`] and
/// `StorageFull` errors so callers never continue after SQLite auto-aborts
/// the outer transaction.
pub(crate) fn run_best_effort_savepoint<S, F>(
    storage: &mut S,
    name: &str,
    work: F,
) -> Result<(), SyncError>
where
    S: tearleads_client::ports::StoragePort + ?Sized,
    F: FnOnce(&mut S) -> Result<(), SyncError>,
{
    let res = tearleads_client::repos::run_in_savepoint(storage, name, |sp| {
        work(sp).map_err(|err| {
            if err.is_storage_full() {
                tearleads_client::repos::RepoError::Storage(
                    tearleads_client::ports::PortError::StorageFull(err.to_string()),
                )
            } else {
                tearleads_client::repos::RepoError::Conflict(err.to_string())
            }
        })
    });
    if let Err(err) = res
        && err.aborts_outer_transaction()
    {
        return Err(err.into());
    }
    Ok(())
}
