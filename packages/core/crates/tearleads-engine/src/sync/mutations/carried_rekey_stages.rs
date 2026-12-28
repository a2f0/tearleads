//! Carried descendant rekey staging wire helpers, byte- and count-bounded
//! chunking, `409` conflict parsing, stage lifecycle HTTP calls, and
//! container-ID-correlated acknowledgement verification.

use std::io;

use serde_json::{Map, Value};
use tearleads_client::ports::{ClockPort, HttpPort};

use super::super::http::SyncHttpClient;
use super::super::{SyncError, validate_path_segment};
use super::wire_types::{
    CODE_CARRIED_REKEY_STAGE_EXPIRED, CODE_CARRIED_REKEY_STAGE_INCOMPLETE,
    CODE_CARRIED_REKEY_STAGE_LIMIT_REACHED, CODE_CARRIED_REKEY_STAGE_NOT_FOUND,
    CODE_CARRIED_REKEY_STAGE_STALE, CODE_CARRIED_REKEY_STAGE_TARGET_MISMATCH,
    MAX_ROTATION_CONTAINER_REKEYS, MAX_STAGED_CARRIED_REKEYS, MAX_STAGED_CARRIED_REKEYS_CHUNK,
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

struct CountingWriter {
    bytes: usize,
}

impl io::Write for CountingWriter {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.bytes = self.bytes.saturating_add(buf.len());
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

fn serialized_json_bytes(value: &Value) -> usize {
    let mut counter = CountingWriter { bytes: 0 };
    if serde_json::to_writer(&mut counter, value).is_err() {
        return usize::MAX;
    }
    counter.bytes
}

/// Returns `true` when `requests` must be uploaded through a carried-rekey stage
/// instead of inline `containerRekeys` / `containerMutations`: either the count
/// exceeds [`MAX_ROTATION_CONTAINER_REKEYS`] (256) or the serialized JSON size
/// exceeds [`CARRIED_REKEY_STAGE_INLINE_MAX_BYTES`] (16 MiB).
#[must_use]
pub fn should_stage_carried_rekeys(requests: &[Value]) -> bool {
    should_stage_carried_rekeys_with_limits(
        requests,
        MAX_ROTATION_CONTAINER_REKEYS,
        CARRIED_REKEY_STAGE_INLINE_MAX_BYTES,
    )
}

/// Parameterized variant of [`should_stage_carried_rekeys`] for deterministic testing.
#[must_use]
pub fn should_stage_carried_rekeys_with_limits(
    requests: &[Value],
    max_inline_count: usize,
    max_inline_bytes: usize,
) -> bool {
    if requests.len() > max_inline_count {
        return true;
    }
    if requests.is_empty() {
        return false;
    }
    let mut total_bytes: usize = 2; // `[]`
    for (idx, req) in requests.iter().enumerate() {
        if idx > 0 {
            total_bytes = total_bytes.saturating_add(1);
        }
        total_bytes = total_bytes.saturating_add(serialized_json_bytes(req));
        if total_bytes > max_inline_bytes {
            return true;
        }
    }
    false
}

/// Splits `(container_id, request)` entries into `PUT .../chunks` JSON bodies
/// bounded by both [`MAX_STAGED_CARRIED_REKEYS_CHUNK`] (64 entries) and
/// [`CARRIED_REKEY_STAGE_CHUNK_MAX_BYTES`] (16 MiB).
#[must_use]
pub fn chunk_staged_carried_rekeys(entries: &[(String, Value)]) -> Vec<Value> {
    chunk_staged_carried_rekeys_with_limits(
        entries,
        MAX_STAGED_CARRIED_REKEYS_CHUNK,
        CARRIED_REKEY_STAGE_CHUNK_MAX_BYTES,
    )
}

/// Parameterized variant of [`chunk_staged_carried_rekeys`] for deterministic testing.
#[must_use]
pub fn chunk_staged_carried_rekeys_with_limits(
    entries: &[(String, Value)],
    max_entries: usize,
    max_bytes: usize,
) -> Vec<Value> {
    let entry_cap = max_entries.max(1);
    let mut chunks = Vec::new();
    let mut current: Vec<Value> = Vec::new();
    // `{"entries":[]}` is 14 bytes.
    let mut current_bytes: usize = 14;

    for (container_id, request) in entries {
        let mut entry_obj = Map::new();
        let _ = entry_obj.insert(
            "containerId".to_owned(),
            Value::String(container_id.clone()),
        );
        let _ = entry_obj.insert("request".to_owned(), request.clone());
        let entry_val = Value::Object(entry_obj);
        let entry_bytes = serialized_json_bytes(&entry_val).saturating_add(1);

        if !current.is_empty()
            && (current.len() >= entry_cap || current_bytes.saturating_add(entry_bytes) > max_bytes)
        {
            chunks.push(wrap_chunk_entries(std::mem::take(&mut current)));
            current_bytes = 14;
        }
        current_bytes = current_bytes.saturating_add(entry_bytes);
        current.push(entry_val);
    }

    if !current.is_empty() {
        chunks.push(wrap_chunk_entries(current));
    }
    chunks
}

fn wrap_chunk_entries(entries: Vec<Value>) -> Value {
    let mut body = Map::new();
    let _ = body.insert("entries".to_owned(), Value::Array(entries));
    Value::Object(body)
}

/// Builds the JSON request body for `POST /containers/carried-rekey-stages`.
#[must_use]
pub fn build_create_carried_rekey_stage_body(
    organization_id: &str,
    target: CarriedRekeyStageTarget<'_>,
    expected_container_ids: &[String],
) -> Value {
    let mut body = Map::new();
    let _ = body.insert(
        "organizationId".to_owned(),
        Value::String(organization_id.to_owned()),
    );
    let _ = body.insert(
        "expectedContainerIds".to_owned(),
        Value::Array(
            expected_container_ids
                .iter()
                .cloned()
                .map(Value::String)
                .collect(),
        ),
    );
    match target {
        CarriedRekeyStageTarget::ContainerRotation {
            target_container_id,
        } => {
            let _ = body.insert(
                "targetKind".to_owned(),
                Value::String("container_rotation".to_owned()),
            );
            let _ = body.insert(
                "targetContainerId".to_owned(),
                Value::String(target_container_id.to_owned()),
            );
        }
        CarriedRekeyStageTarget::PrincipalPolicy {
            target_principal_id,
        } => {
            let _ = body.insert(
                "targetKind".to_owned(),
                Value::String("principal_policy".to_owned()),
            );
            let _ = body.insert(
                "targetPrincipalId".to_owned(),
                Value::String(target_principal_id.to_owned()),
            );
        }
    }
    Value::Object(body)
}

fn parse_bounded_id_array(
    obj: &Value,
    field: &str,
    required: bool,
) -> Result<Vec<String>, SyncError> {
    let Some(raw) = obj.get(field) else {
        if required {
            return Err(SyncError::Protocol(format!(
                "carried-rekey stage response missing {field}"
            )));
        }
        return Ok(Vec::new());
    };
    let arr = raw.as_array().ok_or_else(|| {
        SyncError::Protocol(format!("carried-rekey stage {field} must be an array"))
    })?;
    if arr.len() > MAX_STAGED_CARRIED_REKEYS {
        return Err(SyncError::ContainerCarriedRekeyLimit);
    }
    let mut out = Vec::with_capacity(arr.len());
    for entry in arr {
        let id = entry.as_str().filter(|s| !s.is_empty()).ok_or_else(|| {
            SyncError::Protocol(format!(
                "carried-rekey stage {field} contains empty or non-string entry"
            ))
        })?;
        out.push(id.to_owned());
    }
    Ok(out)
}

/// Parses a carried-rekey stage status JSON response.
///
/// # Errors
/// Returns [`SyncError::Protocol`] if required fields are missing or malformed,
/// or [`SyncError::ContainerCarriedRekeyLimit`] if any container ID list exceeds
/// [`MAX_STAGED_CARRIED_REKEYS`].
pub fn parse_carried_rekey_stage_status(
    resp: &Value,
) -> Result<CarriedRekeyStageStatus, SyncError> {
    let stage_id = resp
        .get("stageId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| SyncError::protocol("carried-rekey stage status missing stageId"))?
        .to_owned();
    let expires_at = resp
        .get("expiresAt")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| SyncError::protocol("carried-rekey stage status missing expiresAt"))?
        .to_owned();
    Ok(CarriedRekeyStageStatus {
        stage_id,
        expected_container_ids: parse_bounded_id_array(resp, "expectedContainerIds", true)?,
        staged_container_ids: parse_bounded_id_array(resp, "stagedContainerIds", true)?,
        missing_container_ids: parse_bounded_id_array(resp, "missingContainerIds", true)?,
        stale_container_ids: parse_bounded_id_array(resp, "staleContainerIds", true)?,
        expires_at,
    })
}

/// Parses a coded `409` carried-rekey stage conflict from `err`.
///
/// Returns `Ok(None)` for unrelated errors.
///
/// # Errors
/// Returns [`SyncError::Protocol`] or [`SyncError::ContainerCarriedRekeyLimit`]
/// when a recognized conflict omits or exceeds bounded container ID arrays.
pub fn parse_carried_rekey_stage_conflict(
    err: &SyncError,
) -> Result<Option<CarriedRekeyStageConflict>, SyncError> {
    let SyncError::HttpStatus(http) = err else {
        return Ok(None);
    };
    if http.status != 409 {
        return Ok(None);
    }
    let Some(code) = http.code.as_deref() else {
        return Ok(None);
    };
    let conflict = match code {
        CODE_CARRIED_REKEY_STAGE_EXPIRED => CarriedRekeyStageConflict::Expired,
        CODE_CARRIED_REKEY_STAGE_LIMIT_REACHED => CarriedRekeyStageConflict::LimitReached,
        CODE_CARRIED_REKEY_STAGE_NOT_FOUND => CarriedRekeyStageConflict::NotFound,
        CODE_CARRIED_REKEY_STAGE_TARGET_MISMATCH => CarriedRekeyStageConflict::TargetMismatch,
        CODE_CARRIED_REKEY_STAGE_INCOMPLETE => {
            let body = http.body.as_ref().ok_or_else(|| {
                SyncError::protocol("409 carried_rekey_stage_incomplete missing body")
            })?;
            let missing = parse_bounded_id_array(body, "missingContainerIds", true)?;
            if missing.is_empty() {
                return Err(SyncError::protocol(
                    "409 carried_rekey_stage_incomplete missing non-empty missingContainerIds",
                ));
            }
            CarriedRekeyStageConflict::Incomplete {
                missing_container_ids: missing,
            }
        }
        CODE_CARRIED_REKEY_STAGE_STALE => {
            let body = http
                .body
                .as_ref()
                .ok_or_else(|| SyncError::protocol("409 carried_rekey_stage_stale missing body"))?;
            let stale = parse_bounded_id_array(body, "staleContainerIds", true)?;
            if stale.is_empty() {
                return Err(SyncError::protocol(
                    "409 carried_rekey_stage_stale missing non-empty staleContainerIds",
                ));
            }
            CarriedRekeyStageConflict::Stale {
                stale_container_ids: stale,
            }
        }
        _ => return Ok(None),
    };
    Ok(Some(conflict))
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
pub(crate) fn should_skip_stage_abandon(err: &SyncError) -> bool {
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
