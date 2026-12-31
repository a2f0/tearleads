//! Container create (child + root) plan builders.

use std::fmt;

use serde_json::Value;
#[cfg(test)]
use serde_json::json;
use tearleads_client::ports::{BulkCryptoPort, RngPort};
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::enums::ContainerAccessLevel;
use zeroize::Zeroizing;

use super::super::SyncError;
use super::super::document_write::random_uuid_v4;
#[cfg(test)]
use super::author::UserEncryptionTarget;
use super::author::{
    ContainerMutationAuthor, GroupPrincipalPolicyRef, build_container_key_epoch_json,
};
use super::codec::plan_wire::policy_evidence_or_default;
use super::plan_create_assemble::{
    CreatePlanParts, CreateSignSpec, assemble_create_plan, sign_and_derive_create,
};
use super::plan_helpers::{
    ProjectionLeaf, initial_group_grant_lists, mint_epoch_one_kek, read_projection_leaf_wire,
};
use super::projection_verify::ContainerProjectionWire;
use super::wire_types::{ContainerMutationPlanHead, MAX_CONTAINER_PATH_LENGTH};
#[cfg(test)]
use super::wraps::build_container_user_wrap;
use super::wraps::{
    CallerUnwrapKeys, ParentContainerWrapTarget, assert_parent_public_key_matches_held_kek,
    build_container_group_wrap, build_container_parent_wrap, resolve_author_access_on_projection,
    unwrap_container_kek_path_for_mutation,
};
use crate::sync::recipient_checkpoints::RecipientCheckpoints;

/// Authored container create plan (root or child) ready for HTTP submission.
pub struct ContainerCreatePlan {
    /// Plan head for ack correlation and atomic SQLite persistence.
    pub head: ContainerMutationPlanHead,
    /// Complete `ContainerMutationRequest` JSON.
    pub request: Value,
    /// Freshly minted 32-byte container KEK (zeroized on drop).
    pub container_kek: Zeroizing<[u8; 32]>,
    /// Committed v2 `containerKeyEpochId`.
    pub container_key_epoch_id: String,
    /// Canonical base64 ML-KEM-1024 container wrapping public key.
    pub container_key_public_key: String,
    /// Speculative child/root writer projection derived from this create plan.
    pub writer_projection: Value,
}

impl fmt::Debug for ContainerCreatePlan {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ContainerCreatePlan")
            .field("container_id", &self.head.container_id)
            .field("container_key_epoch_id", &self.container_key_epoch_id)
            .field("manifest_hash", &self.head.manifest_hash)
            .field("container_kek", &"[REDACTED]")
            .finish_non_exhaustive()
    }
}

/// Inputs for [`build_child_container_create_plan`].
#[derive(Clone)]
pub struct ChildContainerCreateInput<'a> {
    /// Optional explicit container ID (`UUIDv4` minted if `None`).
    pub container_id: Option<&'a str>,
    /// Optional explicit metadata document ID (`UUIDv4` minted if `None`).
    pub metadata_document_id: Option<&'a str>,
    /// Optional system slot (`sys_v1_...`; requires `Admin` on parent path).
    pub system_slot: Option<&'a str>,
    /// Verified parent container writer projection (with current KEK path).
    pub parent_projection: &'a Value,
    /// Optional initial managed-principal direct grants.
    pub initial_group_grants: &'a [(&'a GroupPrincipalPolicyRef, &'a str)],
    /// Author identity and ML-DSA-87 signer keys.
    pub author: &'a ContainerMutationAuthor,
    /// Caller ML-KEM secret keys for unwrapping parent KEK.
    pub caller_keys: &'a CallerUnwrapKeys,
    /// Group principal policies for author access & request policy refs.
    pub group_policies: &'a StringMap<GroupPrincipalPolicyRef>,
    /// The newest states this device has verified. No key is wrapped for an older one.
    pub checkpoints: &'a RecipientCheckpoints,
    /// Pre-unwrapped KEKs indexed by `containerKeyEpochId`.
    pub known_keks: &'a StringMap<Zeroizing<[u8; 32]>>,
    /// ISO-8601 UTC `signedAt` timestamp.
    pub signed_at: &'a str,
}

impl fmt::Debug for ChildContainerCreateInput<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ChildContainerCreateInput")
            .field("container_id", &self.container_id)
            .field("metadata_document_id", &self.metadata_document_id)
            .field("system_slot", &self.system_slot)
            .field("author", &self.author)
            .field("known_keks_count", &self.known_keks.len())
            .finish_non_exhaustive()
    }
}

/// Builds a signed child `container.create` plan and speculative child projection.
///
/// # Errors
/// Returns [`SyncError::ContainerPathTooDeep`] if parent path is already at
/// `MAX_CONTAINER_PATH_LENGTH`, [`SyncError::ContainerAuthorAccess`] if access
/// is insufficient, or [`SyncError`] on crypto/unwrap failure.
pub(crate) fn build_child_container_create_plan<C: BulkCryptoPort + ?Sized, R: RngPort + ?Sized>(
    crypto: &C,
    rng: &mut R,
    input: &ChildContainerCreateInput<'_>,
) -> Result<ContainerCreatePlan, SyncError> {
    let parent_wire = ContainerProjectionWire::from_wire(input.parent_projection);
    let parent = read_projection_leaf_wire(parent_wire)?;
    let (unwrapped, author_access) = validate_child_create_parent(crypto, input, &parent)?;
    let container_id = input
        .container_id
        .map_or_else(|| random_uuid_v4(rng), |s| Ok(s.to_owned()))?;
    let metadata_document_id = input
        .metadata_document_id
        .map_or_else(|| random_uuid_v4(rng), |s| Ok(s.to_owned()))?;
    let (container_kek, epoch_id, pk_b64) = mint_epoch_one_kek(rng, &container_id)?;
    let (direct_grants, principal_heads, user_heads, extra_policies) =
        initial_group_grant_lists(input.initial_group_grants);
    let (body, signed, derived) = sign_and_derive_create(
        rng,
        &CreateSignSpec {
            container_id: &container_id,
            organization_id: parent.organization_id,
            parent_id: Some(parent.container_id),
            parent_manifest_hash: Some(parent.manifest_hash),
            metadata_document_id: &metadata_document_id,
            system_slot: input.system_slot,
            key_epoch_id: &epoch_id,
            key_public_key: &pk_b64,
            direct_grants: &direct_grants,
            principal_heads: &principal_heads,
            user_heads: &user_heads,
            dep_hashes: &parent.unique_sorted_path_hashes(None)?,
            author: input.author,
            signed_at: input.signed_at,
        },
    )?;
    let wraps = build_child_create_wraps(
        rng,
        &ChildCreateWrapSpec {
            epoch_id: &epoch_id,
            manifest_hash: &derived.manifest_hash,
            parent: &parent,
            container_kek: &container_kek,
            unwrapped_keks: &unwrapped,
            initial_group_grants: input.initial_group_grants,
            checkpoints: input.checkpoints,
        },
    )?;
    let key_epoch = build_container_key_epoch_json(
        &container_id,
        &epoch_id,
        1,
        &derived.manifest_hash,
        &signed.event_hash,
        Some(parent.key_epoch_id),
    );
    let request = crate::json_obj! {
        "body": &body,
        "event": &signed.event,
        "expectedManifestHash": &derived.manifest_hash,
        "keyEpoch": &key_epoch,
        "keyring": Value::Null,
        "parentContainerPathRefs": parent.path_refs()?,
        "parentKekRef": parent.kek_ref()?,
        "predecessorBridge": Value::Null,
        "principalPolicyRefs": parent.collect_policy_refs(None, input.group_policies, &extra_policies),
        "wraps": &wraps,
    };
    let (ancestor_path, ancestor_keks) = parent.path_and_keks();
    assemble_create_plan(CreatePlanParts {
        container_id,
        organization_id: parent.organization_id.to_owned(),
        parent_id: Some(parent.container_id.to_owned()),
        parent_key_epoch_id: Some(parent.key_epoch_id.to_owned()),
        metadata_document_id,
        system_slot: input.system_slot.map(str::to_owned),
        effective_access_level: match author_access {
            ContainerAccessLevel::Admin => "admin",
            ContainerAccessLevel::Write => "write",
            ContainerAccessLevel::Read => "read",
        }
        .to_owned(),
        container_kek,
        container_key_epoch_id: epoch_id,
        container_key_public_key: pk_b64,
        body,
        signed,
        derived,
        key_epoch,
        wraps,
        request,
        ancestor_path,
        ancestor_keks,
        policy_evidence: policy_evidence_or_default(parent_wire),
    })
}

type ContainerKekMap = StringMap<Zeroizing<[u8; 32]>>;
type ValidatedChildCreateParent = (ContainerKekMap, ContainerAccessLevel);

fn validate_child_create_parent<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    input: &ChildContainerCreateInput<'_>,
    parent: &ProjectionLeaf<'_>,
) -> Result<ValidatedChildCreateParent, SyncError> {
    if parent.path_len() >= MAX_CONTAINER_PATH_LENGTH {
        return Err(SyncError::ContainerPathTooDeep);
    }
    let min_access = if input.system_slot.is_some() {
        ContainerAccessLevel::Admin
    } else {
        ContainerAccessLevel::Write
    };
    let all_policies: Vec<GroupPrincipalPolicyRef> =
        input.group_policies.values().cloned().collect();
    let parent_wire = ContainerProjectionWire::from_wire(input.parent_projection);
    let author_access = resolve_author_access_on_projection(
        parent_wire,
        &input.author.signer_user_id,
        &input.author.organization_id,
        min_access,
        &all_policies,
    )?;
    let unwrapped = unwrap_container_kek_path_for_mutation(
        crypto,
        parent_wire,
        input.caller_keys,
        input.known_keks,
    )?;
    Ok((unwrapped, author_access))
}

struct ChildCreateWrapSpec<'a> {
    epoch_id: &'a str,
    manifest_hash: &'a str,
    parent: &'a ProjectionLeaf<'a>,
    container_kek: &'a [u8; 32],
    unwrapped_keks: &'a StringMap<Zeroizing<[u8; 32]>>,
    initial_group_grants: &'a [(&'a GroupPrincipalPolicyRef, &'a str)],
    checkpoints: &'a RecipientCheckpoints,
}

fn build_child_create_wraps<R: RngPort + ?Sized>(
    rng: &mut R,
    spec: &ChildCreateWrapSpec<'_>,
) -> Result<Vec<Value>, SyncError> {
    let target = spec.parent.as_parent()?;
    let parent_pk = target.public_key.for_wrapping()?;
    assert_parent_public_key_matches_held_kek(
        spec.parent.container_id,
        spec.parent.key_epoch_id,
        parent_pk,
        spec.unwrapped_keks,
    )?;
    let parent_ep_hash = spec.parent.key_epoch_hash()?;
    let (parent_wrap, _) = build_container_parent_wrap(
        rng,
        spec.epoch_id,
        spec.manifest_hash,
        &ParentContainerWrapTarget {
            container_id: spec.parent.container_id,
            key_epoch_id: spec.parent.key_epoch_id,
            key_epoch_hash: parent_ep_hash,
            public_key_b64: parent_pk,
        },
        spec.container_kek,
    )?;
    let mut wraps = vec![parent_wrap];
    for &(pol, _) in spec.initial_group_grants {
        spec.checkpoints.check_group(pol)?;
        let (gw, _) = build_container_group_wrap(
            rng,
            spec.epoch_id,
            spec.manifest_hash,
            pol,
            spec.container_kek,
        )?;
        wraps.push(gw);
    }
    Ok(wraps)
}

/// Builds a signed root `container.create` plan granting `admin` to `admin_target`.
///
/// # Errors
/// Returns [`SyncError`] on signing, encapsulation, or RNG failure.
#[cfg(test)]
pub(crate) fn build_root_container_create_plan<R: RngPort + ?Sized>(
    rng: &mut R,
    container_id: &str,
    metadata_document_id: &str,
    organization_id: &str,
    author: &ContainerMutationAuthor,
    admin_target: &UserEncryptionTarget,
    signed_at: &str,
) -> Result<ContainerCreatePlan, SyncError> {
    let (container_kek, epoch_id, pk_b64) = mint_epoch_one_kek(rng, container_id)?;
    let direct_grants = vec![json!({
        "subjectType": "user", "subjectId": admin_target.user_id, "accessLevel": "admin",
    })];
    let user_heads = vec![admin_target.referenced_user_device_head_json()];
    let (body, signed, derived) = sign_and_derive_create(
        rng,
        &CreateSignSpec {
            container_id,
            organization_id,
            parent_id: None,
            parent_manifest_hash: None,
            metadata_document_id,
            system_slot: None,
            key_epoch_id: &epoch_id,
            key_public_key: &pk_b64,
            direct_grants: &direct_grants,
            principal_heads: &[],
            user_heads: &user_heads,
            dep_hashes: &[],
            author,
            signed_at,
        },
    )?;
    let key_epoch = build_container_key_epoch_json(
        container_id,
        &epoch_id,
        1,
        &derived.manifest_hash,
        &signed.event_hash,
        None,
    );
    let (user_wrap, user_recipient_key, _) = build_container_user_wrap(
        rng,
        &epoch_id,
        &derived.manifest_hash,
        admin_target,
        &container_kek,
    )?;
    let wraps = vec![user_wrap];
    let request = json!({
        "body": body,
        "event": signed.event,
        "expectedManifestHash": derived.manifest_hash,
        "keyEpoch": key_epoch,
        "keyring": Value::Null,
        "parentContainerPathRefs": [],
        "parentKekRef": Value::Null,
        "predecessorBridge": Value::Null,
        "principalPolicyRefs": [],
        "userRecipientKeys": [user_recipient_key],
        "wraps": wraps,
    });
    assemble_create_plan(CreatePlanParts {
        container_id: container_id.to_owned(),
        organization_id: organization_id.to_owned(),
        parent_id: None,
        parent_key_epoch_id: None,
        metadata_document_id: metadata_document_id.to_owned(),
        system_slot: None,
        effective_access_level: "admin".to_owned(),
        container_kek,
        container_key_epoch_id: epoch_id,
        container_key_public_key: pk_b64,
        body,
        signed,
        derived,
        key_epoch,
        wraps,
        request,
        ancestor_path: &[],
        ancestor_keks: &[],
        policy_evidence: json!({
            "organization": Value::Null,
            "organizationPayloads": [],
            "groups": [],
        }),
    })
}
