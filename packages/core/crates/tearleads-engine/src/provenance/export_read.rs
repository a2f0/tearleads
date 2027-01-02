//! How the `.tlproof` export reads server answers and signed artifacts.

use std::collections::BTreeSet;

use loro::{ContainerID, ContainerType, JsonMapOp, JsonOpContent, LoroDoc, LoroValue};
use serde_json::Value;
use tearleads_core::keying::document::peer_claim::PEER_CLAIM_METADATA_KEY_PREFIX;
use tearleads_core::keying::{JsValue, KeyingResult, KeyingVerificationCode, read_artifact};

use crate::crdt::document_shape::DOCUMENT_METADATA_MAP_KEY;
use crate::sync::{SyncError, artifact_from_json};

pub(super) fn text<'a>(object: &'a Value, field: &str) -> Option<&'a str> {
    object.get(field).and_then(Value::as_str)
}

/// The text in `field`, unless it is empty.
pub(super) fn filled_text<'a>(object: &'a Value, field: &str) -> Option<&'a str> {
    text(object, field).filter(|text| !text.is_empty())
}

pub(super) fn number(object: &Value, field: &str) -> Option<u64> {
    object.get(field).and_then(Value::as_u64)
}

pub(super) fn list<'a>(object: &'a Value, field: &str) -> Option<&'a [Value]> {
    object
        .get(field)
        .and_then(Value::as_array)
        .map(Vec::as_slice)
}

/// Takes `value`, or refuses the answer that leaves it out.
pub(super) fn required<T>(value: Option<T>, refusal: &str) -> Result<T, SyncError> {
    value.ok_or_else(|| SyncError::protocol(refusal))
}

/// Notes the user that `artifact` names in `field`, whose identity the proof has to hold.
pub(super) fn cite_user(cited_user_ids: &mut BTreeSet<String>, artifact: &Value, field: &str) {
    if let Some(user_id) = filled_text(artifact, field) {
        cited_user_ids.insert(user_id.to_owned());
    }
}

pub(super) fn canonical_json_of_value(val: &Value) -> Result<String, SyncError> {
    Ok(artifact_from_json(val)?.json)
}

/// Reads the signed artifact in `raw`, which is JSON.
pub(super) fn read_signed<T>(
    raw: &str,
    label: &str,
    read: impl FnOnce(JsValue<'_>) -> KeyingResult<T>,
) -> Result<T, SyncError> {
    let value: Value = serde_json::from_str(raw)
        .map_err(|err| SyncError::Protocol(format!("invalid canonical artifact JSON: {err}")))?;
    let artifact = artifact_from_json(&value)?;
    read_artifact(Some(&artifact), label, read)
        .map_err(|err| SyncError::Protocol(err.to_string()))?
        .map_err(SyncError::Keying)
}

/// Every claim that a peer of `doc` has written about itself, with the peer, in the order of
/// the history.
///
/// What a peer writes under the name of another is left out. Otherwise anybody who can edit
/// could keep the document from being exported or verified.
pub(super) fn own_peer_claims(doc: &LoroDoc) -> Result<Vec<(String, String)>, SyncError> {
    let refused = |reason| SyncError::refused(KeyingVerificationCode::InvalidShape, reason);
    let history = doc
        .export_json_updates_without_peer_compression(&loro::VersionVector::new(), &doc.oplog_vv())
        .map_err(|err| {
            refused(format!(
                "failed to export the Loro oplog for its PeerClaims: {err}"
            ))
        })?;
    let metadata = ContainerID::new_root(DOCUMENT_METADATA_MAP_KEY, ContainerType::Map);
    let mut claims = Vec::new();
    for change in &history.changes {
        let peer_id = change.id.peer.to_string();
        let own_key = format!("{PEER_CLAIM_METADATA_KEY_PREFIX}{peer_id}");
        for op in &change.ops {
            if op.container == metadata
                && let JsonOpContent::Map(JsonMapOp::Insert { key, value }) = &op.content
                && *key == own_key
            {
                let LoroValue::String(raw) = value else {
                    return Err(refused(format!(
                        "non-string PeerClaim op authored by peer {peer_id}"
                    )));
                };
                claims.push((peer_id.clone(), raw.to_string()));
            }
        }
    }
    Ok(claims)
}
