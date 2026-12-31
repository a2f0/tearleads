//! Carried descendant rekey staging types, stage lifecycle HTTP calls, and
//! re-exports of the wire helpers in [`super::carried_rekey_stages_wire`].

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort};

use super::super::http::SyncHttpClient;
use super::super::{SyncError, validate_path_segment};
pub use super::carried_rekey_stages_wire::{
    build_create_carried_rekey_stage_body, chunk_staged_carried_rekeys,
    chunk_staged_carried_rekeys_with_limits, parse_carried_rekey_stage_conflict,
    parse_carried_rekey_stage_status, should_stage_carried_rekeys,
    should_stage_carried_rekeys_with_limits,
};

/// Serialized JSON byte threshold above which carried rekeys switch from inline
/// submission to staging (comfortably below the 32 MiB API body limit).
pub const CARRIED_REKEY_STAGE_INLINE_MAX_BYTES: usize = 16 * 1024 * 1024;
/// Serialized JSON byte target per `PUT .../chunks` upload (comfortably below
/// the 32 MiB API multipart/chunk body limit).
pub const CARRIED_REKEY_STAGE_CHUNK_MAX_BYTES: usize = 16 * 1024 * 1024;
/// Maximum parent-first stale re-sign / missing-chunk recovery attempts on one stage.
pub const MAX_STAGED_CARRIED_REKEY_RESIGN_ROUNDS: usize = 3;

/// Target mutation kind that will atomically promote a carried-rekey stage.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CarriedRekeyStageTarget<'a> {
    /// Bound to `POST /containers/{target_container_id}/{rekey,revoke,move}`.
    ContainerRotation {
        /// Primary rotated container ID.
        target_container_id: &'a str,
    },
    /// Bound to `PUT /organizations/{orgId}/groups/{target_principal_id}/policy-commit`.
    PrincipalPolicy {
        /// Group principal ID whose policy commit promotes the stage.
        target_principal_id: &'a str,
    },
}

/// Decoded status response from `POST`/`GET`/`PUT /containers/carried-rekey-stages*`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CarriedRekeyStageStatus {
    /// Stable stage identifier passed to chunk uploads and committing mutations.
    pub stage_id: String,
    /// Ordered parent-first container IDs declared when the stage opened.
    pub expected_container_ids: Vec<String>,
    /// Container IDs currently uploaded into the stage.
    pub staged_container_ids: Vec<String>,
    /// Expected container IDs not yet uploaded.
    pub missing_container_ids: Vec<String>,
    /// Staged container IDs invalidated by concurrent state changes, parent-first.
    pub stale_container_ids: Vec<String>,
    /// ISO-8601 expiration timestamp of the uncommitted stage.
    pub expires_at: String,
}

/// Coded `409` conflict returned by carried-rekey stage endpoints or promotion.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CarriedRekeyStageConflict {
    /// Stage expired before upload or promotion.
    Expired,
    /// Stage is missing one or more expected descendant rekeys.
    Incomplete {
        /// Parent-first missing container IDs.
        missing_container_ids: Vec<String>,
    },
    /// Active stage quota (per-user or per-organization) was reached.
    LimitReached,
    /// Stage does not exist, belongs to another user, or was already consumed.
    NotFound,
    /// One or more staged descendant rekeys became stale before promotion.
    Stale {
        /// Parent-first stale container IDs (including cascading staged descendants).
        stale_container_ids: Vec<String>,
    },
    /// Stage target does not match the committing mutation.
    TargetMismatch,
}

/// Opens a new uncommitted carried-rekey stage (`POST /containers/carried-rekey-stages`).
///
/// # Errors
/// Returns [`SyncError`] on HTTP or protocol failure.
pub fn open_carried_rekey_stage<H, K>(
    client: &mut SyncHttpClient<'_, H, K>,
    organization_id: &str,
    target: CarriedRekeyStageTarget<'_>,
    expected_container_ids: &[String],
) -> Result<CarriedRekeyStageStatus, SyncError>
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let body =
        build_create_carried_rekey_stage_body(organization_id, target, expected_container_ids);
    let resp = client.post_json("/containers/carried-rekey-stages", Some(&body), true)?;
    parse_carried_rekey_stage_status(&resp)
}

/// Uploads `(container_id, request)` entries into `stage_id` in byte- and
/// count-bounded chunks (`PUT /containers/carried-rekey-stages/{stageId}/chunks`).
///
/// # Errors
/// Returns [`SyncError`] on empty entries, invalid `stage_id`, HTTP failure, or
/// malformed status response.
pub fn upload_carried_rekey_stage_chunks<H, K>(
    client: &mut SyncHttpClient<'_, H, K>,
    stage_id: &str,
    entries: &[(String, Value)],
) -> Result<CarriedRekeyStageStatus, SyncError>
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    validate_path_segment(stage_id, "stageId")?;
    let chunks = chunk_staged_carried_rekeys(entries);
    if chunks.is_empty() {
        return Err(SyncError::protocol(
            "cannot upload empty carried-rekey stage entry list",
        ));
    }
    let path = format!("/containers/carried-rekey-stages/{stage_id}/chunks");
    let mut last_status: Option<CarriedRekeyStageStatus> = None;
    for chunk in &chunks {
        let resp = client.put_json(&path, chunk, true)?;
        last_status = Some(parse_carried_rekey_stage_status(&resp)?);
    }
    last_status
        .ok_or_else(|| SyncError::protocol("carried-rekey stage chunk upload produced no status"))
}

/// Returns `true` only when issuing a best-effort `DELETE` stage abandon would
/// diverge a yielding step tape or fail against an unusable session, account,
/// or local storage. Transient HTTP errors (`408`/`429`/`5xx`) and network
/// errors still attempt abandonment so uncommitted stages do not exhaust the
/// server's per-user stage quota for 15 minutes.
#[must_use]
pub fn should_skip_stage_abandon(err: &SyncError) -> bool {
    err.is_step_http_yield()
        || err.is_storage_full()
        || matches!(
            err,
            SyncError::SessionActorChanged(_)
                | SyncError::TwoFactorRequired(_)
                | SyncError::AccountDeleted(_)
                | SyncError::AccountSuspended(_)
        )
        || matches!(err, SyncError::HttpStatus(http) if http.status == 401)
}

/// Best-effort `DELETE /containers/carried-rekey-stages/{stageId}` used when a
/// staged rotation or policy commit aborts before promotion.
///
/// Propagates `STEP_HTTP_YIELD_MARKER` so step-driven tape hosts execute the
/// `DELETE`, while swallowing all other HTTP/transport errors so cleanup never
/// masks the primary error.
///
/// # Errors
/// Returns `Err` only when the underlying HTTP port yields a step-tape marker.
pub fn abandon_carried_rekey_stage_best_effort<H, K>(
    client: &mut SyncHttpClient<'_, H, K>,
    stage_id: &str,
) -> Result<(), SyncError>
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    if validate_path_segment(stage_id, "stageId").is_ok() {
        let path = format!("/containers/carried-rekey-stages/{stage_id}");
        if let Err(err) = client.delete_json(&path, true)
            && err.is_step_http_yield()
        {
            return Err(err);
        }
    }
    Ok(())
}
