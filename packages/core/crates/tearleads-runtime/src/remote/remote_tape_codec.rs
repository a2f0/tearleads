//! Response encoders, slice-invalidation helpers, and JSON parameter codecs
//! for step-driven remote workflows.

use serde_json::Value;
use tearleads_client::ports::PortError;
use tearleads_client::repos::RepoError;
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_engine::json_obj;
use tearleads_engine::sync::step_projection_checkpoints::keying_incident_code;
use tearleads_engine::sync::{OwnDeviceFault, SyncError};
use zeroize::Zeroizing;

/// Encodes a [`SyncError`] into a compact JSON error payload with optional
/// HTTP `status`, structured `errorCode`, and `serverMayHaveCommitted: true`
/// when a prior mutating request in the workflow may already have committed.
#[inline(never)]
pub(crate) fn encode_sync_error_payload(err: &SyncError, server_may_have_committed: bool) -> Value {
    let mut payload = match err {
        SyncError::HttpStatus(http) => json_obj! {
            "error": &http.message,
            "status": http.status,
            "errorCode": &http.code,
        },
        SyncError::TwoFactorRequired(tf) => json_obj! {
            "error": &tf.message,
            "status": 403,
            "errorCode": &tf.code,
        },
        #[cfg(feature = "billing")]
        SyncError::PaymentRequired(pay) => json_obj! {
            "error": &pay.message,
            "status": 402,
            "errorCode": "payment_required",
            "organizationId": &pay.organization_id,
        },
        SyncError::AccountDeleted(message) => json_obj! {
            "error": message,
            "status": 403,
            "errorCode": "account_deleted",
        },
        SyncError::AccountSuspended(message) => json_obj! {
            "error": message,
            "status": 403,
            "errorCode": "account_suspended",
        },
        SyncError::OwnDevice(fault) => json_obj! {
            "error": fault.to_string(),
            "errorCode": fault.code(),
        },
        // The policy that this device holds is at fault, so asking again does not help.
        SyncError::Repo(RepoError::FalseGroupPolicy(_)) => json_obj! {
            "error": err.to_string(),
            "errorCode": "false_group_policy",
        },
        other if other.is_storage_full() => json_obj! {
            "error": other.to_string(),
            "errorCode": "storage_full",
        },
        SyncError::FolderKeyNotRenewed { .. } => json_obj! {
            "error": err.to_string(),
            "errorCode": "folder_key_not_renewed",
        },
        SyncError::PreparationExhausted(_) => json_obj! {
            "error": err.to_string(),
            "errorCode": "preparation_exhausted",
        },
        SyncError::RecipientBehind { .. } => json_obj! {
            "error": err.to_string(),
            "errorCode": "recipient_behind",
        },
        SyncError::Port(PortError::Network(_)) => json_obj! {
            "error": err.to_string(),
            "errorCode": "network_error",
        },
        SyncError::Port(PortError::Busy(_))
        | SyncError::Repo(RepoError::Storage(PortError::Busy(_))) => {
            json_obj! {
                "error": err.to_string(),
                "errorCode": "storage_busy",
            }
        }
        SyncError::TransparencySecurityViolation { .. } => json_obj! {
            "error": err.to_string(),
            "errorCode": "transparency_security_violation",
        },
        SyncError::TransparencyWitnessFreshnessExpired { .. } => json_obj! {
            "error": err.to_string(),
            "errorCode": "transparency_witness_freshness_expired",
        },
        SyncError::TransparencyProofRefused(_) => json_obj! {
            "error": err.to_string(),
            "errorCode": "transparency_proof_refused",
        },
        SyncError::TransparencyFollowupFailed(inner) => match inner.as_ref() {
            SyncError::HttpStatus(http)
                if http.code.as_deref() == Some("session_refresh_required") =>
            {
                json_obj! {
                    "error": &http.message,
                    "status": http.status,
                    "errorCode": "session_refresh_required",
                }
            }
            _ => json_obj! {
                "error": err.to_string(),
                "errorCode": "transparency_followup_failed",
            },
        },
        other => json_obj! { "error": other.to_string() },
    };
    if server_may_have_committed && let Some(map) = payload.as_object_mut() {
        map.insert("serverMayHaveCommitted".to_owned(), Value::Bool(true));
    }
    payload
}

/// Reconstructs a typed local-storage [`SyncError`] from a savepoint failure
/// payload encoded by [`encode_sync_error_payload`], falling back to
/// [`SyncError::Protocol`] for untagged payloads.
pub(crate) fn decode_savepoint_error_payload(payload: &Value, fallback: &str) -> SyncError {
    let msg = payload
        .get("error")
        .and_then(Value::as_str)
        .unwrap_or(fallback);
    match payload.get("errorCode").and_then(Value::as_str) {
        Some("storage_full") => SyncError::Port(PortError::StorageFull(
            msg.strip_prefix("storage full: ").unwrap_or(msg).to_owned(),
        )),
        Some("storage_busy") => SyncError::Port(PortError::Busy(
            msg.strip_prefix("storage busy: ").unwrap_or(msg).to_owned(),
        )),
        _ => SyncError::Protocol(msg.to_owned()),
    }
}

/// The slices that showed a folder until a change of it found that it is refused, or
/// this install as signed in until one found that its device was removed.
pub(crate) fn refusal_slices(
    spec: &crate::remote::remote_tape::RemoteTapeSpec,
    err: &SyncError,
) -> Vec<&'static str> {
    match (spec, err) {
        (
            crate::remote::remote_tape::RemoteTapeSpec::ContainerMutation(_)
            | crate::remote::remote_tape::RemoteTapeSpec::ContainerDeletePurge(_),
            SyncError::Keying(_)
            | SyncError::TransparencyProofRefused(_)
            | SyncError::TransparencySecurityViolation(_),
        ) => vec!["containers"],
        (_, SyncError::OwnDevice(OwnDeviceFault::Removed { .. })) => vec!["runtime"],
        _ => Vec::new(),
    }
}

/// Whether `err` has to be written down once everything that the run wrote is taken back.
pub(crate) fn outlives_the_run(err: &SyncError) -> bool {
    matches!(
        err,
        SyncError::OwnDevice(OwnDeviceFault::Removed { .. })
            | SyncError::TransparencySecurityViolation(_)
    ) || keying_incident_code(err).is_some()
}

/// Formats a finished remote workflow envelope for `lastWorkflowResult`.
#[inline(never)]
pub(crate) fn encode_remote_workflow_result(
    kind: &'static str,
    operation: &'static str,
    request_id: Option<u64>,
    ok: bool,
    payload: Value,
) -> Value {
    encode_remote_workflow_result_flagged(kind, operation, request_id, ok, payload, false)
}

/// Formats a finished remote workflow envelope for `lastWorkflowResult`,
/// optionally marking `sensitiveResultAvailable: true` when secret fields were
/// stripped from broadcast status and stashed for one-shot caller claim.
#[inline(never)]
pub(crate) fn encode_remote_workflow_result_flagged(
    kind: &'static str,
    operation: &'static str,
    request_id: Option<u64>,
    ok: bool,
    payload: Value,
    sensitive_result_available: bool,
) -> Value {
    let mut map = serde_json::Map::new();
    map.insert("kind".to_owned(), Value::String(kind.to_owned()));
    map.insert("operation".to_owned(), Value::String(operation.to_owned()));
    if let Some(id) = request_id {
        map.insert("requestId".to_owned(), Value::from(id));
    }
    map.insert("ok".to_owned(), Value::Bool(ok));
    if sensitive_result_available {
        map.insert("sensitiveResultAvailable".to_owned(), Value::Bool(true));
    }
    if ok {
        map.insert("data".to_owned(), payload);
    } else if let Value::Object(err_fields) = payload {
        for (k, v) in err_fields {
            map.insert(k, v);
        }
    } else {
        map.insert("error".to_owned(), payload);
    }
    Value::Object(map)
}

/// Encodes a terminal replay-divergence error workflow result, distinguishing
/// pure-read/rejected divergences from those where a mutating server request
/// may already have committed (`replay_diverged_outcome_unknown`).
pub(crate) fn encode_diverged_result(
    kind: &'static str,
    operation: &'static str,
    request_id: Option<u64>,
    msg: &str,
    server_may_have_committed: bool,
) -> Value {
    let code = if server_may_have_committed {
        "replay_diverged_outcome_unknown"
    } else {
        "replay_diverged"
    };
    encode_remote_workflow_result(
        kind,
        operation,
        request_id,
        false,
        json_obj! { "error": msg, "errorCode": code, "serverMayHaveCommitted": server_may_have_committed },
    )
}

/// Appends an `InvalidateSlices` host effect when `slice_keys` is non-empty.
pub(crate) fn push_invalidation_effect(
    effects: &mut Vec<tearleads_client::execution::HostEffect>,
    slice_keys: &[&'static str],
) {
    if !slice_keys.is_empty() {
        effects.push(tearleads_client::execution::HostEffect::InvalidateSlices {
            slice_keys: slice_keys.iter().map(|s| (*s).to_owned()).collect(),
        });
    }
}

/// Decodes a required canonical-base64 byte field.
#[inline(never)]
pub(crate) fn req_b64_bytes(
    params: &Value,
    field: &str,
) -> Result<Vec<u8>, (&'static str, String)> {
    let raw = params
        .get(field)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| ("invalid_params", format!("missing non-empty '{field}'")))?;
    decode_canonical_base64(raw).ok_or_else(|| {
        (
            "invalid_params",
            format!("'{field}' must be canonical base64"),
        )
    })
}

/// Decodes a required canonical-base64 secret into [`Zeroizing<Vec<u8>>`].
#[inline(never)]
pub(crate) fn req_b64_secret(
    params: &Value,
    field: &str,
) -> Result<Zeroizing<Vec<u8>>, (&'static str, String)> {
    req_b64_bytes(params, field).map(Zeroizing::new)
}

/// Decodes an optional positive `u32` parameter.
#[cfg(test)]
#[inline(never)]
pub(crate) fn opt_u32(params: &Value, field: &str) -> Result<Option<u32>, (&'static str, String)> {
    match params.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => v
            .as_u64()
            .and_then(|n| u32::try_from(n).ok())
            .map(Some)
            .ok_or_else(|| {
                (
                    "invalid_params",
                    format!("'{field}' must be a non-negative 32-bit integer"),
                )
            }),
    }
}

/// Decodes an optional `bool` parameter (`Option<bool>`).
#[cfg(test)]
#[inline(never)]
pub(crate) fn opt_bool_tri(
    params: &Value,
    field: &str,
) -> Result<Option<bool>, (&'static str, String)> {
    match params.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Bool(b)) => Ok(Some(*b)),
        Some(_) => Err(("invalid_params", format!("'{field}' must be a boolean"))),
    }
}
