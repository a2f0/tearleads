//! Container `rekey` plan builder, shared rotation assembly helper, and
//! speculative post-rotation writer-projection synthesis.

use std::fmt;

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, RngPort};
use tearleads_core::keying::enums::ContainerAccessLevel;
use zeroize::Zeroizing;

use super::super::SyncError;
use super::super::crypto_kek_seal::ContainerKekKeyringEntryInput;
use super::super::document_write::random_uuid_v4;
use super::ack_verify::req_str;
use super::author::{
    AccessEventSignInput, ContainerMutationAuthor, GroupPrincipalPolicyRef, UserEncryptionTarget,
    build_container_key_epoch_json, derive_container_manifest_from_state, sign_access_event,
};
use super::plan_helpers::{
    ParentTarget, ProjectionLeaf, build_speculative_kek_level, collect_policy_refs_for_paths,
    manifest_ref_from_bundle, path_refs_from_bundles, read_projection_leaf, sort_grants_and_heads,
    unique_sorted_path_hashes,
};
use super::plan_kek_rotate::{
    RotatedKekArtifacts, build_rotation_wraps, mint_and_seal_rotated_kek, refresh_principal_heads,
    refresh_user_device_heads_for_input,
};
use super::wire_types::ContainerMutationPlanHead;
use super::wraps::{
    CallerUnwrapKeys, assert_author_access_on_projection, unwrap_container_kek_path_for_mutation,
};
use crate::sync::recipient_checkpoints::RecipientCheckpoints;

/// Authored container rotation plan (`rekey`, `revoke`, or `move`) carrying the
/// newly minted 32-byte KEK and speculative post-rotation projection.
pub struct ContainerRotationPlan {
    /// Plan head for ack correlation and atomic SQLite persistence.
    pub head: ContainerMutationPlanHead,
    /// Complete `ContainerMutationRequest` JSON (before any `containerRekeys` attach).
    pub request: Value,
    /// Freshly minted 32-byte container KEK (zeroized on drop).
    pub container_kek: Zeroizing<[u8; 32]>,
    /// Next positive KEK epoch number.
    pub container_key_epoch: u32,
    /// Committed v2 `containerKeyEpochId`.
    pub container_key_epoch_id: String,
    /// Speculative writer projection after this rotation commits.
    pub writer_projection: Value,
}

impl fmt::Debug for ContainerRotationPlan {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ContainerRotationPlan")
            .field("container_id", &self.head.container_id)
            .field("container_key_epoch", &self.container_key_epoch)
            .field("container_key_epoch_id", &self.container_key_epoch_id)
            .field("manifest_hash", &self.head.manifest_hash)
            .field("container_kek", &"[REDACTED]")
            .finish_non_exhaustive()
    }
}

/// Shared inputs for container rotation plan builders.
pub struct ContainerRotationPlanInput<'a> {
    /// Verified container writer projection to rotate.
    pub projection: &'a Value,
    /// Optional rebuilt predecessor keyring override (`rekey` only).
    pub keyring_entries_override: Option<&'a [ContainerKekKeyringEntryInput]>,
    /// Author identity and ML-DSA-87 signing keys.
    pub author: &'a ContainerMutationAuthor,
    /// Caller ML-KEM secret keys.
    pub caller_keys: &'a CallerUnwrapKeys,
    /// Current verified user encryption targets indexed by `userId`.
    pub user_targets: &'a tearleads_core::canonical::StringMap<UserEncryptionTarget>,
    /// Current verified group principal policy refs indexed by `principalId`.
    pub group_policies: &'a tearleads_core::canonical::StringMap<GroupPrincipalPolicyRef>,
    /// The newest states this device has verified. No key is wrapped for an older one.
    pub checkpoints: &'a RecipientCheckpoints,
    /// Pre-unwrapped container KEKs indexed by `containerKeyEpochId`.
    pub known_keks: &'a tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
    /// ISO-8601 UTC `signedAt` timestamp.
    pub signed_at: &'a str,
}

impl fmt::Debug for ContainerRotationPlanInput<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ContainerRotationPlanInput")
            .field("author", &self.author)
            .field("has_override", &self.keyring_entries_override.is_some())
            .field("known_keks_count", &self.known_keks.len())
            .finish_non_exhaustive()
    }
}

/// Synthesizes the speculative post-rotation `ContainerWriterProjection` for a
/// rotation plan (`containerWriterProjectionFromRotationPlan` in `rekeyProjection.ts`).
///
/// # Errors
/// Returns [`SyncError::Protocol`] if the predecessor projection disagrees with `head`.
pub fn speculative_projection_from_rotation_plan(
    previous_projection: &Value,
    head: &ContainerMutationPlanHead,
    next_key_epoch: u32,
    next_key_epoch_id: &str,
    ancestors_override: Option<&Value>,
) -> Result<Value, SyncError> {
    let prev_leaf = read_projection_leaf(previous_projection)?;
    let expected_prev_hash = head
        .state
        .get("previousManifestHash")
        .and_then(Value::as_str);
    if expected_prev_hash != Some(prev_leaf.manifest_hash)
        || prev_leaf.container_id != head.container_id
    {
        return Err(SyncError::protocol(
            "Container rotation projection predecessor mismatch",
        ));
    }
    let key_epoch = head
        .key_epoch
        .as_ref()
        .ok_or_else(|| SyncError::protocol("rotation plan missing keyEpoch"))?;
    let parent_ep_id = key_epoch
        .get("parentContainerKeyEpochId")
        .and_then(Value::as_str);

    let mut history = vec![prev_leaf.manifest_bundle.clone()];
    if let Some(prev_hist) = prev_leaf
        .kek
        .get("containerManifestHistory")
        .and_then(Value::as_array)
    {
        history.extend(prev_hist.iter().cloned());
    }
    if ancestors_override.is_some() {
        let prev_end = prev_leaf.path.len().saturating_sub(1);
        for anc_bundle in prev_leaf.path.iter().take(prev_end) {
            history.push(anc_bundle.clone());
        }
        for anc_kek in prev_leaf.container_keks.iter().take(prev_end) {
            if let Some(ah) = anc_kek
                .get("containerManifestHistory")
                .and_then(Value::as_array)
            {
                history.extend(ah.iter().cloned());
            }
        }
    }
    let next_manifest = crate::json_obj! {
        "event": crate::json_obj! { "body": &head.body, "event": &head.event, "eventHash": &head.event_hash },
        "manifest": &head.manifest,
        "manifestHash": &head.manifest_hash,
        "state": &head.state,
    };
    let next_kek = build_speculative_kek_level(
        &head.container_id,
        &head.manifest_hash,
        key_epoch,
        next_key_epoch,
        next_key_epoch_id,
        parent_ep_id,
        head.keyring.as_ref(),
        &head.wraps,
        &history,
    )?;

    let (mut next_path, mut next_keks) = if let Some(anc) = ancestors_override {
        let anc_path = anc
            .get("path")
            .and_then(Value::as_array)
            .cloned()
            .ok_or_else(|| SyncError::protocol("ancestor override missing path"))?;
        let anc_keks = anc
            .get("containerKeks")
            .and_then(Value::as_array)
            .cloned()
            .ok_or_else(|| SyncError::protocol("ancestor override missing containerKeks"))?;
        (anc_path, anc_keks)
    } else {
        let end = prev_leaf.path.len().saturating_sub(1);
        (
            prev_leaf.path.iter().take(end).cloned().collect(),
            prev_leaf.container_keks.iter().take(end).cloned().collect(),
        )
    };
    next_path.push(next_manifest);
    next_keks.push(next_kek);

    let mut out = previous_projection.clone();
    if let Some(obj) = out.as_object_mut() {
        obj.insert(
            "parentContainerId".to_owned(),
            head.parent_id
                .as_ref()
                .map_or(Value::Null, |id| Value::String(id.clone())),
        );
        obj.insert("path".to_owned(), Value::Array(next_path));
        obj.insert("containerKeks".to_owned(), Value::Array(next_keks));
    }
    Ok(out)
}

/// Builds a signed `container.rekey` plan, optionally validating and sealing a
/// rebuilt `keyring_entries_override` against the verified signed lineage.
///
/// # Errors
/// Returns [`SyncError`] on access refusal, unreachable KEK, stale/tampered
/// keyring override, or signing/wrapping failure.
pub fn build_container_rekey_plan<C: BulkCryptoPort + ?Sized, R: RngPort + ?Sized>(
    crypto: &C,
    rng: &mut R,
    input: &ContainerRotationPlanInput<'_>,
) -> Result<ContainerRotationPlan, SyncError> {
    let leaf = read_projection_leaf(input.projection)?;
    let all_policies: Vec<GroupPrincipalPolicyRef> =
        input.group_policies.values().cloned().collect();
    assert_author_access_on_projection(
        input.projection,
        &input.author.signer_user_id,
        &input.author.organization_id,
        ContainerAccessLevel::Write,
        &all_policies,
    )?;
    let unwrapped = unwrap_container_kek_path_for_mutation(
        crypto,
        input.projection,
        input.caller_keys,
        input.known_keks,
    )?;
    let pred_kek = unwrapped.get(leaf.key_epoch_id).ok_or_else(|| {
        SyncError::ContainerKekTargetUnreachable {
            container_id: leaf.container_id.to_owned(),
        }
    })?;
    let rotated = mint_and_seal_rotated_kek(
        crypto,
        rng,
        input.projection,
        &leaf,
        pred_kek,
        input.keyring_entries_override,
    )?;

    let grants_raw = leaf
        .state
        .get("directGrants")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let principal_heads = refresh_principal_heads(leaf.state, &grants_raw, input.group_policies);
    let user_heads = refresh_user_device_heads_for_input(leaf.state, &grants_raw, input)?;
    let (direct_grants, referenced_principal_heads, referenced_user_device_heads) =
        sort_grants_and_heads(grants_raw, principal_heads, user_heads);
    let parent_manifest_hash = leaf
        .parent_manifest_bundle
        .map(|b| req_str(b, "manifestHash", "parent bundle"))
        .transpose()?;
    let body = crate::json_obj! {
        "eventType": "container.rekey",
        "parentManifestHash": parent_manifest_hash,
        "containerKeyEpochId": &rotated.next_epoch_id,
        "containerKeyPublicKey": &rotated.next_public_key_b64,
        "keyringHash": &rotated.keyring_hash,
        "predecessorBridgeHash": &rotated.bridge_hash,
        "referencedPrincipalHeads": &referenced_principal_heads,
        "referencedUserDeviceHeads": &referenced_user_device_heads,
    };
    finalize_rotation_plan(
        rng,
        &RotationFinalizeInput {
            input,
            leaf: &leaf,
            event_type: "container.rekey",
            body,
            rotated,
            new_parent_id: leaf.parent_id,
            new_parent_manifest_hash: parent_manifest_hash,
            parent_target: leaf.parent_target()?,
            unwrapped_keks: &unwrapped,
            dest_projection: None,
            direct_grants,
            referenced_principal_heads,
            referenced_user_device_heads,
            effective_access_level: "write",
        },
    )
}

pub(super) struct RotationFinalizeInput<'a> {
    pub(super) input: &'a ContainerRotationPlanInput<'a>,
    pub(super) leaf: &'a ProjectionLeaf<'a>,
    pub(super) event_type: &'a str,
    pub(super) body: Value,
    pub(super) rotated: RotatedKekArtifacts,
    pub(super) new_parent_id: Option<&'a str>,
    pub(super) new_parent_manifest_hash: Option<&'a str>,
    pub(super) parent_target: Option<ParentTarget<'a>>,
    pub(super) unwrapped_keks: &'a tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
    pub(super) dest_projection: Option<&'a Value>,
    pub(super) direct_grants: Vec<Value>,
    pub(super) referenced_principal_heads: Vec<Value>,
    pub(super) referenced_user_device_heads: Vec<Value>,
    pub(super) effective_access_level: &'a str,
}

pub(super) fn finalize_rotation_plan<R: RngPort + ?Sized>(
    rng: &mut R,
    spec: &RotationFinalizeInput<'_>,
) -> Result<ContainerRotationPlan, SyncError> {
    let dest_path = spec
        .dest_projection
        .and_then(|d| d.get("path"))
        .and_then(Value::as_array)
        .map(Vec::as_slice);
    let paths: Vec<&[Value]> = match dest_path {
        Some(dp) => vec![spec.leaf.path, dp],
        None => vec![spec.leaf.path],
    };
    let dep_hashes = unique_sorted_path_hashes(&paths)?;
    let event_id = random_uuid_v4(rng)?;
    let signed = sign_access_event(
        rng,
        &AccessEventSignInput {
            object_kind: "container",
            object_id: spec.leaf.container_id,
            organization_id: spec.leaf.organization_id,
            event_type: spec.event_type,
            previous_manifest_hash: Some(spec.leaf.manifest_hash),
            dependency_manifest_hashes: &dep_hashes,
            body: &spec.body,
            event_id: &event_id,
            signed_at: spec.input.signed_at,
        },
        spec.input.author,
    )?;
    let next_epoch = spec
        .leaf
        .epoch
        .checked_add(1)
        .ok_or_else(|| SyncError::protocol("manifest epoch overflow"))?;
    let derived = derive_container_manifest_from_state(&crate::json_obj! {
        "version": 1,
        "containerId": spec.leaf.container_id,
        "organizationId": spec.leaf.organization_id,
        "epoch": next_epoch,
        "previousManifestHash": spec.leaf.manifest_hash,
        "eventHash": &signed.event_hash,
        "parentContainerId": spec.new_parent_id,
        "parentManifestHash": spec.new_parent_manifest_hash,
        "metadataDocumentId": spec.leaf.metadata_document_id,
        "systemSlot": spec.leaf.system_slot,
        "containerKeyEpochId": &spec.rotated.next_epoch_id,
        "containerKeyPublicKey": &spec.rotated.next_public_key_b64,
        "directGrants": &spec.direct_grants,
        "referencedPrincipalHeads": &spec.referenced_principal_heads,
        "referencedUserDeviceHeads": &spec.referenced_user_device_heads,
    })?;
    let parent_ep_id = spec
        .parent_target
        .as_ref()
        .map(|target| req_str(target.kek, "containerKeyEpochId", "parent KEK"))
        .transpose()?;
    let key_epoch = build_container_key_epoch_json(
        spec.leaf.container_id,
        &spec.rotated.next_epoch_id,
        spec.rotated.next_key_epoch,
        &derived.manifest_hash,
        &signed.event_hash,
        parent_ep_id,
    );
    let wraps_out = build_rotation_wraps(
        rng,
        &spec.rotated.next_epoch_id,
        &derived.manifest_hash,
        &spec.rotated.next_kek,
        spec.parent_target.as_ref(),
        spec.unwrapped_keks,
        &spec.direct_grants,
        spec.input.user_targets,
        spec.input.group_policies,
        spec.input.checkpoints,
    )?;
    build_rotation_plan_output(
        spec, &paths, dest_path, next_epoch, signed, derived, key_epoch, wraps_out,
    )
}

#[allow(clippy::too_many_arguments)]
fn build_rotation_plan_output(
    spec: &RotationFinalizeInput<'_>,
    paths: &[&[Value]],
    dest_path: Option<&[Value]>,
    next_epoch: u64,
    signed: super::author::SignedAccessEventResult,
    derived: super::author::DerivedAccessManifestResult,
    key_epoch: Value,
    wraps_out: super::plan_kek_rotate::RotationRecipientWraps,
) -> Result<ContainerRotationPlan, SyncError> {
    let mut request = crate::json_obj! {
        "body": &spec.body,
        "event": &signed.event,
        "expectedManifestHash": &derived.manifest_hash,
        "keyEpoch": &key_epoch,
        "keyring": &spec.rotated.keyring_json,
        "parentKekRef": wraps_out.parent_kek_ref,
        "predecessorBridge": &spec.rotated.bridge_json,
        "previousContainerPathRefs": path_refs_from_bundles(spec.leaf.path)?,
        "previousManifestRef": manifest_ref_from_bundle(spec.leaf.manifest_bundle)?,
        "principalPolicyRefs": collect_policy_refs_for_paths(paths, spec.input.group_policies, &[]),
        "userRecipientKeys": wraps_out.user_recipient_keys,
        "wraps": &wraps_out.wraps,
    };
    if let (Some(dp), Some(obj)) = (dest_path, request.as_object_mut()) {
        obj.insert(
            "destinationParentContainerPathRefs".to_owned(),
            Value::Array(path_refs_from_bundles(dp)?),
        );
    }
    let head = ContainerMutationPlanHead {
        container_id: spec.leaf.container_id.to_owned(),
        organization_id: spec.leaf.organization_id.to_owned(),
        parent_id: spec.new_parent_id.map(str::to_owned),
        metadata_document_id: spec.leaf.metadata_document_id.to_owned(),
        system_slot: spec.leaf.system_slot.map(str::to_owned),
        epoch: next_epoch,
        event_hash: signed.event_hash,
        manifest_hash: derived.manifest_hash,
        body: spec.body.clone(),
        event: signed.event,
        manifest: derived.manifest,
        state: derived.state,
        key_epoch: Some(key_epoch),
        keyring: Some(spec.rotated.keyring_json.clone()),
        previous_keyring: None,
        wraps: wraps_out.wraps,
        effective_access_level: spec.effective_access_level.to_owned(),
    };
    let writer_projection = speculative_projection_from_rotation_plan(
        spec.input.projection,
        &head,
        spec.rotated.next_key_epoch,
        &spec.rotated.next_epoch_id,
        spec.dest_projection,
    )?;
    Ok(ContainerRotationPlan {
        head,
        request,
        container_kek: spec.rotated.next_kek.clone(),
        container_key_epoch: spec.rotated.next_key_epoch,
        container_key_epoch_id: spec.rotated.next_epoch_id.clone(),
        writer_projection,
    })
}
