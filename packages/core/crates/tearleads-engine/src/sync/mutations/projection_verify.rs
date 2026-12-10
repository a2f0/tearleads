//! Cryptographic verification of container writer projections (`path` and
//! `containerKeks`) via full genesis-to-leaf signed state replay against
//! trusted `WriterKeyIdentity` ML-DSA-87 keys.

use std::collections::BTreeMap;

use serde_json::Value;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::container::access::{AccessEventBody, verify_signed_access_event};
use tearleads_core::keying::{Obligations, read_artifacts};

use super::super::crypto_kek_wrap::compute_container_key_epoch_hash;
use super::super::document_sync_types::WriterKeyIdentity;
use super::super::{SyncError, artifact_from_json, hex_lower, verify_obligations};
use super::ack_verify::req_str;
use super::projection_replay::{
    ReplayedContainerFacts, replay_container_create, replay_container_transition,
};
pub use super::projection_verify_doc::verify_document_writer_projection;
use super::wire_types::MAX_CONTAINER_PATH_LENGTH;

pub(super) const MAX_HISTORY_CHAIN_STEPS: usize = 512;

/// Cryptographically verifies every manifest bundle and KEK-epoch binding in a
/// `ContainerWriterProjection` against `signer_public_keys`, replaying the full
/// signed event chain from `container.create` to leaf for every level.
///
/// # Errors
/// Returns [`SyncError::Crypto`], [`SyncError::Keying`], or [`SyncError::Protocol`]
/// if any signature, signer identity, replayed state field, or KEK level binding fails.
pub fn verify_container_writer_projection(
    projection: &Value,
    extra_history: &[Value],
    signer_public_keys: &BTreeMap<WriterKeyIdentity, Vec<u8>>,
) -> Result<(), SyncError> {
    let path = projection
        .get("path")
        .and_then(Value::as_array)
        .filter(|a| !a.is_empty() && a.len() <= MAX_CONTAINER_PATH_LENGTH)
        .ok_or_else(|| SyncError::Protocol("projection missing valid path".to_owned()))?;
    let keks = projection
        .get("containerKeks")
        .and_then(Value::as_array)
        .filter(|a| a.len() == path.len())
        .ok_or_else(|| {
            SyncError::Protocol("projection containerKeks length must match path".to_owned())
        })?;
    let mut history_by_hash = collect_history_by_hash(extra_history);
    for level in keks {
        if let Some(hist) = level
            .get("containerManifestHistory")
            .and_then(Value::as_array)
        {
            for b in hist {
                if let Some(mh) = b.get("manifestHash").and_then(Value::as_str) {
                    let _ = history_by_hash.insert(mh.to_owned(), b);
                }
            }
        }
    }
    let verified_path = verify_container_manifest_path(path, &history_by_hash, signer_public_keys)?;
    for (verified, level) in verified_path.iter().zip(keks.iter()) {
        verify_kek_level_against_bundle(verified, level)?;
    }
    let leaf = verified_path
        .last()
        .ok_or_else(|| SyncError::Protocol("empty verified container path".to_owned()))?;
    if let Some(top_cid) = projection.get("containerId").and_then(Value::as_str)
        && top_cid != leaf.container_id
    {
        return Err(SyncError::Crypto(
            "projection containerId disagrees with verified leaf state".to_owned(),
        ));
    }
    if let Some(top_org) = projection.get("organizationId").and_then(Value::as_str)
        && top_org != leaf.organization_id
    {
        return Err(SyncError::Crypto(
            "projection organizationId disagrees with verified path".to_owned(),
        ));
    }
    Ok(())
}

pub(super) fn verify_container_manifest_path(
    path: &[Value],
    history_by_hash: &BTreeMap<String, &Value>,
    signer_public_keys: &BTreeMap<WriterKeyIdentity, Vec<u8>>,
) -> Result<Vec<ReplayedContainerFacts>, SyncError> {
    let mut verified_nodes = Vec::with_capacity(path.len());
    let mut org_id: Option<String> = None;
    let mut prev_cid: Option<String> = None;
    for (idx, bundle) in path.iter().enumerate() {
        let verified =
            verify_container_bundle_chain(bundle, history_by_hash, signer_public_keys, 0)?;
        if let Some(expected_org) = org_id.as_deref() {
            if verified.organization_id != expected_org {
                return Err(SyncError::Crypto(
                    "container path spans multiple organizations".to_owned(),
                ));
            }
        } else {
            org_id = Some(verified.organization_id.clone());
        }
        if idx == 0 {
            if verified.parent_id.is_some() {
                return Err(SyncError::Crypto(
                    "container path root carries unexpected parentContainerId".to_owned(),
                ));
            }
        } else if verified.parent_id.as_deref() != prev_cid.as_deref() {
            return Err(SyncError::Crypto(
                "container path parentContainerId linkage mismatch".to_owned(),
            ));
        }
        prev_cid = Some(verified.container_id.clone());
        verified_nodes.push(verified);
    }
    Ok(verified_nodes)
}

fn verify_container_bundle_chain(
    bundle: &Value,
    history_by_hash: &BTreeMap<String, &Value>,
    signer_public_keys: &BTreeMap<WriterKeyIdentity, Vec<u8>>,
    depth: usize,
) -> Result<ReplayedContainerFacts, SyncError> {
    if depth > MAX_HISTORY_CHAIN_STEPS {
        return Err(SyncError::Crypto(
            "container manifest history chain exceeded maximum depth".to_owned(),
        ));
    }
    let (raw_event, raw_body, raw_manifest, claimed_hash, state, event_hash) =
        verify_signed_access_bundle_event(bundle, "container", signer_public_keys)?;
    if req_str(raw_event, "objectKind", "container event")? != "container" {
        return Err(SyncError::Crypto(
            "container bundle event objectKind mismatch".to_owned(),
        ));
    }
    let event_type = req_str(raw_body, "eventType", "container event body")?;
    if event_type == "container.create" {
        return replay_container_create(
            raw_event,
            raw_body,
            raw_manifest,
            claimed_hash,
            state,
            &event_hash,
        );
    }
    let prev_hash = req_str(raw_event, "previousManifestHash", "container event")?;
    let prev_bundle = history_by_hash.get(prev_hash).copied().ok_or_else(|| {
        SyncError::Crypto(format!(
            "{event_type} missing verified predecessor manifest {prev_hash}"
        ))
    })?;
    let prev =
        verify_container_bundle_chain(prev_bundle, history_by_hash, signer_public_keys, depth + 1)?;
    replay_container_transition(
        &prev,
        raw_event,
        raw_body,
        raw_manifest,
        claimed_hash,
        state,
        &event_hash,
    )
}

fn verify_kek_level_against_bundle(
    verified: &ReplayedContainerFacts,
    level: &Value,
) -> Result<(), SyncError> {
    let cid = verified.container_id.as_str();
    let ep_id = req_str(&verified.state, "containerKeyEpochId", "container state")?;
    let expected_ep = u64::from(verified.key_epoch);
    if req_str(level, "containerId", "containerKek")? != cid
        || req_str(level, "containerKeyEpochId", "containerKek")? != ep_id
        || level.get("containerKeyEpoch").and_then(Value::as_u64) != Some(expected_ep)
    {
        return Err(SyncError::Crypto(format!(
            "containerKek level for {cid} disagrees with verified manifest state"
        )));
    }
    let key_epoch = level
        .get("keyEpoch")
        .ok_or_else(|| SyncError::Protocol("containerKek missing keyEpoch".to_owned()))?;
    let claimed_ke_hash = req_str(level, "keyEpochHash", "containerKek")?;
    if compute_container_key_epoch_hash(key_epoch)? != claimed_ke_hash {
        return Err(SyncError::Crypto(format!(
            "containerKek keyEpochHash mismatch for {cid}"
        )));
    }
    let level_parent = level
        .get("parentContainerKeyEpochId")
        .and_then(Value::as_str);
    let ke_parent = key_epoch
        .get("parentContainerKeyEpochId")
        .and_then(Value::as_str);
    if req_str(key_epoch, "containerId", "keyEpoch")? != cid
        || req_str(key_epoch, "id", "keyEpoch")? != ep_id
        || key_epoch.get("keyEpoch").and_then(Value::as_u64) != Some(expected_ep)
        || level_parent != ke_parent
    {
        return Err(SyncError::Crypto(format!(
            "containerKek keyEpoch identity or parentContainerKeyEpochId mismatch for {cid}"
        )));
    }
    Ok(())
}

#[allow(clippy::type_complexity)]
pub(super) fn verify_signed_access_bundle_event<'a>(
    bundle: &'a Value,
    label: &str,
    signer_public_keys: &BTreeMap<WriterKeyIdentity, Vec<u8>>,
) -> Result<(&'a Value, &'a Value, &'a Value, &'a str, &'a Value, String), SyncError> {
    let ev_obj = bundle
        .get("event")
        .and_then(Value::as_object)
        .ok_or_else(|| SyncError::Protocol(format!("{label} bundle missing event object")))?;
    let raw_event = ev_obj
        .get("event")
        .ok_or_else(|| SyncError::Protocol(format!("{label} bundle missing event.event")))?;
    let raw_body = ev_obj
        .get("body")
        .ok_or_else(|| SyncError::Protocol(format!("{label} bundle missing event.body")))?;
    let raw_manifest = bundle
        .get("manifest")
        .ok_or_else(|| SyncError::Protocol(format!("{label} bundle missing manifest")))?;
    let claimed_hash = req_str(bundle, "manifestHash", &format!("{label} bundle"))?;
    let state = bundle
        .get("state")
        .ok_or_else(|| SyncError::Protocol(format!("{label} bundle missing state")))?;

    let signer_pk = resolve_signer_pk(raw_event, signer_public_keys)?;
    let ev_art = artifact_from_json(raw_event)?;
    let body_art = artifact_from_json(raw_body)?;
    let mut obligations = Obligations::new();
    let event_hash = read_artifacts(
        [(Some(&body_art), "body"), (Some(&ev_art), "event")],
        |[body_v, ev_v]| {
            let verified = verify_signed_access_event(
                AccessEventBody::Value(body_v),
                ev_v,
                signer_pk,
                &mut obligations,
            )?;
            Ok(hex_lower(&verified.event_hash))
        },
    )??;
    verify_obligations(&obligations)?;
    if let Some(claimed_ev) = ev_obj.get("eventHash").and_then(Value::as_str)
        && claimed_ev != event_hash
    {
        return Err(SyncError::Crypto(format!(
            "{label} bundle eventHash mismatch"
        )));
    }
    if state.get("organizationId") != raw_event.get("organizationId")
        || state.get("previousManifestHash") != raw_event.get("previousManifestHash")
    {
        return Err(SyncError::Crypto(format!(
            "{label} state organizationId/previousManifestHash disagrees with signed event"
        )));
    }
    Ok((
        raw_event,
        raw_body,
        raw_manifest,
        claimed_hash,
        state,
        event_hash,
    ))
}

pub(super) fn resolve_signer_pk<'a>(
    signed_obj: &Value,
    signer_public_keys: &'a BTreeMap<WriterKeyIdentity, Vec<u8>>,
) -> Result<&'a [u8], SyncError> {
    let uid = req_str(signed_obj, "signerUserId", "signed object")?;
    let did = req_str(signed_obj, "signerDeviceId", "signed object")?;
    let fp = req_str(signed_obj, "signerKeyFingerprint", "signed object")?;
    let pk = signer_public_keys
        .get(&WriterKeyIdentity::new(uid, did, fp))
        .ok_or_else(|| {
            SyncError::Crypto(format!(
                "missing trusted ML-DSA-87 public key for signer {uid}/{did}/{fp}"
            ))
        })?;
    if hex_lower(&sha256_bytes(pk)) != fp {
        return Err(SyncError::Crypto(format!(
            "trusted public key fingerprint mismatch for signer {uid}/{did}"
        )));
    }
    Ok(pk.as_slice())
}

pub(super) fn collect_history_by_hash(bundles: &[Value]) -> BTreeMap<String, &Value> {
    let mut map = BTreeMap::new();
    for b in bundles {
        if let Some(mh) = b.get("manifestHash").and_then(Value::as_str) {
            let _ = map.insert(mh.to_owned(), b);
        }
    }
    map
}
