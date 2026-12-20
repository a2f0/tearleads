//! Cryptographic verification of container writer projections (`path` and
//! `containerKeks`) delegating full transition and authorization checks to
//! `tearleads-core`'s [`verify_container_access_manifest`] with iterative
//! memoization by `manifestHash`.

use std::collections::BTreeSet;

use serde_json::Value;
use tearleads_core::canonical::{ArtifactSigner, parse_artifact_signer};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::container::access::{AccessEventBody, verify_signed_access_event};
use tearleads_core::keying::{Obligations, read_artifacts};

use super::super::crypto_kek_wrap::{
    compute_container_kek_recipient_target_hash, compute_container_key_epoch_hash,
};
use super::super::document_sync_types::WriterKeyIdentity;
use super::super::{SyncError, artifact_from_json, hex_lower, verify_obligations};
use super::ack_verify::{expected_targets_json, req_str};
use super::author::GroupPrincipalPolicyRef;
use super::projection_citations::assert_served_ancestors_descend_from_citations;
use super::projection_replay::{
    VerificationMemo, VerifiedContainerNode, verify_container_bundle_memoized,
};
use super::projection_signers::container_signers;
pub use super::projection_verify_doc::verify_document_writer_projection;
use super::wire_types::MAX_CONTAINER_PATH_LENGTH;

/// Matches server `MAX_SAME_EPOCH_MANIFEST_HISTORY` (`1024`) plus maximum path
/// depth (`MAX_CONTAINER_PATH_LENGTH = 100`) so containers with >512 grants still verify.
pub(in crate::sync) const MAX_HISTORY_CHAIN_STEPS: usize = 1024 + MAX_CONTAINER_PATH_LENGTH;

/// Cryptographically verifies every manifest bundle and KEK-epoch binding in a
/// `ContainerWriterProjection` against `signer_public_keys` and `group_policies`
/// via `tearleads-core`, enforcing signer `admin`/`write` access, full state
/// derivation, and `containerKeks` identity + `parentContainerKeyEpochId` parity.
///
/// # Errors
/// Returns [`SyncError::Crypto`], [`SyncError::Keying`], or [`SyncError::Protocol`]
/// if any signature, signer access, transition, or KEK level binding fails.
pub(crate) fn verify_container_writer_projection(
    projection: &Value,
    extra_history: &[Value],
    signer_public_keys: &super::super::WriterKeyMap,
    group_policies: &tearleads_core::canonical::StringMap<GroupPrincipalPolicyRef>,
) -> Result<(), SyncError> {
    let mut memo = VerificationMemo::new();
    verify_container_writer_projection_with_memo(
        projection,
        extra_history,
        signer_public_keys,
        group_policies,
        &mut memo,
    )
}

/// Verifies `projection` as [`verify_container_writer_projection`] does. Returns the IDs of
/// the users whose signatures that took: the server can send changes that nothing refers to.
pub(in crate::sync) fn signers_of_container_projection(
    projection: &Value,
    signer_public_keys: &super::super::WriterKeyMap,
    group_policies: &tearleads_core::canonical::StringMap<GroupPrincipalPolicyRef>,
) -> Result<BTreeSet<String>, SyncError> {
    let mut memo = VerificationMemo::new();
    verify_container_writer_projection_with_memo(
        projection,
        &[],
        signer_public_keys,
        group_policies,
        &mut memo,
    )?;
    Ok(container_signers(&memo))
}

pub(super) fn verify_container_writer_projection_with_memo(
    projection: &Value,
    extra_history: &[Value],
    signer_public_keys: &super::super::WriterKeyMap,
    group_policies: &tearleads_core::canonical::StringMap<GroupPrincipalPolicyRef>,
    memo: &mut VerificationMemo,
) -> Result<(), SyncError> {
    let path = projection
        .get("path")
        .and_then(Value::as_array)
        .filter(|a| !a.is_empty() && a.len() <= MAX_CONTAINER_PATH_LENGTH)
        .ok_or_else(|| SyncError::protocol("projection missing valid path"))?;
    let keks = projection
        .get("containerKeks")
        .and_then(Value::as_array)
        .filter(|a| a.len() == path.len())
        .ok_or_else(|| SyncError::protocol("projection containerKeks length must match path"))?;
    let mut bundles_by_hash = collect_history_by_hash(extra_history);
    for b in path {
        if let Some(mh) = b.get("manifestHash").and_then(Value::as_str) {
            let _ = bundles_by_hash.insert(mh.to_owned(), b);
        }
    }
    for level in keks {
        if let Some(hist) = level
            .get("containerManifestHistory")
            .and_then(Value::as_array)
        {
            for b in hist {
                if let Some(mh) = b.get("manifestHash").and_then(Value::as_str) {
                    let _ = bundles_by_hash.insert(mh.to_owned(), b);
                }
            }
        }
    }
    let verified_path = verify_container_manifest_path(
        path,
        &bundles_by_hash,
        true,
        signer_public_keys,
        group_policies,
        memo,
    )?;
    for (verified, level) in verified_path.iter().zip(keks.iter()) {
        verify_kek_level_against_bundle(verified, level)?;
        verify_kek_level_parent_as_signed(verified, level, memo)?;
    }
    let leaf = verified_path
        .last()
        .ok_or_else(|| SyncError::protocol("empty verified container path"))?;
    if let Some(top_cid) = projection.get("containerId").and_then(Value::as_str)
        && top_cid != leaf.container_id
    {
        return Err(SyncError::crypto(
            "projection containerId disagrees with verified leaf state",
        ));
    }
    if let Some(top_org) = projection.get("organizationId").and_then(Value::as_str)
        && top_org != leaf.organization_id
    {
        return Err(SyncError::crypto(
            "projection organizationId disagrees with verified path",
        ));
    }
    Ok(())
}

/// Cryptographically verifies a standalone container manifest path array
/// (without `containerKeks`, e.g. `DocumentPurgeProof.authorizingContainerPath`).
pub(crate) fn verify_container_manifest_path_bundles(
    path: &[Value],
    signer_public_keys: &super::super::WriterKeyMap,
    group_policies: &tearleads_core::canonical::StringMap<GroupPrincipalPolicyRef>,
) -> Result<(), SyncError> {
    if path.is_empty() {
        return Err(SyncError::protocol(
            "authorizing container path must be non-empty",
        ));
    }
    let mut bundles_by_hash = tearleads_core::canonical::StringMap::new();
    for bundle in path {
        let mh = req_str(bundle, "manifestHash", "path bundle")?;
        let _ = bundles_by_hash.insert(mh.to_owned(), bundle);
    }
    let mut memo = VerificationMemo::default();
    let _ = verify_container_manifest_path(
        path,
        &bundles_by_hash,
        true,
        signer_public_keys,
        group_policies,
        &mut memo,
    )?;
    Ok(())
}

pub(super) fn verify_container_manifest_path(
    path: &[Value],
    bundles_by_hash: &tearleads_core::canonical::StringMap<&Value>,
    served_as_current: bool,
    signer_public_keys: &super::super::WriterKeyMap,
    group_policies: &tearleads_core::canonical::StringMap<GroupPrincipalPolicyRef>,
    memo: &mut VerificationMemo,
) -> Result<Vec<VerifiedContainerNode>, SyncError> {
    let mut verified_nodes = Vec::with_capacity(path.len());
    let mut org_id: Option<String> = None;
    let mut prev_cid: Option<String> = None;
    for (idx, bundle) in path.iter().enumerate() {
        let mh = req_str(bundle, "manifestHash", "path bundle")?;
        // Everything after this reads the copy on the path, so that one is verified.
        if bundles_by_hash
            .get(mh)
            .is_some_and(|other| *other != bundle)
        {
            return Err(SyncError::Crypto(format!(
                "conflicting container manifest bundle bytes for {mh}"
            )));
        }
        let verified = verify_container_bundle_memoized(
            mh,
            bundles_by_hash,
            signer_public_keys,
            group_policies,
            memo,
        )?;
        if let Some(expected_org) = org_id.as_deref() {
            if verified.organization_id != expected_org {
                return Err(SyncError::crypto(
                    "container path spans multiple organizations",
                ));
            }
        } else {
            org_id = Some(verified.organization_id.clone());
        }
        if idx == 0 {
            if verified.parent_id.is_some() {
                return Err(SyncError::crypto(
                    "container path root carries unexpected parentContainerId",
                ));
            }
        } else if verified.parent_id.as_deref() != prev_cid.as_deref() {
            return Err(SyncError::crypto(
                "container path parentContainerId linkage mismatch",
            ));
        }
        if served_as_current && !verified_nodes.is_empty() {
            assert_served_ancestors_descend_from_citations(&verified, &verified_nodes, memo)?;
        }
        prev_cid = Some(verified.container_id.clone());
        verified_nodes.push(verified);
    }
    Ok(verified_nodes)
}

/// Compares the parent key that `level` was made under with the signed one.
///
/// Nobody signs a key level, and whoever was removed above can wrap the old key
/// for the new parent key. The signed state pins the parent state that the key
/// was made under: only an event that makes a new key changes the pin.
fn verify_kek_level_parent_as_signed(
    verified: &VerifiedContainerNode,
    level: &Value,
    memo: &VerificationMemo,
) -> Result<(), SyncError> {
    let cid = verified.container_id.as_str();
    let signed = match verified.parent_manifest_hash.as_deref() {
        None => None,
        Some(pin) => {
            let parent = memo.get(pin).ok_or_else(|| {
                SyncError::Crypto(format!("missing pinned parent manifest for {cid}"))
            })?;
            let epoch_id = req_str(&parent.state, "containerKeyEpochId", "pinned parent state")?;
            Some(epoch_id)
        }
    };
    let served = level
        .get("parentContainerKeyEpochId")
        .and_then(Value::as_str);
    if served != signed {
        return Err(SyncError::Crypto(format!(
            "containerKek parentContainerKeyEpochId for {cid} disagrees with its signed parent"
        )));
    }
    Ok(())
}

fn verify_kek_level_against_bundle(
    verified: &VerifiedContainerNode,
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
        .ok_or_else(|| SyncError::protocol("containerKek missing keyEpoch"))?;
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
    verify_kek_level_wraps_and_targets(verified, level, cid, ep_id, ke_parent)?;
    Ok(())
}

fn verify_kek_level_wraps_and_targets(
    verified: &VerifiedContainerNode,
    level: &Value,
    cid: &str,
    ep_id: &str,
    ke_parent: Option<&str>,
) -> Result<(), SyncError> {
    let wraps = level
        .get("wraps")
        .and_then(Value::as_array)
        .ok_or_else(|| SyncError::Protocol(format!("containerKek for {cid} missing wraps")))?;
    let mut actual_recipients: BTreeSet<String> = BTreeSet::new();
    for wrap in wraps {
        if req_str(wrap, "containerKeyEpochId", "containerKek wrap")? != ep_id {
            return Err(SyncError::Crypto(format!(
                "containerKek wrap for {cid} cites wrong containerKeyEpochId"
            )));
        }
        let kind = req_str(wrap, "recipientKind", "containerKek wrap")?;
        let rid = req_str(wrap, "recipientId", "containerKek wrap")?;
        if kind == "container"
            && wrap.get("recipientKeyEpochId").and_then(Value::as_str) != ke_parent
        {
            return Err(SyncError::Crypto(format!(
                "containerKek parent wrap for {cid} disagrees with parentContainerKeyEpochId"
            )));
        }
        let _ = actual_recipients.insert(format!("{kind}\0{rid}"));
    }
    let targets = expected_targets_json(wraps)?;
    let computed_target_hash = compute_container_kek_recipient_target_hash(&Value::Array(targets))?;
    let claimed_target_hash = req_str(level, "keyTargetHash", "containerKek")?;
    if computed_target_hash != claimed_target_hash {
        return Err(SyncError::Keying(
            tearleads_core::keying::KeyingRefusal::verification(
                tearleads_core::keying::KeyingVerificationCode::InvalidShape,
                format!(
                    "Container KEK verification failed: keyTargetHash disagrees with wraps for {cid}"
                ),
            ),
        ));
    }
    if let Some(served_targets) = level.get("recipientTargets").filter(|v| !v.is_null())
        && compute_container_kek_recipient_target_hash(served_targets)? != claimed_target_hash
    {
        return Err(SyncError::Keying(
            tearleads_core::keying::KeyingRefusal::verification(
                tearleads_core::keying::KeyingVerificationCode::InvalidShape,
                format!(
                    "Container KEK verification failed: recipientTargets disagrees with keyTargetHash for {cid}"
                ),
            ),
        ));
    }
    let mut expected_recipients: BTreeSet<String> = BTreeSet::new();
    if let Some(grants) = verified.state.get("directGrants").and_then(Value::as_array) {
        for grant in grants {
            let st = req_str(grant, "subjectType", "verified directGrant")?;
            let sid = req_str(grant, "subjectId", "verified directGrant")?;
            let _ = expected_recipients.insert(format!("{st}\0{sid}"));
        }
    }
    if let Some(parent_id) = verified.parent_id.as_deref() {
        let _ = expected_recipients.insert(format!("container\0{parent_id}"));
    }
    if actual_recipients != expected_recipients {
        return Err(SyncError::Keying(
            tearleads_core::keying::KeyingRefusal::verification(
                tearleads_core::keying::KeyingVerificationCode::InvalidShape,
                format!(
                    "Container KEK verification failed: wraps recipient set disagrees with verified state for {cid}"
                ),
            ),
        ));
    }
    Ok(())
}

#[allow(clippy::type_complexity)]
pub(super) fn verify_signed_access_bundle_event<'a>(
    bundle: &'a Value,
    label: &str,
    signer_public_keys: &super::super::WriterKeyMap,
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
    let claimed_ev = ev_obj
        .get("eventHash")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| SyncError::Protocol(format!("{label} bundle event missing eventHash")))?;
    if claimed_ev != event_hash {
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

const MISSING_TRUSTED_SIGNER_PREFIX: &str = "missing trusted ML-DSA-87 public key for signer ";

/// Whether `err` indicates that a projection event signer's trusted public key is missing.
#[must_use]
pub fn is_missing_projection_signer(err: &SyncError) -> bool {
    matches!(err, SyncError::Crypto(msg) if msg.starts_with(MISSING_TRUSTED_SIGNER_PREFIX))
}

pub(super) fn resolve_signer_pk<'a>(
    signed_obj: &Value,
    signer_public_keys: &'a super::super::WriterKeyMap,
) -> Result<&'a [u8], SyncError> {
    let uid = req_str(signed_obj, "signerUserId", "signed object")?;
    let did = req_str(signed_obj, "signerDeviceId", "signed object")?;
    let fp = req_str(signed_obj, "signerKeyFingerprint", "signed object")?;
    let pk = signer_public_keys
        .get(&WriterKeyIdentity::new(uid, did, fp))
        .or_else(|| match parse_artifact_signer(did) {
            ArtifactSigner::Device { device_id, .. } => {
                signer_public_keys.get(&WriterKeyIdentity::new(uid, device_id, fp))
            }
            ArtifactSigner::Root => {
                signer_public_keys.get(&WriterKeyIdentity::new(uid, "root", fp))
            }
        })
        .ok_or_else(|| {
            SyncError::Crypto(format!("{MISSING_TRUSTED_SIGNER_PREFIX}{uid}/{did}/{fp}"))
        })?;
    if hex_lower(&sha256_bytes(pk)) != fp {
        return Err(SyncError::Crypto(format!(
            "trusted public key fingerprint mismatch for signer {uid}/{did}"
        )));
    }
    Ok(pk.as_slice())
}

pub(super) fn collect_history_by_hash(
    bundles: &[Value],
) -> tearleads_core::canonical::StringMap<&Value> {
    let mut map = tearleads_core::canonical::StringMap::new();
    for b in bundles {
        if let Some(mh) = b.get("manifestHash").and_then(Value::as_str) {
            let _ = map.insert(mh.to_owned(), b);
        }
    }
    map
}
