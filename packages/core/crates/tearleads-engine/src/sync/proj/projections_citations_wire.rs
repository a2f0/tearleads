//! Wire-JSON bundle completion and canonical citation digest helpers for
//! [`super::projections_citations`].
//!
//! Matches `packages/validators/src/util/servedManifestBundle.ts` and
//! `packages/crypto/src/keying/core/canonicalJsonGuard.ts` bit-for-bit.

use serde_json::{Map, Value};
use tearleads_core::canonical::{KeyingHashDomain, keying_domain_hash, parse_canonical_json};

use crate::sync::{SyncError, hex_lower};

const MANIFEST_STATE_FIELDS: &[&str] = &[
    "version",
    "organizationId",
    "epoch",
    "previousManifestHash",
    "eventHash",
];
const CONTAINER_BODY_STATE_FIELDS: &[&str] = &["containerKeyEpochId", "containerKeyPublicKey"];

/// Completes a `ServedAccessManifestBundle` by restoring every derived `state`
/// field named by the bundle's own signed `manifest` and `event.body` bytes,
/// deleting fields absent from those signed bytes so downstream verifiers
/// reject malformed states identically to `completeServedAccessManifestBundle`.
///
/// # Errors
/// Returns [`SyncError::Protocol`] if the bundle is not a JSON object with an
/// object `manifest` and `event`.
pub fn complete_served_access_manifest_bundle(bundle: &Value) -> Result<Value, SyncError> {
    let obj = bundle.as_object().ok_or_else(|| {
        SyncError::protocol("served access manifest bundle must be a JSON object")
    })?;
    let manifest = obj
        .get("manifest")
        .and_then(Value::as_object)
        .ok_or_else(|| {
            SyncError::protocol("served access manifest bundle missing manifest object")
        })?;
    let event = obj
        .get("event")
        .and_then(Value::as_object)
        .ok_or_else(|| SyncError::protocol("served access manifest bundle missing event object"))?;
    let mut state = obj
        .get("state")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();

    let object_id_field = match manifest.get("objectKind").and_then(Value::as_str) {
        Some("container") => Some("containerId"),
        Some("document") => Some("documentId"),
        _ => None,
    };
    if let Some(id_field) = object_id_field {
        for &field in MANIFEST_STATE_FIELDS {
            copy_or_remove(&mut state, field, manifest.get(field));
        }
        copy_or_remove(&mut state, id_field, manifest.get("objectId"));
        if id_field == "containerId"
            && let Some(body) = event.get("body").and_then(Value::as_object)
        {
            for &field in CONTAINER_BODY_STATE_FIELDS {
                copy_or_remove(&mut state, field, body.get(field));
            }
        }
    }

    let mut completed = obj.clone();
    completed.insert("state".to_owned(), Value::Object(state));
    Ok(Value::Object(completed))
}

/// Converts a full `AccessManifestBundle` into its reduced served wire form
/// (`toServedAccessManifestBundle`) by removing derived `state` fields.
///
/// # Errors
/// Returns [`SyncError::Protocol`] if the bundle shape is invalid.
pub fn to_served_access_manifest_bundle(bundle: &Value) -> Result<Value, SyncError> {
    let obj = bundle
        .as_object()
        .ok_or_else(|| SyncError::protocol("access manifest bundle must be a JSON object"))?;
    let manifest = obj
        .get("manifest")
        .and_then(Value::as_object)
        .ok_or_else(|| SyncError::protocol("access manifest bundle missing manifest object"))?;
    let event = obj
        .get("event")
        .and_then(Value::as_object)
        .ok_or_else(|| SyncError::protocol("access manifest bundle missing event object"))?;
    let mut state = obj
        .get("state")
        .and_then(Value::as_object)
        .cloned()
        .ok_or_else(|| SyncError::protocol("access manifest bundle missing state object"))?;

    let object_id_field = match manifest.get("objectKind").and_then(Value::as_str) {
        Some("container") => Some("containerId"),
        Some("document") => Some("documentId"),
        _ => None,
    };
    if let Some(id_field) = object_id_field {
        for &field in MANIFEST_STATE_FIELDS {
            let _ = state.remove(field);
        }
        let _ = state.remove(id_field);
        if id_field == "containerId" && event.get("body").is_some_and(Value::is_object) {
            for &field in CONTAINER_BODY_STATE_FIELDS {
                let _ = state.remove(field);
            }
        }
    }
    Ok(crate::json_obj! {
        "event": obj.get("event").cloned().unwrap_or(Value::Null),
        "manifest": obj.get("manifest").cloned().unwrap_or(Value::Null),
        "manifestHash": obj.get("manifestHash").cloned().unwrap_or(Value::Null),
        "state": Value::Object(state),
    })
}

fn copy_or_remove(target: &mut Map<String, Value>, key: &str, value: Option<&Value>) {
    if let Some(val) = value {
        target.insert(key.to_owned(), val.clone());
    } else {
        let _ = target.remove(key);
    }
}

/// Computes `computeContainerKekLevelDigest` (`tearleads.keying.container-kek-level-citation`)
/// with `containerManifestHistory` normalized to `[]`.
///
/// # Errors
/// Returns [`SyncError::Crypto`] or [`SyncError::Protocol`] if `level` is not
/// valid canonical JSON.
pub fn compute_container_kek_level_digest(level: &Value) -> Result<String, SyncError> {
    let normalized = match level.as_object() {
        Some(obj) if obj.contains_key("containerManifestHistory") => {
            let mut copy = obj.clone();
            copy.insert(
                "containerManifestHistory".to_owned(),
                Value::Array(Vec::new()),
            );
            Value::Object(copy)
        }
        _ => level.clone(),
    };
    let raw = serde_json::to_string(&normalized)
        .map_err(|err| SyncError::Protocol(format!("failed to serialize KEK level: {err}")))?;
    let parsed = parse_canonical_json(&raw)
        .map_err(|err| SyncError::Crypto(format!("KEK level is not canonical JSON: {err}")))?;
    Ok(hex_lower(&keying_domain_hash(
        KeyingHashDomain::ContainerKekLevelCitation,
        &parsed,
    )))
}

/// Computes `computeAccessManifestBundleDigest` (`tearleads.keying.access-manifest-bundle-citation`)
/// over `{ event, manifest, manifestHash, state }`.
///
/// # Errors
/// Returns [`SyncError::Crypto`] or [`SyncError::Protocol`] if the bundle is
/// missing required fields or not valid canonical JSON.
pub fn compute_access_manifest_bundle_digest(bundle: &Value) -> Result<String, SyncError> {
    let obj = bundle
        .as_object()
        .ok_or_else(|| SyncError::protocol("access manifest bundle must be a JSON object"))?;
    let served = crate::json_obj! {
        "event": obj.get("event").ok_or_else(|| SyncError::protocol("bundle missing event"))?,
        "manifest": obj.get("manifest").ok_or_else(|| SyncError::protocol("bundle missing manifest"))?,
        "manifestHash": obj.get("manifestHash").and_then(Value::as_str)
            .ok_or_else(|| SyncError::protocol("bundle missing manifestHash"))?,
        "state": obj.get("state").ok_or_else(|| SyncError::protocol("bundle missing state"))?,
    };
    let raw = serde_json::to_string(&served)
        .map_err(|err| SyncError::Protocol(format!("failed to serialize bundle digest: {err}")))?;
    let parsed = parse_canonical_json(&raw)
        .map_err(|err| SyncError::Crypto(format!("bundle is not canonical JSON: {err}")))?;
    Ok(hex_lower(&keying_domain_hash(
        KeyingHashDomain::AccessManifestBundleCitation,
        &parsed,
    )))
}
