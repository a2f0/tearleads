//! Explicit JSON/wire boundary for carried-rekey stage payload sizing,
//! byte/count-bounded chunking, create-stage request encoding, and stage
//! status / `409` conflict response parsing.

use std::io;

use serde_json::{Map, Value};

use super::super::SyncError;
use super::carried_rekey_stages::{
    CARRIED_REKEY_STAGE_CHUNK_MAX_BYTES, CARRIED_REKEY_STAGE_INLINE_MAX_BYTES,
    CarriedRekeyStageConflict, CarriedRekeyStageStatus, CarriedRekeyStageTarget,
};
use super::carried_rekey_stages_policy::PlannedContainerMutation;
use super::wire_types::{
    CODE_CARRIED_REKEY_STAGE_EXPIRED, CODE_CARRIED_REKEY_STAGE_INCOMPLETE,
    CODE_CARRIED_REKEY_STAGE_LIMIT_REACHED, CODE_CARRIED_REKEY_STAGE_NOT_FOUND,
    CODE_CARRIED_REKEY_STAGE_STALE, CODE_CARRIED_REKEY_STAGE_TARGET_MISMATCH,
    MAX_ROTATION_CONTAINER_REKEYS, MAX_STAGED_CARRIED_REKEYS, MAX_STAGED_CARRIED_REKEYS_CHUNK,
};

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

fn json_array_exceeds_bytes<'a>(
    items: impl IntoIterator<Item = &'a Value>,
    max_inline_bytes: usize,
) -> bool {
    let mut total_bytes: usize = 2; // `[]`
    for (idx, req) in items.into_iter().enumerate() {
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
    json_array_exceeds_bytes(requests, max_inline_bytes)
}

/// Returns `true` when a `principal_policy` commit should offload its carried
/// descendant rekeys into a carried-rekey stage: at least one carried entry
/// exists AND either the carried count exceeds [`MAX_ROTATION_CONTAINER_REKEYS`]
/// (256) or the combined inline `containerMutations` payload exceeds
/// [`CARRIED_REKEY_STAGE_INLINE_MAX_BYTES`] (16 MiB).
#[must_use]
pub fn should_stage_policy_mutations(
    all_mutations: &[PlannedContainerMutation],
    carried_entries: &[(String, Value)],
) -> bool {
    if carried_entries.is_empty() {
        return false;
    }
    if carried_entries.len() > MAX_ROTATION_CONTAINER_REKEYS {
        return true;
    }
    json_array_exceeds_bytes(
        all_mutations.iter().map(|m| &m.request),
        CARRIED_REKEY_STAGE_INLINE_MAX_BYTES,
    )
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

#[cfg(test)]
#[path = "carried_rekey_stages_wire_tests.rs"]
mod tests;
