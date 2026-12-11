//! Container create (child + root) plan builders.

use std::collections::BTreeMap;
use std::fmt;

use serde_json::{Value, json};
use tearleads_client::ports::{BulkCryptoPort, RngPort};
use tearleads_core::keying::enums::ContainerAccessLevel;
use zeroize::Zeroizing;

use super::super::SyncError;
use super::super::document_write::random_uuid_v4;
use super::ack_verify::req_str;
#[cfg(test)]
use super::author::UserEncryptionTarget;
use super::author::{
    AccessEventSignInput, ContainerMutationAuthor, DerivedAccessManifestResult,
    GroupPrincipalPolicyRef, SignedAccessEventResult, build_container_key_epoch_json,
    derive_container_manifest_from_state, sign_access_event,
};
use super::plan_helpers::{
    build_speculative_kek_level, collect_policy_refs_for_paths, initial_group_grant_lists,
    mint_epoch_one_kek, parent_kek_public_key, parent_kek_ref_from_level, path_refs_from_bundles,
    read_projection_leaf, unique_sorted_path_hashes,
};
use super::wire_types::{ContainerMutationPlanHead, MAX_CONTAINER_PATH_LENGTH};
#[cfg(test)]
use super::wraps::build_container_user_wrap;
use super::wraps::{
    CallerUnwrapKeys, assert_author_access_on_projection,
    assert_parent_public_key_matches_held_kek, build_container_group_wrap,
    build_container_parent_wrap, unwrap_container_kek_path_for_mutation,
};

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
    pub group_policies: &'a BTreeMap<String, GroupPrincipalPolicyRef>,
    /// Pre-unwrapped KEKs indexed by `containerKeyEpochId`.
    pub known_keks: &'a BTreeMap<String, Zeroizing<[u8; 32]>>,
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
    let parent = read_projection_leaf(input.parent_projection)?;
    let unwrapped = validate_child_create_parent(crypto, input, &parent)?;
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
            dep_hashes: &unique_sorted_path_hashes(&[parent.path])?,
            author: input.author,
            signed_at: input.signed_at,
        },
    )?;
    let wraps = build_child_create_wraps(
        rng,
        &epoch_id,
        &derived.manifest_hash,
        &parent,
        &container_kek,
        &unwrapped,
        input.initial_group_grants,
    )?;
    let key_epoch = build_container_key_epoch_json(
        &container_id,
        &epoch_id,
        1,
        &derived.manifest_hash,
        &signed.event_hash,
        Some(parent.key_epoch_id),
    );
    let request = json!({
        "body": body,
        "event": signed.event,
        "expectedManifestHash": derived.manifest_hash,
        "keyEpoch": key_epoch,
        "keyring": Value::Null,
        "parentContainerPathRefs": path_refs_from_bundles(parent.path)?,
        "parentKekRef": parent_kek_ref_from_level(parent.kek)?,
        "predecessorBridge": Value::Null,
        "principalPolicyRefs": collect_policy_refs_for_paths(&[parent.path], input.group_policies, &extra_policies),
        "wraps": wraps,
    });
    assemble_create_plan(CreatePlanParts {
        container_id,
        organization_id: parent.organization_id.to_owned(),
        parent_id: Some(parent.container_id.to_owned()),
        parent_key_epoch_id: Some(parent.key_epoch_id.to_owned()),
        metadata_document_id,
        system_slot: input.system_slot.map(str::to_owned),
        effective_access_level: if input.system_slot.is_some() {
            "admin"
        } else {
            "write"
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
        ancestor_path: parent.path,
        ancestor_keks: parent.container_keks,
        policy_evidence: input
            .parent_projection
            .get("policyEvidence")
            .cloned()
            .unwrap_or_else(|| json!({})),
    })
}

fn validate_child_create_parent<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    input: &ChildContainerCreateInput<'_>,
    parent: &super::plan_helpers::ProjectionLeaf<'_>,
) -> Result<BTreeMap<String, Zeroizing<[u8; 32]>>, SyncError> {
    if parent.path.len() >= MAX_CONTAINER_PATH_LENGTH {
        return Err(SyncError::ContainerPathTooDeep);
    }
    let min_access = if input.system_slot.is_some() {
        ContainerAccessLevel::Admin
    } else {
        ContainerAccessLevel::Write
    };
    let all_policies: Vec<GroupPrincipalPolicyRef> =
        input.group_policies.values().cloned().collect();
    assert_author_access_on_projection(
        input.parent_projection,
        &input.author.signer_user_id,
        &input.author.organization_id,
        min_access,
        &all_policies,
    )?;
    unwrap_container_kek_path_for_mutation(
        crypto,
        input.parent_projection,
        input.caller_keys,
        input.known_keks,
    )
}

fn build_child_create_wraps<R: RngPort + ?Sized>(
    rng: &mut R,
    epoch_id: &str,
    manifest_hash: &str,
    parent: &super::plan_helpers::ProjectionLeaf<'_>,
    container_kek: &[u8; 32],
    unwrapped_keks: &BTreeMap<String, Zeroizing<[u8; 32]>>,
    initial_group_grants: &[(&GroupPrincipalPolicyRef, &str)],
) -> Result<Vec<Value>, SyncError> {
    let parent_pk = parent_kek_public_key(parent.manifest_bundle, parent.kek)?;
    assert_parent_public_key_matches_held_kek(
        parent.container_id,
        parent.key_epoch_id,
        parent_pk,
        unwrapped_keks,
    )?;
    let parent_ep_hash = req_str(parent.kek, "keyEpochHash", "parent KEK")?;
    let (parent_wrap, _) = build_container_parent_wrap(
        rng,
        epoch_id,
        manifest_hash,
        parent.container_id,
        parent.key_epoch_id,
        parent_ep_hash,
        parent_pk,
        container_kek,
    )?;
    let mut wraps = vec![parent_wrap];
    for &(pol, _) in initial_group_grants {
        let (gw, _) = build_container_group_wrap(rng, epoch_id, manifest_hash, pol, container_kek)?;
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
        policy_evidence: json!({}),
    })
}

struct CreateSignSpec<'a> {
    container_id: &'a str,
    organization_id: &'a str,
    parent_id: Option<&'a str>,
    parent_manifest_hash: Option<&'a str>,
    metadata_document_id: &'a str,
    system_slot: Option<&'a str>,
    key_epoch_id: &'a str,
    key_public_key: &'a str,
    direct_grants: &'a [Value],
    principal_heads: &'a [Value],
    user_heads: &'a [Value],
    dep_hashes: &'a [String],
    author: &'a ContainerMutationAuthor,
    signed_at: &'a str,
}

fn sign_and_derive_create<R: RngPort + ?Sized>(
    rng: &mut R,
    spec: &CreateSignSpec<'_>,
) -> Result<(Value, SignedAccessEventResult, DerivedAccessManifestResult), SyncError> {
    let body = json!({
        "eventType": "container.create",
        "parentContainerId": spec.parent_id,
        "parentManifestHash": spec.parent_manifest_hash,
        "metadataDocumentId": spec.metadata_document_id,
        "systemSlot": spec.system_slot,
        "containerKeyEpochId": spec.key_epoch_id,
        "containerKeyPublicKey": spec.key_public_key,
        "directGrants": spec.direct_grants,
        "referencedPrincipalHeads": spec.principal_heads,
        "referencedUserDeviceHeads": spec.user_heads,
    });
    let event_id = random_uuid_v4(rng)?;
    let signed = sign_access_event(
        rng,
        &AccessEventSignInput {
            object_kind: "container",
            object_id: spec.container_id,
            organization_id: spec.organization_id,
            event_type: "container.create",
            previous_manifest_hash: None,
            dependency_manifest_hashes: spec.dep_hashes,
            body: &body,
            event_id: &event_id,
            signed_at: spec.signed_at,
        },
        spec.author,
    )?;
    let derived = derive_container_manifest_from_state(&json!({
        "version": 1,
        "containerId": spec.container_id,
        "organizationId": spec.organization_id,
        "epoch": 1,
        "previousManifestHash": Value::Null,
        "eventHash": signed.event_hash,
        "parentContainerId": spec.parent_id,
        "parentManifestHash": spec.parent_manifest_hash,
        "metadataDocumentId": spec.metadata_document_id,
        "systemSlot": spec.system_slot,
        "containerKeyEpochId": spec.key_epoch_id,
        "containerKeyPublicKey": spec.key_public_key,
        "directGrants": spec.direct_grants,
        "referencedPrincipalHeads": spec.principal_heads,
        "referencedUserDeviceHeads": spec.user_heads,
    }))?;
    Ok((body, signed, derived))
}

struct CreatePlanParts<'a> {
    container_id: String,
    organization_id: String,
    parent_id: Option<String>,
    parent_key_epoch_id: Option<String>,
    metadata_document_id: String,
    system_slot: Option<String>,
    effective_access_level: String,
    container_kek: Zeroizing<[u8; 32]>,
    container_key_epoch_id: String,
    container_key_public_key: String,
    body: Value,
    signed: SignedAccessEventResult,
    derived: DerivedAccessManifestResult,
    key_epoch: Value,
    wraps: Vec<Value>,
    request: Value,
    ancestor_path: &'a [Value],
    ancestor_keks: &'a [Value],
    policy_evidence: Value,
}

fn assemble_create_plan(parts: CreatePlanParts<'_>) -> Result<ContainerCreatePlan, SyncError> {
    let next_bundle = json!({
        "event": { "body": parts.body, "event": parts.signed.event, "eventHash": parts.signed.event_hash },
        "manifest": parts.derived.manifest,
        "manifestHash": parts.derived.manifest_hash,
        "state": parts.derived.state,
    });
    let next_kek = build_speculative_kek_level(
        &parts.container_id,
        &parts.derived.manifest_hash,
        &parts.key_epoch,
        1,
        &parts.container_key_epoch_id,
        parts.parent_key_epoch_id.as_deref(),
        None,
        &parts.wraps,
        &[],
    )?;
    let (mut path, mut keks) = (parts.ancestor_path.to_vec(), parts.ancestor_keks.to_vec());
    path.push(next_bundle);
    keks.push(next_kek);
    let writer_projection = json!({
        "containerId": parts.container_id, "organizationId": parts.organization_id,
        "parentContainerId": parts.parent_id, "metadataDocumentId": parts.metadata_document_id,
        "path": path, "containerKeks": keks, "policyEvidence": parts.policy_evidence,
    });
    let head = ContainerMutationPlanHead {
        container_id: parts.container_id,
        organization_id: parts.organization_id,
        parent_id: parts.parent_id,
        metadata_document_id: parts.metadata_document_id,
        system_slot: parts.system_slot,
        epoch: 1,
        event_hash: parts.signed.event_hash,
        manifest_hash: parts.derived.manifest_hash,
        body: parts.body,
        event: parts.signed.event,
        manifest: parts.derived.manifest,
        state: parts.derived.state,
        key_epoch: Some(parts.key_epoch),
        keyring: None,
        previous_keyring: None,
        wraps: parts.wraps,
        effective_access_level: parts.effective_access_level,
    };
    Ok(ContainerCreatePlan {
        head,
        request: parts.request,
        container_kek: parts.container_kek,
        container_key_epoch_id: parts.container_key_epoch_id,
        container_key_public_key: parts.container_key_public_key,
        writer_projection,
    })
}
