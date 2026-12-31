//! Container share (`container.grant`) plan builder (`sharePlanCore.ts` parity).

use std::collections::BTreeMap;

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, RngPort};
use tearleads_core::canonical::{StringSet, compare_canonical_strings};
use tearleads_core::keying::enums::ContainerAccessLevel;
use zeroize::Zeroizing;

use super::super::SyncError;
use super::super::crypto_kek_wrap::derive_user_recipient_key_epoch_id;
use super::super::document_write::random_uuid_v4;
use super::ack_verify::req_str;
use super::ancestor_repair::carries_direct_grant;
use super::author::{
    AccessEventSignInput, ContainerDirectGrantInput, ContainerMutationAuthor,
    DerivedAccessManifestResult, GroupPrincipalPolicyRef, SignedAccessEventResult,
    UserEncryptionTarget, derive_container_manifest_from_state, sign_access_event,
};
use super::plan_helpers::{
    ProjectionLeaf, collect_policy_refs_for_paths, manifest_ref_from_bundle,
    parent_kek_ref_from_level, path_refs_from_bundles, read_projection_leaf, sort_grants_and_heads,
    unique_sorted_path_hashes,
};
use super::stale_levels::StaleLevels;
use super::wire_types::ContainerMutationPlanHead;
use super::wraps::{
    CallerUnwrapKeys, add_recipient_wrap, assert_author_access_on_projection,
    build_container_group_wrap, build_container_user_wrap, unwrap_container_kek_path_for_mutation,
};
use crate::sync::recipient_checkpoints::RecipientCheckpoints;
use crate::sync::trust::parse::trust_projection_parse::FolderStateRef;
use crate::sync::trust::people_with_newer_keys::check_named_key;

/// Recipient for a `container.grant` (`share_container`) mutation.
#[derive(Debug, Clone)]
pub enum ContainerShareRecipient<'a> {
    /// Share directly with a user at `access_level`.
    User {
        /// Verified target user ML-KEM encryption key and device-chain head.
        target: &'a UserEncryptionTarget,
        /// `"read"`, `"write"`, or `"admin"`.
        access_level: &'a str,
    },
    /// Share with a managed group principal at `access_level`.
    Group {
        /// Verified current group principal policy head.
        policy: &'a GroupPrincipalPolicyRef,
        /// `"read"`, `"write"`, or `"admin"`.
        access_level: &'a str,
    },
}

/// Authored container share plan ready for `POST /containers/{id}/share`.
#[derive(Debug, Clone)]
pub struct ContainerSharePlan {
    /// Plan head for ack correlation and atomic SQLite persistence.
    pub head: ContainerMutationPlanHead,
    /// Complete `ContainerMutationRequest` JSON.
    pub request: Value,
}

/// Builds a signed `container.grant` (`share_container`) plan keeping the
/// container's current KEK epoch and adding/updating a user or group recipient wrap.
///
/// # Errors
/// Returns [`SyncError::ContainerAuthorAccess`] if author lacks `Admin`,
/// [`SyncError::ContainerKekTargetUnreachable`] if target KEK cannot be unwrapped,
/// [`SyncError::Protocol`] if a container on the path lacks the newer key of a group,
/// [`SyncError::ContainerKekRepairRequired`] if this one lacks a newer key of the user,
/// or [`SyncError`] on signing/wrapping failure.
#[allow(clippy::too_many_arguments)]
pub fn build_container_share_plan<C: BulkCryptoPort + ?Sized, R: RngPort + ?Sized>(
    crypto: &C,
    rng: &mut R,
    projection: &Value,
    recipient: &ContainerShareRecipient<'_>,
    author: &ContainerMutationAuthor,
    caller_keys: &CallerUnwrapKeys,
    group_policies: &tearleads_core::canonical::StringMap<GroupPrincipalPolicyRef>,
    checkpoints: &RecipientCheckpoints,
    known_keks: &tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
    signed_at: &str,
) -> Result<ContainerSharePlan, SyncError> {
    let leaf = read_projection_leaf(projection)?;
    let all_policies: Vec<GroupPrincipalPolicyRef> = group_policies.values().cloned().collect();
    assert_author_access_on_projection(
        projection,
        &author.signer_user_id,
        &author.organization_id,
        ContainerAccessLevel::Admin,
        &all_policies,
    )?;
    let stale = StaleLevels::compared_with(projection, group_policies)?;
    if !stale.newer_group_keys.is_empty() {
        return Err(SyncError::Protocol(format!(
            "container {} or one above it needs a new key before it can be shared",
            leaf.container_id
        )));
    }
    if let ContainerShareRecipient::User {
        target,
        access_level,
    } = recipient
    {
        check_named_key(FolderStateRef::from_state(leaf.state), target, access_level)?;
    }
    let unwrapped =
        unwrap_container_kek_path_for_mutation(crypto, projection, caller_keys, known_keks)?;
    let target_kek = unwrapped.get(leaf.key_epoch_id).ok_or_else(|| {
        SyncError::ContainerKekTargetUnreachable {
            container_id: leaf.container_id.to_owned(),
        }
    })?;
    // Whoever gets the first grant here could never rekey a folder above. Later
    // grants find the path current, as no rotation may leave it outdated.
    if !carries_direct_grant(projection) {
        let _ = leaf.as_parent()?.public_key.for_wrapping()?;
    }

    let spec = ShareRecipientSpec::from_recipient(recipient);
    let (body, signed, next_epoch, derived) =
        sign_and_derive_share(rng, &leaf, &spec, author, signed_at)?;
    let (new_wrap, new_user_recipient_key) = match recipient {
        ContainerShareRecipient::User { target, .. } => {
            checkpoints.check_target(target)?;
            let (wrap, urk, _) = build_container_user_wrap(
                rng,
                leaf.key_epoch_id,
                &derived.manifest_hash,
                target,
                target_kek,
            )?;
            (wrap, Some(urk))
        }
        ContainerShareRecipient::Group { policy, .. } => {
            checkpoints.check_group(policy)?;
            let (wrap, _) = build_container_group_wrap(
                rng,
                leaf.key_epoch_id,
                &derived.manifest_hash,
                policy,
                target_kek,
            )?;
            (wrap, None)
        }
    };
    assemble_share_plan(
        &leaf,
        &spec,
        group_policies,
        next_epoch,
        body,
        signed,
        derived,
        new_wrap,
        new_user_recipient_key.as_ref(),
    )
}

struct ShareRecipientSpec<'a> {
    subject_type: &'a str,
    subject_id: &'a str,
    grant_json: Value,
    ref_principal_head: Value,
    ref_user_head: Value,
    extra_policy: Option<&'a GroupPrincipalPolicyRef>,
}

impl<'a> ShareRecipientSpec<'a> {
    fn from_recipient(recipient: &ContainerShareRecipient<'a>) -> Self {
        let (
            subject_type,
            subject_id,
            access_level,
            ref_principal_head,
            ref_user_head,
            extra_policy,
        ) = match recipient {
            ContainerShareRecipient::User {
                target,
                access_level,
            } => (
                "user",
                target.user_id.as_str(),
                *access_level,
                Value::Null,
                target.referenced_user_device_head_json(),
                None,
            ),
            ContainerShareRecipient::Group {
                policy,
                access_level,
            } => (
                "group",
                policy.principal_id.as_str(),
                *access_level,
                policy.referenced_principal_head_json(),
                Value::Null,
                Some(*policy),
            ),
        };
        let grant_json = ContainerDirectGrantInput {
            subject_type: subject_type.to_owned(),
            subject_id: subject_id.to_owned(),
            access_level: access_level.to_owned(),
        }
        .to_json();
        Self {
            subject_type,
            subject_id,
            grant_json,
            ref_principal_head,
            ref_user_head,
            extra_policy,
        }
    }
}

fn sign_and_derive_share<R: RngPort + ?Sized>(
    rng: &mut R,
    leaf: &ProjectionLeaf<'_>,
    spec: &ShareRecipientSpec<'_>,
    author: &ContainerMutationAuthor,
    signed_at: &str,
) -> Result<
    (
        Value,
        SignedAccessEventResult,
        u64,
        DerivedAccessManifestResult,
    ),
    SyncError,
> {
    let body = crate::json_obj! {
        "eventType": "container.grant",
        "containerKeyEpochId": leaf.key_epoch_id,
        "containerKeyPublicKey": leaf.key_public_key,
        "grant": &spec.grant_json,
        "referencedPrincipalHead": &spec.ref_principal_head,
        "referencedUserDeviceHead": &spec.ref_user_head,
    };
    let dep_hashes = unique_sorted_path_hashes(&[leaf.path])?;
    let event_id = random_uuid_v4(rng)?;
    let signed = sign_access_event(
        rng,
        &AccessEventSignInput {
            object_kind: "container",
            object_id: leaf.container_id,
            organization_id: leaf.organization_id,
            event_type: "container.grant",
            previous_manifest_hash: Some(leaf.manifest_hash),
            dependency_manifest_hashes: &dep_hashes,
            body: &body,
            event_id: &event_id,
            signed_at,
        },
        author,
    )?;

    let mut next_grants: Vec<Value> = leaf
        .state
        .get("directGrants")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter(|g| {
            !(g.get("subjectType").and_then(Value::as_str) == Some(spec.subject_type)
                && g.get("subjectId").and_then(Value::as_str) == Some(spec.subject_id))
        })
        .collect();
    next_grants.push(spec.grant_json.clone());

    let mut principal_heads: Vec<Value> = leaf
        .state
        .get("referencedPrincipalHeads")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if !spec.ref_principal_head.is_null() {
        principal_heads.retain(|h| {
            !(h.get("principalType").and_then(Value::as_str) == Some("group")
                && h.get("principalId").and_then(Value::as_str) == Some(spec.subject_id))
        });
        principal_heads.push(spec.ref_principal_head.clone());
    }

    let mut user_heads: Vec<Value> = leaf
        .state
        .get("referencedUserDeviceHeads")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if !spec.ref_user_head.is_null() {
        user_heads.retain(|h| h.get("userId").and_then(Value::as_str) != Some(spec.subject_id));
        user_heads.push(spec.ref_user_head.clone());
    }
    let (direct_grants, referenced_principal_heads, referenced_user_device_heads) =
        sort_grants_and_heads(next_grants, principal_heads, user_heads);

    let next_epoch = leaf
        .epoch
        .checked_add(1)
        .ok_or_else(|| SyncError::protocol("manifest epoch overflow"))?;
    let derived = derive_container_manifest_from_state(&crate::json_obj! {
        "version": 1,
        "containerId": leaf.container_id,
        "organizationId": leaf.organization_id,
        "epoch": next_epoch,
        "previousManifestHash": leaf.manifest_hash,
        "eventHash": &signed.event_hash,
        "parentContainerId": leaf.parent_id,
        "parentManifestHash": leaf.state.get("parentManifestHash").cloned().unwrap_or(Value::Null),
        "metadataDocumentId": leaf.metadata_document_id,
        "systemSlot": leaf.system_slot,
        "containerKeyEpochId": leaf.key_epoch_id,
        "containerKeyPublicKey": leaf.key_public_key,
        "directGrants": direct_grants,
        "referencedPrincipalHeads": referenced_principal_heads,
        "referencedUserDeviceHeads": referenced_user_device_heads,
    })?;
    Ok((body, signed, next_epoch, derived))
}

#[allow(clippy::too_many_arguments)]
fn assemble_share_plan(
    leaf: &ProjectionLeaf<'_>,
    spec: &ShareRecipientSpec<'_>,
    group_policies: &tearleads_core::canonical::StringMap<GroupPrincipalPolicyRef>,
    next_epoch: u64,
    body: Value,
    signed: SignedAccessEventResult,
    derived: DerivedAccessManifestResult,
    new_wrap: Value,
    new_user_recipient_key: Option<&Value>,
) -> Result<ContainerSharePlan, SyncError> {
    let user_recipient_keys =
        collect_share_user_recipient_keys(&derived.state, new_user_recipient_key)?;
    let mut wraps: Vec<Value> = leaf
        .kek
        .get("wraps")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    add_recipient_wrap(&mut wraps, new_wrap);

    let key_epoch = leaf
        .kek
        .get("keyEpoch")
        .cloned()
        .ok_or_else(|| SyncError::protocol("leaf KEK missing keyEpoch"))?;
    let previous_keyring = leaf.kek.get("keyring").filter(|v| !v.is_null()).cloned();
    let parent_kek_ref = leaf.parent_kek.map(parent_kek_ref_from_level).transpose()?;
    let history_refs =
        collect_same_epoch_history_refs(leaf.manifest_bundle, leaf.kek, leaf.key_epoch_id)?;
    let extra_pol_slice: Vec<&GroupPrincipalPolicyRef> = spec.extra_policy.into_iter().collect();
    let policy_refs = collect_policy_refs_for_paths(&[leaf.path], group_policies, &extra_pol_slice);

    let request = crate::json_obj! {
        "body": &body,
        "containerManifestHistoryRefs": history_refs,
        "event": &signed.event,
        "expectedManifestHash": &derived.manifest_hash,
        "keyEpoch": &key_epoch,
        "keyring": Value::Null,
        "parentKekRef": parent_kek_ref,
        "predecessorBridge": Value::Null,
        "previousContainerPathRefs": path_refs_from_bundles(leaf.path)?,
        "previousManifestRef": manifest_ref_from_bundle(leaf.manifest_bundle)?,
        "principalPolicyRefs": policy_refs,
        "userRecipientKeys": user_recipient_keys,
        "wraps": &wraps,
    };
    let head = ContainerMutationPlanHead {
        container_id: leaf.container_id.to_owned(),
        organization_id: leaf.organization_id.to_owned(),
        parent_id: leaf.parent_id.map(str::to_owned),
        metadata_document_id: leaf.metadata_document_id.to_owned(),
        system_slot: leaf.system_slot.map(str::to_owned),
        epoch: next_epoch,
        event_hash: signed.event_hash,
        manifest_hash: derived.manifest_hash,
        body,
        event: signed.event,
        manifest: derived.manifest,
        state: derived.state,
        key_epoch: Some(key_epoch),
        keyring: None,
        previous_keyring,
        wraps,
        effective_access_level: "admin".to_owned(),
    };
    Ok(ContainerSharePlan { head, request })
}

fn collect_share_user_recipient_keys(
    state: &Value,
    new_user_recipient_key: Option<&Value>,
) -> Result<Vec<Value>, SyncError> {
    let direct_user_ids: tearleads_core::canonical::StringSet = state
        .get("directGrants")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|g| g.get("subjectType").and_then(Value::as_str) == Some("user"))
        .filter_map(|g| g.get("subjectId").and_then(Value::as_str))
        .collect();
    let mut by_user: BTreeMap<String, Value> = BTreeMap::new();
    if let Some(heads) = state
        .get("referencedUserDeviceHeads")
        .and_then(Value::as_array)
    {
        for head in heads {
            let uid = req_str(head, "userId", "referencedUserDeviceHead")?;
            if !direct_user_ids.contains(uid) {
                continue;
            }
            let state_hash = req_str(head, "userDeviceStateHash", "referencedUserDeviceHead")?;
            let fp = req_str(head, "keyFingerprint", "referencedUserDeviceHead")?;
            let ep_u64 = head
                .get("userKeyEpoch")
                .and_then(Value::as_u64)
                .filter(|&e| e >= 1)
                .ok_or_else(|| {
                    SyncError::protocol("referencedUserDeviceHead missing userKeyEpoch")
                })?;
            let ep = u32::try_from(ep_u64)
                .map_err(|_| SyncError::protocol("userKeyEpoch exceeds u32"))?;
            let rec_ep_id = derive_user_recipient_key_epoch_id(uid, ep, state_hash);
            let _ = by_user.insert(
                uid.to_owned(),
                crate::json_obj! {
                    "userId": uid,
                    "userDeviceStateHash": state_hash,
                    "userKeyEpoch": ep,
                    "recipientKeyEpochId": rec_ep_id,
                    "recipientKeyFingerprint": fp,
                },
            );
        }
    }
    if let Some(urk) = new_user_recipient_key {
        let uid = req_str(urk, "userId", "new userRecipientKey")?;
        let _ = by_user.insert(uid.to_owned(), urk.clone());
    }
    for uid in &direct_user_ids {
        if !by_user.contains_key(uid) {
            return Err(SyncError::Protocol(format!(
                "Container share recipient key is missing for direct user grant {uid}"
            )));
        }
    }
    let mut values: Vec<Value> = by_user.into_values().collect();
    tearleads_core::canonical::sort_stable_by(&mut values, |a, b| {
        compare_canonical_strings(
            a.get("userId").and_then(Value::as_str).unwrap_or_default(),
            b.get("userId").and_then(Value::as_str).unwrap_or_default(),
        )
    });
    Ok(values)
}

fn collect_same_epoch_history_refs(
    leaf_bundle: &Value,
    leaf_kek: &Value,
    key_epoch_id: &str,
) -> Result<Vec<Value>, SyncError> {
    let mut seen = StringSet::new();
    let mut refs = Vec::new();
    let leaf_ref = manifest_ref_from_bundle(leaf_bundle)?;
    if let Some(mh) = leaf_ref.get("manifestHash").and_then(Value::as_str) {
        let _ = seen.insert(mh.to_owned());
    }
    refs.push(leaf_ref);
    if let Some(hist) = leaf_kek
        .get("containerManifestHistory")
        .and_then(Value::as_array)
    {
        for bundle in hist {
            if bundle
                .get("state")
                .and_then(|s| s.get("containerKeyEpochId"))
                .and_then(Value::as_str)
                == Some(key_epoch_id)
                && let Some(mh) = bundle.get("manifestHash").and_then(Value::as_str)
                && seen.insert(mh.to_owned())
            {
                refs.push(manifest_ref_from_bundle(bundle)?);
            }
        }
    }
    Ok(refs)
}
