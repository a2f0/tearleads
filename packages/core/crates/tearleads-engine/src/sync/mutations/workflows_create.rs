//! Container create workflow (`POST /containers/with-metadata-document`) with
//! parent KEK repair, initial metadata seed update, ack correlation, and
//! savepoint-atomic SQLite persistence.

use std::borrow::Cow;
use std::fmt;

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use zeroize::Zeroizing;

use super::super::SyncError;
use super::super::document_push::{
    InitialSeedUpdateInput, build_initial_seed_update_for_local_doc,
    settle_committed_initial_seed_update,
};
use super::super::document_write::DocumentCreatePlanExpectation;
use super::super::projections_wire::HeldProjectionCitations;
use super::ack_persist::{
    MetadataDocumentBundleWire, persist_acknowledged_container_create_atomically,
    served_bundle_from_plan_head,
};
use super::ack_verify::{ContainerMutationAckWire, parse_and_verify_container_create_ack};
use super::ancestor_repair::projection_for_wrapping;
use super::author::GroupPrincipalPolicyRef;
use super::plan_create::{
    ChildContainerCreateInput, ContainerCreatePlan, build_child_container_create_plan,
};
use super::plan_helpers::read_projection_leaf_wire;
use super::plan_metadata_doc::{MetadataDocumentCreatePlan, build_metadata_document_create_plan};
use super::projection_verify::ContainerProjectionWire;
use super::wire_types::{ContainerCreateWithMetadataAck, classify_container_mutation_http_error};
use super::workflows::ContainerMutationContext;
use crate::sync::documents::document_push_seed::{
    CommittedSeedSettlement, PreparedInitialSeedUpdate,
};
use crate::sync::ids::DocumentId;
use crate::sync::proj::projections_citations::to_served_access_manifest_bundle;
use crate::sync::recipient_checkpoints::RecipientCheckpoints;
use crate::sync::transport::lane_ports::SyncLanePorts;

/// Output of [`create_container`].
pub struct CreatedContainerResult {
    /// Verified server acknowledgement for both container and metadata document.
    pub ack: ContainerCreateWithMetadataAck,
    /// Newly minted 32-byte container KEK (zeroized on drop).
    pub container_kek: Zeroizing<[u8; 32]>,
    /// Newly minted 32-byte metadata document DEK (zeroized on drop).
    pub metadata_document_dek: Zeroizing<[u8; 32]>,
    /// Committed v2 `containerKeyEpochId`.
    pub container_key_epoch_id: String,
    /// Speculative writer projection for the created container.
    pub writer_projection: Value,
}

impl fmt::Debug for CreatedContainerResult {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CreatedContainerResult")
            .field("container_id", &self.ack.container.container_id)
            .field("metadata_document_id", &self.ack.metadata_document.id)
            .field("container_key_epoch_id", &self.container_key_epoch_id)
            .field("container_kek", &"[REDACTED]")
            .field("metadata_document_dek", &"[REDACTED]")
            .finish_non_exhaustive()
    }
}

/// Target identifiers, optional system slot, and initial group grants for [`create_container`].
#[derive(Clone, Copy, Default)]
pub struct CreateContainerSpec<'a> {
    /// Optional explicit container ID (`UUIDv4` minted if `None`).
    pub container_id: Option<&'a str>,
    /// Optional explicit metadata document ID (`UUIDv4` minted if `None`).
    pub metadata_document_id: Option<&'a str>,
    /// Optional system slot (`sys_v1_...`; requires `Admin` on parent path).
    pub system_slot: Option<&'a str>,
    /// Optional initial managed-principal direct grants `(policy, access_level)`.
    pub initial_group_grants: &'a [(&'a GroupPrincipalPolicyRef, &'a str)],
}

impl fmt::Debug for CreateContainerSpec<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CreateContainerSpec")
            .field("container_id", &self.container_id)
            .finish_non_exhaustive()
    }
}

/// Creates a child container and its paired metadata document via
/// `POST /containers/with-metadata-document`, repairing any stale parent KEK
/// chain first, correlating both acknowledgements, and persisting checkpoints,
/// verified bundles, and container row transactionally in SQLite.
///
/// # Errors
/// Returns [`SyncError`] on ancestor repair refusal, HTTP error, ack mismatch,
/// or SQLite persistence failure.
pub fn create_container<S, H, K, C, R>(
    ports: &mut SyncLanePorts<'_, '_, S, H, C, K, R>,
    parent_projection: Value,
    spec: &CreateContainerSpec<'_>,
    ctx: &ContainerMutationContext<'_>,
    known_keks: &mut tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
) -> Result<CreatedContainerResult, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let parent = ctx
        .accept_held_on_lane(ports, Cow::Owned(parent_projection))?
        .into_owned();
    let renewed = projection_for_wrapping(
        ports,
        ContainerProjectionWire::from_wire(&parent),
        ctx,
        known_keks,
    )?;
    let current_parent = renewed.unwrap_or(parent);
    let checkpoints = RecipientCheckpoints::load(ports.storage)?;
    let ctr_plan = build_child_container_create_plan(
        ports.crypto,
        ports.rng,
        &ChildContainerCreateInput {
            container_id: spec.container_id,
            metadata_document_id: spec.metadata_document_id,
            system_slot: spec.system_slot,
            parent_projection: &current_parent,
            initial_group_grants: spec.initial_group_grants,
            author: ctx.author,
            caller_keys: ctx.caller_keys,
            group_policies: ctx.group_policies,
            checkpoints: &checkpoints,
            known_keks,
            signed_at: ctx.now_iso,
        },
    )?;
    let meta_plan =
        build_metadata_document_create_plan(ports.rng, &ctr_plan, ctx.author, ctx.now_iso)?;
    let meta_seed = build_optional_metadata_seed(
        ports.storage,
        ports.crypto,
        ports.rng,
        spec.container_id,
        &ctr_plan,
        &meta_plan,
        ctx,
    )?;
    let payload =
        build_create_container_payload(&ctr_plan, &meta_plan, spec.system_slot, meta_seed.as_ref());
    let resp = ports
        .client
        .post_json_verified(
            ports.storage,
            "/containers/with-metadata-document",
            Some(&payload),
            true,
        )
        .map_err(classify_container_mutation_http_error)?;
    let ack = parse_and_verify_container_create_ack(
        &ctr_plan.head,
        &DocumentCreatePlanExpectation {
            expected_document_id: &meta_plan.document_id,
            expected_content_key_epoch: 1,
            expected_bundle_digest: &meta_plan.bundle_digest,
            expected_event_hash: &meta_plan.event_hash,
            expected_manifest_hash: &meta_plan.manifest_hash,
            expected_target_hash: &meta_plan.target_hash,
            expected_seed_update_id: meta_seed.as_ref().map(|s| s.update_id.as_str()),
        },
        ContainerMutationAckWire::from_wire(&resp),
    )?;
    persist_acknowledged_container_create_atomically(
        ports.storage,
        &ctr_plan.head,
        MetadataDocumentBundleWire::from_wire(&meta_plan.manifest_bundle),
        &ack,
        ctx.now_iso,
    )?;
    ctx.confirm_signed_access(
        ports.storage,
        ContainerProjectionWire::from_wire(&ctr_plan.writer_projection),
    )?;
    settle_created_metadata_seed(
        ports.storage,
        spec.container_id,
        &meta_plan.document_id,
        meta_seed.as_ref(),
        &ack,
        ports
            .client
            .transparency_coords()
            .get_for_doc_epoch(&meta_plan.document_id, 1),
        ctx.now_iso,
    )?;
    cache_created_container_artifacts(ports.held_citations, known_keks, &ctr_plan, &meta_plan);
    Ok(CreatedContainerResult {
        ack,
        container_kek: ctr_plan.container_kek,
        metadata_document_dek: meta_plan.document_dek,
        container_key_epoch_id: ctr_plan.container_key_epoch_id,
        writer_projection: ctr_plan.writer_projection,
    })
}

fn build_optional_metadata_seed<S, C, R>(
    storage: &mut S,
    crypto: &C,
    rng: &mut R,
    container_id: Option<&str>,
    ctr_plan: &ContainerCreatePlan,
    meta_plan: &MetadataDocumentCreatePlan,
    ctx: &ContainerMutationContext<'_>,
) -> Result<Option<PreparedInitialSeedUpdate>, SyncError>
where
    S: StoragePort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let Some(cid) = container_id else {
        return Ok(None);
    };
    let leaf = read_projection_leaf_wire(ContainerProjectionWire::from_wire(
        &ctr_plan.writer_projection,
    ))?;
    let dep_hashes = leaf.unique_sorted_path_hashes(None)?;
    let meta_req_bytes = serde_json::to_vec(&meta_plan.request)
        .map_err(|e| SyncError::Protocol(format!("serialize metadata create failed: {e}")))?
        .len();
    build_initial_seed_update_for_local_doc(
        storage,
        crypto,
        rng,
        &InitialSeedUpdateInput {
            app_kind: crate::editing::CONTAINER_METADATA_APP_KIND,
            local_id: cid,
            organization_id: &ctr_plan.head.organization_id,
            document_id: &meta_plan.document_id,
            document_dek: &meta_plan.document_dek,
            link_set_manifest_hash: &meta_plan.manifest_hash,
            target_hash: &meta_plan.target_hash,
            dependency_manifest_hashes: &dep_hashes,
            author: ctx.author,
            now_iso: ctx.now_iso,
            create_request_bytes: meta_req_bytes,
            frozen_seed: None,
        },
    )
}

fn build_create_container_payload(
    ctr_plan: &ContainerCreatePlan,
    meta_plan: &MetadataDocumentCreatePlan,
    system_slot: Option<&str>,
    meta_seed: Option<&PreparedInitialSeedUpdate>,
) -> Value {
    let mut payload = crate::json_obj! {
        "container": &ctr_plan.request,
        "metadataDocument": &meta_plan.request,
    };
    if let (Some(slot), Some(obj)) = (system_slot, payload.as_object_mut()) {
        obj.insert("systemSlot".to_owned(), Value::String(slot.to_owned()));
    }
    if let (Some(seed), Some(obj)) = (meta_seed, payload.as_object_mut()) {
        obj.insert(
            "initialMetadataSync".to_owned(),
            seed.to_initial_sync_json(),
        );
    }
    payload
}

fn settle_created_metadata_seed<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: Option<&str>,
    meta_document_id: &str,
    meta_seed: Option<&PreparedInitialSeedUpdate>,
    ack: &ContainerCreateWithMetadataAck,
    transparency: tearleads_client::repos::document_attribution::TransparencyProofCoords,
    now_iso: &str,
) -> Result<(), SyncError> {
    if let (Some(seed), Some(cid)) = (meta_seed, container_id)
        && ack.metadata_document.accepted_seed_update_id.as_deref() == Some(seed.update_id.as_str())
    {
        let seed_attr =
            seed.to_committed_attribution(&ack.metadata_document.created_at, transparency);
        let settlement = CommittedSeedSettlement::for_seed(
            crate::editing::CONTAINER_METADATA_APP_KIND,
            cid,
            DocumentId::new(meta_document_id),
            seed,
            ack.metadata_document.seed_commit_lsn.as_deref(),
            Some(&seed_attr),
            now_iso,
        );
        settle_committed_initial_seed_update(storage, &settlement)?;
    }
    Ok(())
}

fn cache_created_container_artifacts(
    held: &mut HeldProjectionCitations,
    known_keks: &mut tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
    ctr_plan: &ContainerCreatePlan,
    meta_plan: &MetadataDocumentCreatePlan,
) {
    let _ = known_keks.insert(
        ctr_plan.container_key_epoch_id.clone(),
        ctr_plan.container_kek.clone(),
    );
    if let Ok(served) = served_bundle_from_plan_head(&ctr_plan.head) {
        held.insert_served_bundle(served);
    }
    if let Ok(served) = to_served_access_manifest_bundle(&meta_plan.manifest_bundle) {
        held.insert_served_bundle(served);
    }
}
