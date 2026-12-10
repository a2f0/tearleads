//! Cryptographic verification of container writer projections (`path` and
//! `containerKeks`) and signed access-event manifest bundles against trusted
//! `WriterKeyIdentity` ML-DSA-87 keys before any mutation trusts a served
//! `containerKeyPublicKey` or path state.

use std::collections::BTreeMap;

use serde_json::Value;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::container::access::{AccessEventBody, verify_signed_access_event};
use tearleads_core::keying::{Obligations, read_artifacts};

use super::super::crypto_kek_wrap::compute_container_key_epoch_hash;
use super::super::document_sync_types::WriterKeyIdentity;
use super::super::{SyncError, artifact_from_json, hex_lower, verify_obligations};
use super::ack_verify::req_str;
use super::author::derive_container_manifest_from_state;
pub use super::projection_verify_doc::verify_document_writer_projection;
use super::wire_types::MAX_CONTAINER_PATH_LENGTH;

pub(super) const MAX_HISTORY_CHAIN_STEPS: usize = 512;

/// Cryptographically verifies every manifest bundle and KEK-epoch binding in a
/// `ContainerWriterProjection` against `signer_public_keys`.
///
/// # Errors
/// Returns [`SyncError::Crypto`], [`SyncError::Keying`], or [`SyncError::Protocol`]
/// if any signature, signer identity, history link, or public-key binding fails.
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
    let org_id = verify_container_manifest_path(path, &history_by_hash, signer_public_keys)?;
    for (bundle, level) in path.iter().zip(keks.iter()) {
        verify_kek_level_against_bundle(bundle, level)?;
    }
    let leaf_state = path
        .last()
        .and_then(|b| b.get("state"))
        .ok_or_else(|| SyncError::Protocol("projection leaf missing state".to_owned()))?;
    let leaf_cid = req_str(leaf_state, "containerId", "projection leaf")?;
    if let Some(top_cid) = projection.get("containerId").and_then(Value::as_str)
        && top_cid != leaf_cid
    {
        return Err(SyncError::Crypto(
            "projection containerId disagrees with verified leaf state".to_owned(),
        ));
    }
    if let Some(top_org) = projection.get("organizationId").and_then(Value::as_str)
        && top_org != org_id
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
) -> Result<String, SyncError> {
    let mut org_id: Option<String> = None;
    let mut prev_cid: Option<String> = None;
    for (idx, bundle) in path.iter().enumerate() {
        let verified =
            verify_container_bundle_signed_key(bundle, history_by_hash, signer_public_keys, 0)?;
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
        prev_cid = Some(verified.container_id);
    }
    org_id.ok_or_else(|| SyncError::Protocol("empty container path".to_owned()))
}

struct VerifiedContainerBundleFacts {
    container_id: String,
    organization_id: String,
    parent_id: Option<String>,
    key_epoch_id: String,
    key_public_key: String,
}

fn verify_container_bundle_signed_key(
    bundle: &Value,
    history_by_hash: &BTreeMap<String, &Value>,
    signer_public_keys: &BTreeMap<WriterKeyIdentity, Vec<u8>>,
    depth: usize,
) -> Result<VerifiedContainerBundleFacts, SyncError> {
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
    let container_id = req_str(state, "containerId", "container state")?;
    let organization_id = req_str(state, "organizationId", "container state")?;
    if req_str(raw_event, "objectId", "container event")? != container_id {
        return Err(SyncError::Crypto(
            "container event objectId disagrees with state".to_owned(),
        ));
    }
    if req_str(state, "eventHash", "container state")? != event_hash {
        return Err(SyncError::Crypto(
            "container state eventHash disagrees with signed event".to_owned(),
        ));
    }
    let derived = derive_container_manifest_from_state(state)?;
    if derived.manifest_hash != claimed_hash || derived.manifest != *raw_manifest {
        return Err(SyncError::Crypto(
            "container manifestHash disagrees with derived state".to_owned(),
        ));
    }
    let key_epoch_id = req_str(state, "containerKeyEpochId", "container state")?;
    let key_public_key = req_str(state, "containerKeyPublicKey", "container state")?;
    let parent_id = state
        .get("parentContainerId")
        .and_then(Value::as_str)
        .map(str::to_owned);
    verify_container_body_key_binding(
        container_id,
        organization_id,
        key_epoch_id,
        key_public_key,
        state,
        raw_body,
        history_by_hash,
        signer_public_keys,
        depth,
    )?;
    Ok(VerifiedContainerBundleFacts {
        container_id: container_id.to_owned(),
        organization_id: organization_id.to_owned(),
        parent_id,
        key_epoch_id: key_epoch_id.to_owned(),
        key_public_key: key_public_key.to_owned(),
    })
}

#[allow(clippy::too_many_arguments)]
fn verify_container_body_key_binding(
    container_id: &str,
    organization_id: &str,
    key_epoch_id: &str,
    key_public_key: &str,
    state: &Value,
    raw_body: &Value,
    history_by_hash: &BTreeMap<String, &Value>,
    signer_public_keys: &BTreeMap<WriterKeyIdentity, Vec<u8>>,
    depth: usize,
) -> Result<(), SyncError> {
    let event_type = req_str(raw_body, "eventType", "container event body")?;
    match event_type {
        "container.create" | "container.rekey" | "container.revoke" | "container.move"
        | "container.recite" => {
            if req_str(raw_body, "containerKeyEpochId", "container body")? != key_epoch_id
                || req_str(raw_body, "containerKeyPublicKey", "container body")? != key_public_key
            {
                return Err(SyncError::Crypto(format!(
                    "container {container_id} state key disagrees with signed {event_type} body"
                )));
            }
            if event_type == "container.create"
                && (state.get("epoch").and_then(Value::as_u64) != Some(1)
                    || state.get("parentContainerId") != raw_body.get("parentContainerId")
                    || state.get("parentManifestHash") != raw_body.get("parentManifestHash")
                    || state.get("metadataDocumentId") != raw_body.get("metadataDocumentId"))
            {
                return Err(SyncError::Crypto(
                    "container.create state disagrees with signed body".to_owned(),
                ));
            }
            if event_type == "container.move"
                && (state.get("parentContainerId") != raw_body.get("parentContainerId")
                    || state.get("parentManifestHash") != raw_body.get("parentManifestHash"))
            {
                return Err(SyncError::Crypto(
                    "container.move state disagrees with signed body".to_owned(),
                ));
            }
            Ok(())
        }
        "container.grant" => {
            let prev_hash = req_str(state, "previousManifestHash", "container.grant state")?;
            let prev_bundle = history_by_hash.get(prev_hash).copied().ok_or_else(|| {
                SyncError::Crypto(format!(
                    "container.grant for {container_id} missing verified predecessor {prev_hash}"
                ))
            })?;
            let prev = verify_container_bundle_signed_key(
                prev_bundle,
                history_by_hash,
                signer_public_keys,
                depth + 1,
            )?;
            if prev.container_id != container_id
                || prev.organization_id != organization_id
                || prev.key_epoch_id != key_epoch_id
                || prev.key_public_key != key_public_key
            {
                return Err(SyncError::Crypto(format!(
                    "container.grant for {container_id} altered container key without rotation"
                )));
            }
            Ok(())
        }
        other => Err(SyncError::Crypto(format!(
            "unsupported container eventType {other}"
        ))),
    }
}

fn verify_kek_level_against_bundle(bundle: &Value, level: &Value) -> Result<(), SyncError> {
    let state = bundle
        .get("state")
        .ok_or_else(|| SyncError::Protocol("container bundle missing state".to_owned()))?;
    let cid = req_str(state, "containerId", "container state")?;
    let ep_id = req_str(state, "containerKeyEpochId", "container state")?;
    if req_str(level, "containerId", "containerKek")? != cid
        || req_str(level, "containerKeyEpochId", "containerKek")? != ep_id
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
    if req_str(key_epoch, "containerId", "keyEpoch")? != cid
        || req_str(key_epoch, "id", "keyEpoch")? != ep_id
        || key_epoch.get("keyEpoch") != level.get("containerKeyEpoch")
    {
        return Err(SyncError::Crypto(format!(
            "containerKek keyEpoch identity mismatch for {cid}"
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
