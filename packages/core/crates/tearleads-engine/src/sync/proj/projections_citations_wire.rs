//! Wire-JSON bundle completion and canonical citation digest helpers for
//! [`super::projections_citations`].
//!
//! Matches `packages/validators/src/util/servedManifestBundle.ts` and
//! `packages/crypto/src/keying/core/canonicalJsonGuard.ts` bit-for-bit.

use serde_json::Value;
use tearleads_core::canonical::{KeyingHashDomain, keying_domain_hash, parse_canonical_json};

use crate::sync::transport::fields_parse::{req_object, req_str, req_value};
use crate::sync::{SyncError, hex_lower};

const MANIFEST_STATE_FIELDS: &[&str] = &[
    "version",
    "organizationId",
    "epoch",
    "previousManifestHash",
    "eventHash",
];
const CONTAINER_BODY_STATE_FIELDS: &[&str] = &["containerKeyEpochId", "containerKeyPublicKey"];
const BUNDLE: &str = "access manifest bundle";

/// The fields of a bundle's `state` that its signed `manifest` and `event.body`
/// determine, with the value that they have there.
fn signed_state_fields(bundle: &Value) -> Result<Vec<(&'static str, Option<&Value>)>, SyncError> {
    let manifest = req_object(bundle, "manifest", BUNDLE)?;
    let event = req_object(bundle, "event", BUNDLE)?;
    let id_field = match manifest.get("objectKind").and_then(Value::as_str) {
        Some("container") => "containerId",
        Some("document") => "documentId",
        _ => return Ok(Vec::new()),
    };
    let mut fields = vec![(id_field, manifest.get("objectId"))];
    let of_manifest = MANIFEST_STATE_FIELDS.iter();
    fields.extend(of_manifest.map(|&field| (field, manifest.get(field))));
    if id_field == "containerId"
        && let Some(body) = event.get("body").and_then(Value::as_object)
    {
        let of_body = CONTAINER_BODY_STATE_FIELDS.iter();
        fields.extend(of_body.map(|&field| (field, body.get(field))));
    }
    Ok(fields)
}

/// Completes a `ServedAccessManifestBundle` by restoring every derived `state`
/// field named by the bundle's own signed `manifest` and `event.body` bytes,
/// deleting fields absent from those signed bytes so downstream verifiers
/// reject malformed states identically to `completeServedAccessManifestBundle`.
///
/// # Errors
/// Returns [`SyncError::Protocol`] if the bundle is not a JSON object with an
/// object `manifest` and `event`.
pub fn complete_served_access_manifest_bundle(bundle: &Value) -> Result<Value, SyncError> {
    let signed = signed_state_fields(bundle)?;
    let state = bundle.get("state").and_then(Value::as_object);
    let mut state = state.cloned().unwrap_or_default();
    for (field, value) in signed {
        match value {
            Some(value) => drop(state.insert(field.to_owned(), value.clone())),
            None => drop(state.remove(field)),
        }
    }
    let mut completed = bundle.clone();
    if let Some(bundle) = completed.as_object_mut() {
        bundle.insert("state".to_owned(), Value::Object(state));
    }
    Ok(completed)
}

/// Converts a full `AccessManifestBundle` into its reduced served wire form
/// (`toServedAccessManifestBundle`) by removing derived `state` fields.
///
/// # Errors
/// Returns [`SyncError::Protocol`] if the bundle shape is invalid.
pub fn to_served_access_manifest_bundle(bundle: &Value) -> Result<Value, SyncError> {
    let signed = signed_state_fields(bundle)?;
    let mut state = req_object(bundle, "state", BUNDLE)?.clone();
    for (field, _) in signed {
        let _ = state.remove(field);
    }
    Ok(crate::json_obj! {
        "event": bundle.get("event"),
        "manifest": bundle.get("manifest"),
        "manifestHash": bundle.get("manifestHash"),
        "state": Value::Object(state),
    })
}

/// The digest that stands for `value` in a citation.
fn citation_digest(
    domain: KeyingHashDomain,
    value: &Value,
    label: &str,
) -> Result<String, SyncError> {
    let raw = serde_json::to_string(value)
        .map_err(|err| SyncError::Protocol(format!("failed to serialize {label}: {err}")))?;
    let parsed = parse_canonical_json(&raw)
        .map_err(|err| SyncError::Crypto(format!("{label} is not canonical JSON: {err}")))?;
    Ok(hex_lower(&keying_domain_hash(domain, &parsed)))
}

/// Computes `computeContainerKekLevelDigest` (`tearleads.keying.container-kek-level-citation`)
/// with `containerManifestHistory` normalized to `[]`.
///
/// # Errors
/// Returns [`SyncError::Crypto`] or [`SyncError::Protocol`] if `level` is not
/// valid canonical JSON.
pub fn compute_container_kek_level_digest(level: &Value) -> Result<String, SyncError> {
    let mut level = level.clone();
    if let Some(history) = level.get_mut("containerManifestHistory") {
        *history = Value::Array(Vec::new());
    }
    citation_digest(
        KeyingHashDomain::ContainerKekLevelCitation,
        &level,
        "KEK level",
    )
}

/// Computes `computeAccessManifestBundleDigest` (`tearleads.keying.access-manifest-bundle-citation`)
/// over `{ event, manifest, manifestHash, state }`.
///
/// # Errors
/// Returns [`SyncError::Crypto`] or [`SyncError::Protocol`] if the bundle is
/// missing required fields or not valid canonical JSON.
pub fn compute_access_manifest_bundle_digest(bundle: &Value) -> Result<String, SyncError> {
    let served = crate::json_obj! {
        "event": req_value(bundle, "event", BUNDLE)?,
        "manifest": req_value(bundle, "manifest", BUNDLE)?,
        "manifestHash": req_str(bundle, "manifestHash", BUNDLE)?,
        "state": req_value(bundle, "state", BUNDLE)?,
    };
    citation_digest(
        KeyingHashDomain::AccessManifestBundleCitation,
        &served,
        BUNDLE,
    )
}
