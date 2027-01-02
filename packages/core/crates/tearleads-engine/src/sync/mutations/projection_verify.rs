//! Cryptographic verification of container writer projections (`path` and
//! `containerKeks`) delegating full transition and authorization checks to
//! `tearleads-core`'s [`verify_container_access_manifest`] with iterative
//! memoization by `manifestHash`.

use serde_json::Value;
use tearleads_core::canonical::{ArtifactSigner, StringMap, StringSet, parse_artifact_signer};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::container::access::{AccessEventBody, verify_signed_access_event};
use tearleads_core::keying::{Obligations, read_artifacts};

#[path = "verify/projection_verify_parse.rs"]
pub(in crate::sync) mod parse;

use self::parse::{
    AccessEventBodyWire, BundleMapWire, KekLevelWire, KekWrapWire, ManifestBundleSliceWire,
    ManifestBundleWire, ManifestStateWire, RawManifestWire, SignedArtifactWire,
};
pub use self::parse::{ContainerProjectionWire, DocumentProjectionWire};
use super::super::{SyncError, WriterKeyMap, artifact_from_json, hex_lower, verify_obligations};
use super::author::GroupPrincipalPolicyRef;
use super::projection_citations::assert_served_ancestors_descend_from_citations;
use super::projection_replay::{
    VerificationMemo, VerifiedContainerNode, verify_container_bundle_memoized,
};
pub use super::projection_verify_doc::verify_document_writer_projection;
use super::wire_types::MAX_CONTAINER_PATH_LENGTH;
use crate::sync::documents::document_sync_types::WriterKeyIdentity;
use crate::sync::transport::fields_parse::req_str;

/// Shared cryptographic trust context for container and document projection verification.
#[derive(Clone, Copy)]
pub(super) struct ProjectionVerifyTrust<'a> {
    pub(super) signer_public_keys: &'a WriterKeyMap,
    pub(super) group_policies: &'a StringMap<GroupPrincipalPolicyRef>,
}

impl<'a> ProjectionVerifyTrust<'a> {
    #[must_use]
    pub(super) const fn new(
        signer_public_keys: &'a WriterKeyMap,
        group_policies: &'a StringMap<GroupPrincipalPolicyRef>,
    ) -> Self {
        Self {
            signer_public_keys,
            group_policies,
        }
    }
}

/// Matches server `MAX_SAME_EPOCH_MANIFEST_HISTORY` (`1024`) plus maximum path
/// depth (`MAX_CONTAINER_PATH_LENGTH = 100`) so containers with >512 grants still verify.
pub(in crate::sync) const MAX_HISTORY_CHAIN_STEPS: usize = 1024 + MAX_CONTAINER_PATH_LENGTH;

/// Cryptographically verified signed access event parts from one manifest bundle.
pub(super) struct VerifiedSignedAccessBundle<'a> {
    pub(super) raw_event: SignedArtifactWire<'a>,
    pub(super) raw_body: AccessEventBodyWire<'a>,
    pub(super) raw_manifest: RawManifestWire<'a>,
    pub(super) claimed_hash: &'a str,
    pub(super) claimed_state: ManifestStateWire<'a>,
    pub(super) event_hash: String,
}

/// [`verify_container_writer_projection_with_memo`] with nothing verified before.
#[cfg(test)]
pub(crate) fn verify_container_writer_projection(
    projection: ContainerProjectionWire<'_>,
    extra_history: ManifestBundleSliceWire<'_>,
    signer_public_keys: &super::super::WriterKeyMap,
    group_policies: &StringMap<GroupPrincipalPolicyRef>,
) -> Result<(), SyncError> {
    let mut memo = VerificationMemo::new();
    let trust = ProjectionVerifyTrust::new(signer_public_keys, group_policies);
    verify_container_writer_projection_with_memo(projection, extra_history, trust, &mut memo)
}

/// Cryptographically verifies every manifest bundle and KEK-epoch binding in a
/// `ContainerWriterProjection` against the signer keys and group policies of `trust`
/// via `tearleads-core`, enforcing signer `admin`/`write` access, full state
/// derivation, and `containerKeks` identity + `parentContainerKeyEpochId` parity.
///
/// # Errors
/// Returns [`SyncError::Crypto`], [`SyncError::Keying`], or [`SyncError::Protocol`]
/// if any signature, signer access, transition, or KEK level binding fails.
pub(super) fn verify_container_writer_projection_with_memo(
    projection: ContainerProjectionWire<'_>,
    extra_history: ManifestBundleSliceWire<'_>,
    trust: ProjectionVerifyTrust<'_>,
    memo: &mut VerificationMemo,
) -> Result<(), SyncError> {
    if !projection.keks_match_path_len() {
        return Err(SyncError::protocol(
            "projection containerKeks length must match path",
        ));
    }
    let verified_path = verify_served_path(projection, extra_history, trust, memo)?;
    let keks = projection.container_keks();
    for (verified, level) in verified_path
        .iter()
        .zip(keks.map_or(&[][..], |k| k.as_slice()))
    {
        let level_wire = KekLevelWire::from_wire(level);
        verify_kek_level_against_bundle(verified, level_wire)?;
        verify_kek_level_parent_as_signed(verified, level_wire, memo)?;
    }
    Ok(())
}

/// Verifies the states on the path of `projection`, root first, with the history in its
/// `containerKeks`, and that the last one is of the folder that `projection` names.
///
/// # Errors
/// Returns [`SyncError`] if a state or a signature is not valid, or if they are not in
/// order.
pub(super) fn verify_served_path(
    projection: ContainerProjectionWire<'_>,
    extra_history: ManifestBundleSliceWire<'_>,
    trust: ProjectionVerifyTrust<'_>,
    memo: &mut VerificationMemo,
) -> Result<Vec<VerifiedContainerNode>, SyncError> {
    let path = projection.require_valid_path()?;
    let mut bundles_by_hash = extra_history.collect_by_hash();
    projection.index_bundles_into(&mut bundles_by_hash);
    let verified_path = verify_container_manifest_path(path, &bundles_by_hash, true, trust, memo)?;
    let leaf = verified_path
        .last()
        .ok_or_else(|| SyncError::protocol("empty verified container path"))?;
    if let Some(top_cid) = projection.container_id()
        && top_cid != leaf.container_id
    {
        return Err(SyncError::crypto(
            "projection containerId disagrees with verified leaf state",
        ));
    }
    if let Some(top_org) = projection.organization_id()
        && top_org != leaf.organization_id
    {
        return Err(SyncError::crypto(
            "projection organizationId disagrees with verified path",
        ));
    }
    Ok(verified_path)
}

pub(super) fn verify_container_manifest_path(
    path: ManifestBundleSliceWire<'_>,
    bundles_by_hash: &BundleMapWire<'_>,
    served_as_current: bool,
    trust: ProjectionVerifyTrust<'_>,
    memo: &mut VerificationMemo,
) -> Result<Vec<VerifiedContainerNode>, SyncError> {
    let mut verified_nodes = Vec::with_capacity(path.len());
    let mut org_id: Option<String> = None;
    let mut prev_cid: Option<String> = None;
    for (idx, raw_bundle) in path.as_slice().iter().enumerate() {
        let bundle = ManifestBundleWire::from_wire(raw_bundle);
        let mh = bundle.req_manifest_hash("path bundle")?;
        // Everything after this reads the copy on the path, so that one is verified.
        if bundles_by_hash
            .get(mh)
            .is_some_and(|other| !other.json_eq(bundle))
        {
            return Err(SyncError::Crypto(format!(
                "conflicting container manifest bundle bytes for {mh}"
            )));
        }
        let verified = verify_container_bundle_memoized(mh, bundles_by_hash, trust, memo)?;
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
    level: KekLevelWire<'_>,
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
    if level.parent_key_epoch_id() != signed {
        return Err(SyncError::Crypto(format!(
            "containerKek parentContainerKeyEpochId for {cid} disagrees with its signed parent"
        )));
    }
    Ok(())
}

pub(super) fn verify_kek_level_against_bundle(
    verified: &VerifiedContainerNode,
    level: KekLevelWire<'_>,
) -> Result<(), SyncError> {
    let cid = verified.container_id.as_str();
    let ep_id = req_str(&verified.state, "containerKeyEpochId", "container state")?;
    let expected_ep = u64::from(verified.key_epoch);
    let parsed = level.parse_identity()?;
    if parsed.container_id != cid
        || parsed.key_epoch_id != ep_id
        || parsed.key_epoch_num != Some(expected_ep)
    {
        return Err(SyncError::Crypto(format!(
            "containerKek level for {cid} disagrees with verified manifest state"
        )));
    }
    if level.compute_key_epoch_hash()? != parsed.claimed_key_epoch_hash {
        return Err(SyncError::Crypto(format!(
            "containerKek keyEpochHash mismatch for {cid}"
        )));
    }
    if parsed.ke_container_id != cid
        || parsed.ke_id != ep_id
        || parsed.ke_epoch_num != Some(expected_ep)
        || parsed.level_parent != parsed.ke_parent
    {
        return Err(SyncError::Crypto(format!(
            "containerKek keyEpoch identity or parentContainerKeyEpochId mismatch for {cid}"
        )));
    }
    verify_kek_level_wraps_and_targets(verified, level, cid, ep_id, parsed.ke_parent)
}

fn verify_kek_level_wraps_and_targets(
    verified: &VerifiedContainerNode,
    level: KekLevelWire<'_>,
    cid: &str,
    ep_id: &str,
    ke_parent: Option<&str>,
) -> Result<(), SyncError> {
    let mut actual_recipients: StringSet = StringSet::new();
    for raw_wrap in level.wraps(cid)?.as_slice() {
        let wrap = KekWrapWire::from_wire(raw_wrap).parse_entry()?;
        if wrap.container_key_epoch_id != ep_id {
            return Err(SyncError::Crypto(format!(
                "containerKek wrap for {cid} cites wrong containerKeyEpochId"
            )));
        }
        if wrap.recipient_kind == "container" && wrap.recipient_key_epoch_id != ke_parent {
            return Err(SyncError::Crypto(format!(
                "containerKek parent wrap for {cid} disagrees with parentContainerKeyEpochId"
            )));
        }
        let _ = actual_recipients.insert(format!("{}\0{}", wrap.recipient_kind, wrap.recipient_id));
    }
    let claimed_target_hash = level.require_target_hash()?;
    if level.compute_wraps_target_hash(cid)? != claimed_target_hash {
        return Err(SyncError::Keying(
            tearleads_core::keying::KeyingRefusal::verification(
                tearleads_core::keying::KeyingVerificationCode::InvalidShape,
                format!(
                    "Container KEK verification failed: keyTargetHash disagrees with wraps for {cid}"
                ),
            ),
        ));
    }
    if let Some(served_hash) = level.compute_served_targets_hash()?
        && served_hash != claimed_target_hash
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
    let mut expected_recipients: StringSet = StringSet::new();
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

pub(super) fn verify_signed_access_bundle_event<'a>(
    bundle: ManifestBundleWire<'a>,
    label: &str,
    signer_public_keys: &super::super::WriterKeyMap,
) -> Result<VerifiedSignedAccessBundle<'a>, SyncError> {
    let parts = bundle.parse_signed_access_parts(label)?;
    let signer_pk = resolve_signer_pk(parts.raw_event, signer_public_keys)?;
    let ev_art = artifact_from_json(parts.raw_event.as_raw())?;
    let body_art = artifact_from_json(parts.raw_body.as_raw())?;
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
    let claimed_event_hash = parts
        .claimed_event_hash
        .ok_or_else(|| SyncError::Protocol(format!("{label} bundle event missing eventHash")))?;
    if claimed_event_hash != event_hash {
        return Err(SyncError::Crypto(format!(
            "{label} bundle eventHash mismatch"
        )));
    }
    if !parts.org_and_prev_match_event {
        return Err(SyncError::Crypto(format!(
            "{label} state organizationId/previousManifestHash disagrees with signed event"
        )));
    }
    Ok(VerifiedSignedAccessBundle {
        raw_event: parts.raw_event,
        raw_body: parts.raw_body,
        raw_manifest: parts.raw_manifest,
        claimed_hash: parts.claimed_hash,
        claimed_state: parts.claimed_state,
        event_hash,
    })
}

const MISSING_TRUSTED_SIGNER_PREFIX: &str = "missing trusted ML-DSA-87 public key for signer ";

/// Whether `err` indicates that a projection event signer's trusted public key is missing.
#[must_use]
pub fn is_missing_projection_signer(err: &SyncError) -> bool {
    missing_projection_signer(err).is_some()
}

/// The user whose key [`is_missing_projection_signer`] misses.
#[must_use]
pub fn missing_projection_signer(err: &SyncError) -> Option<&str> {
    let SyncError::Crypto(message) = err else {
        return None;
    };
    let signer = message.strip_prefix(MISSING_TRUSTED_SIGNER_PREFIX)?;
    signer.split('/').next().filter(|s| !s.is_empty())
}

pub(in crate::sync) fn resolve_signer_pk<'a>(
    signed_obj: SignedArtifactWire<'_>,
    signer_public_keys: &'a super::super::WriterKeyMap,
) -> Result<&'a [u8], SyncError> {
    let (uid, did, fp) = signed_obj.signer_identity()?;
    let pk = signer_public_keys
        .get(&WriterKeyIdentity::new(uid, did, fp))
        .or_else(|| match parse_artifact_signer(did) {
            ArtifactSigner::Device { .. } => None,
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
