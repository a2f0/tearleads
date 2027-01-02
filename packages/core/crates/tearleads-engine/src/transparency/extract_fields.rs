//! Reads the fields of response and request JSON, and refuses what is missing.

use serde_json::Value;
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};

use crate::sync::SyncError;

#[inline(never)]
pub(super) fn proof_refusal(refusal: KeyingRefusal) -> SyncError {
    SyncError::TransparencyProofRefused(Box::new(refusal))
}

#[inline(never)]
pub(super) fn shape_refusal(msg: &str) -> SyncError {
    proof_refusal(KeyingRefusal::verification(
        KeyingVerificationCode::InvalidShape,
        msg,
    ))
}

#[inline(never)]
fn missing_field_refusal(kind: &str, key: &str) -> SyncError {
    shape_refusal(&format!("transparency leaf missing {kind} '{key}'"))
}

#[inline(never)]
pub(super) fn req_str<'a>(obj: &'a Value, key: &str) -> Result<&'a str, SyncError> {
    obj.get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| missing_field_refusal("string", key))
}

/// The signed content key bundle of the document object in `parent[key]`.
pub(super) fn document_signed_bundle<'a>(parent: &'a Value, key: &str) -> Option<&'a Value> {
    signed_content_key_bundle(parent.get(key)?)
}

/// The text `key` of the access event in `req_body`.
pub(super) fn event_str<'a>(req_body: Option<&'a Value>, key: &str) -> Option<&'a str> {
    opt_str(req_body?.get("event")?, key)
}

/// The signed content key bundle of the document object `document`.
pub(super) fn signed_content_key_bundle(document: &Value) -> Option<&Value> {
    document.get("contentKeyBundle")?.get("signedBundle")
}

#[inline(never)]
pub(super) fn opt_str<'a>(obj: &'a Value, key: &str) -> Option<&'a str> {
    obj.get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
}

#[inline(never)]
pub(super) fn req_u64(obj: &Value, key: &str) -> Result<u64, SyncError> {
    obj.get(key)
        .and_then(Value::as_u64)
        .ok_or_else(|| missing_field_refusal("u64", key))
}
