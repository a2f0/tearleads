//! Access-event signing, manifest derivation, and speculative writer-projection
//! assembly shared by root and child container create plans.

use serde_json::Value;
use tearleads_client::ports::RngPort;
use zeroize::Zeroizing;

use super::super::SyncError;
use super::super::document_write::random_uuid_v4;
use super::author::{
    AccessEventSignInput, ContainerMutationAuthor, DerivedAccessManifestResult,
    SignedAccessEventResult, derive_container_manifest_from_state, sign_access_event,
};
use super::plan_create::ContainerCreatePlan;
use super::plan_helpers::{SpeculativeKekLevelInput, build_speculative_kek_level};
use super::wire_types::ContainerMutationPlanHead;

pub(super) struct CreateSignSpec<'a> {
    pub(super) container_id: &'a str,
    pub(super) organization_id: &'a str,
    pub(super) parent_id: Option<&'a str>,
    pub(super) parent_manifest_hash: Option<&'a str>,
    pub(super) metadata_document_id: &'a str,
    pub(super) system_slot: Option<&'a str>,
    pub(super) key_epoch_id: &'a str,
    pub(super) key_public_key: &'a str,
    pub(super) direct_grants: &'a [Value],
    pub(super) principal_heads: &'a [Value],
    pub(super) user_heads: &'a [Value],
    pub(super) dep_hashes: &'a [String],
    pub(super) author: &'a ContainerMutationAuthor,
    pub(super) signed_at: &'a str,
}

pub(super) fn sign_and_derive_create<R: RngPort + ?Sized>(
    rng: &mut R,
    spec: &CreateSignSpec<'_>,
) -> Result<(Value, SignedAccessEventResult, DerivedAccessManifestResult), SyncError> {
    let body = crate::json_obj! {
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
    };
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
    let derived = derive_container_manifest_from_state(&crate::json_obj! {
        "version": 1,
        "containerId": spec.container_id,
        "organizationId": spec.organization_id,
        "epoch": 1,
        "previousManifestHash": Value::Null,
        "eventHash": &signed.event_hash,
        "parentContainerId": spec.parent_id,
        "parentManifestHash": spec.parent_manifest_hash,
        "metadataDocumentId": spec.metadata_document_id,
        "systemSlot": spec.system_slot,
        "containerKeyEpochId": spec.key_epoch_id,
        "containerKeyPublicKey": spec.key_public_key,
        "directGrants": spec.direct_grants,
        "referencedPrincipalHeads": spec.principal_heads,
        "referencedUserDeviceHeads": spec.user_heads,
    })?;
    Ok((body, signed, derived))
}

pub(super) struct CreatePlanParts<'a> {
    pub(super) container_id: String,
    pub(super) organization_id: String,
    pub(super) parent_id: Option<String>,
    pub(super) parent_key_epoch_id: Option<String>,
    pub(super) metadata_document_id: String,
    pub(super) system_slot: Option<String>,
    pub(super) effective_access_level: String,
    pub(super) container_kek: Zeroizing<[u8; 32]>,
    pub(super) container_key_epoch_id: String,
    pub(super) container_key_public_key: String,
    pub(super) body: Value,
    pub(super) signed: SignedAccessEventResult,
    pub(super) derived: DerivedAccessManifestResult,
    pub(super) key_epoch: Value,
    pub(super) wraps: Vec<Value>,
    pub(super) request: Value,
    pub(super) ancestor_path: &'a [Value],
    pub(super) ancestor_keks: &'a [Value],
    pub(super) policy_evidence: Value,
}

pub(super) fn assemble_create_plan(
    parts: CreatePlanParts<'_>,
) -> Result<ContainerCreatePlan, SyncError> {
    let next_bundle = crate::json_obj! {
        "event": crate::json_obj! { "body": &parts.body, "event": &parts.signed.event, "eventHash": &parts.signed.event_hash },
        "manifest": &parts.derived.manifest,
        "manifestHash": &parts.derived.manifest_hash,
        "state": &parts.derived.state,
    };
    let next_kek = build_speculative_kek_level(&SpeculativeKekLevelInput {
        container_id: &parts.container_id,
        manifest_hash: &parts.derived.manifest_hash,
        key_epoch: &parts.key_epoch,
        key_epoch_num: 1,
        key_epoch_id: &parts.container_key_epoch_id,
        parent_key_epoch_id: parts.parent_key_epoch_id.as_deref(),
        keyring: None,
        wraps: &parts.wraps,
        history: &[],
    })?;
    let (mut path, mut keks) = (parts.ancestor_path.to_vec(), parts.ancestor_keks.to_vec());
    path.push(next_bundle);
    keks.push(next_kek);
    let writer_projection = crate::json_obj! {
        "containerId": &parts.container_id, "organizationId": &parts.organization_id,
        "parentContainerId": &parts.parent_id, "metadataDocumentId": &parts.metadata_document_id,
        "path": path, "containerKeks": keks, "policyEvidence": parts.policy_evidence,
    };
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
