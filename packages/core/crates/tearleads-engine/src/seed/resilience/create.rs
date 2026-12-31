//! Resilient online creation helpers for seeded documents and containers:
//! stale KEK repair via [`projection_for_wrapping`], bounded `409` stale-state
//! refetch-and-retry, and verified `systemSlotTaken` parent-lane adoption.

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::container_roles::find_container_role_claim;
use tearleads_client::repos::containers::list_child_containers;
use tearleads_core::canonical::StringMap;
use zeroize::Zeroizing;

use crate::sync::containers::crawl_container_parent_lane;
use crate::sync::coordinator::SyncLanePorts;
use crate::sync::document_write::{
    DocumentCreateAck, DocumentCreatePlanExpectation, create_document_on_server,
};
use crate::sync::error::HttpStatusError;
use crate::sync::http::SyncHttpClient;
use crate::sync::mutations::{
    ContainerMutationContext, ContainerProjectionWire, projection_for_wrapping,
};
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::{
    SyncError, WriterKeyMap, confirm_signed_container, parse_signed_container_state,
};

use super::{
    MAX_SEED_CREATE_STALE_RETRIES, Seed409Class, classify_seed_create_409,
    fetch_container_projection_warming, fetch_container_projection_warming_into,
    warm_projection_signers, with_warmed_signers,
};
use crate::seed::SeedError;
use crate::seed::document_builder::{
    BuiltSeedDocument, SeededDocumentCreatePlan, build_seeded_document_create_plan,
};
use crate::seed::refusals_remote_helpers::{
    projection_leaf_container_id, projection_leaf_parent_id,
};

/// Target metadata for [`create_seeded_document_with_recovery`].
pub(in crate::seed) struct SeededDocCreateTarget<'a> {
    pub(in crate::seed) local_id: &'a str,
    pub(in crate::seed) document_id: &'a str,
    pub(in crate::seed) built: &'a BuiltSeedDocument,
    pub(in crate::seed) timestamp_iso: &'a str,
}

/// Outcome of [`create_seeded_document_with_recovery`].
pub(in crate::seed) enum SeededDocCreateOutcome {
    Created {
        ack: DocumentCreateAck,
        container_projection: Value,
    },
    AlreadyExists {
        container_projection: Value,
    },
    Purged {
        container_projection: Value,
    },
}

impl SeededDocCreateOutcome {
    #[must_use]
    pub(in crate::seed) const fn container_projection(&self) -> &Value {
        match self {
            Self::Created {
                container_projection,
                ..
            }
            | Self::AlreadyExists {
                container_projection,
            }
            | Self::Purged {
                container_projection,
            } => container_projection,
        }
    }
}

/// Crawls `parent_id`'s child lane after `409 { systemSlotTaken: true }`, finds
/// the concurrently created container carrying `system_slot`, fetches and
/// cryptographically verifies its projection (confirming `parent_id` and
/// `system_slot`), and returns `(adopted_container_id, writer_projection)`.
pub(in crate::seed) fn adopt_taken_system_slot<
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    held_citations: &mut HeldProjectionCitations,
    parent_id: &str,
    system_slot: &str,
    ctx: &ContainerMutationContext<'_>,
) -> Result<(String, Value), SeedError> {
    let outcome = crawl_container_parent_lane(
        storage,
        client,
        Some(parent_id),
        "seed-system-slot-adopt",
        ctx.now_iso,
    )?;
    if let Some(failure) = outcome.lane_failure {
        return Err(SeedError::Sync(SyncError::HttpStatus(Box::new(
            HttpStatusError {
                status: failure.status,
                code: failure.code,
                message: format!(
                    "failed to crawl child containers of {parent_id} during systemSlotTaken adoption (HTTP {}): {}",
                    failure.status, failure.error
                ),
                retry_after_ms: None,
                body: None,
            },
        ))));
    }
    let children = list_child_containers(storage, parent_id)?;
    let mut adopted_id = children
        .iter()
        .find(|child| child.system_slot.as_deref() == Some(system_slot))
        .map(|child| child.id.clone());
    if adopted_id.is_none() {
        for child in &children {
            if find_container_role_claim(storage, &child.id)?.as_deref() == Some(system_slot) {
                adopted_id = Some(child.id.clone());
                break;
            }
        }
    }
    let adopted_id = adopted_id.ok_or_else(|| {
        SeedError::Sync(SyncError::Protocol(format!(
            "server reported systemSlotTaken for {system_slot} under {parent_id}, but child lane crawl found no matching container"
        )))
    })?;
    let proj =
        fetch_container_projection_warming(storage, client, held_citations, &adopted_id, ctx)?
            .into_value();
    let leaf_state = proj
        .get("path")
        .and_then(Value::as_array)
        .and_then(|arr| arr.last())
        .and_then(|leaf| leaf.get("state"))
        .ok_or_else(|| {
            SeedError::VerificationFailed(format!(
                "adopted system-slot container {adopted_id} projection missing leaf state"
            ))
        })?;
    let signed = parse_signed_container_state(leaf_state).ok_or_else(|| {
        SeedError::VerificationFailed(format!(
            "adopted system-slot container {adopted_id} projection leaf state malformed"
        ))
    })?;
    if signed.identity.container_id != adopted_id
        || signed.identity.parent_id != Some(parent_id)
        || signed.identity.system_slot != Some(system_slot)
    {
        return Err(SeedError::VerificationFailed(format!(
            "adopted system-slot container {adopted_id} disagreed with verified parent {parent_id} or slot {system_slot}"
        )));
    }
    confirm_signed_container(storage, &signed, ctx.now_iso)?;
    Ok((adopted_id, proj))
}

/// Refetches a container's verified projection (warming newly enrolled pinned
/// device signers) after a `409` stale conflict, repairing stale ancestor KEKs
/// via [`projection_for_wrapping`] when `repair_ancestors` is set.
pub(in crate::seed) fn refresh_container_projection_after_stale<
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
>(
    lane: &mut SyncLanePorts<'_, '_, S, H, C, K, R>,
    container_id: &str,
    repair_ancestors: bool,
    ctx: &ContainerMutationContext<'_>,
    known_keks: &mut StringMap<Zeroizing<[u8; 32]>>,
    warmed_slot: &mut Option<WriterKeyMap>,
) -> Result<Value, SeedError> {
    let mut refreshed = fetch_container_projection_warming_into(
        lane.storage,
        lane.client,
        lane.held_citations,
        container_id,
        ctx,
        warmed_slot,
    )?
    .into_value();
    if repair_ancestors {
        let warmed_ctx = with_warmed_signers(ctx, warmed_slot.as_ref());
        if let Some(repaired) = projection_for_wrapping(
            lane,
            ContainerProjectionWire::from_wire(&refreshed),
            &warmed_ctx,
            known_keks,
        )? {
            refreshed = repaired;
        }
    }
    Ok(refreshed)
}

/// Builds a signed `POST /documents` plan for `target` in `container_proj`,
/// repairing stale folder KEKs on the path via [`projection_for_wrapping`] if
/// [`build_seeded_document_create_plan`] reports [`SyncError::ContainerKekRepairRequired`].
pub(in crate::seed) fn build_create_plan_with_kek_repair<
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
>(
    lane: &mut SyncLanePorts<'_, '_, S, H, C, K, R>,
    container_proj: &mut Value,
    target: &SeededDocCreateTarget<'_>,
    ctx: &ContainerMutationContext<'_>,
    known_keks: &mut StringMap<Zeroizing<[u8; 32]>>,
    warmed_slot: &mut Option<WriterKeyMap>,
) -> Result<SeededDocumentCreatePlan, SeedError> {
    match build_seeded_document_create_plan(
        lane.crypto,
        lane.rng,
        container_proj,
        target.document_id,
        target.built,
        ctx.author,
        target.timestamp_iso,
    ) {
        Ok(plan) => Ok(plan),
        Err(SeedError::Sync(SyncError::ContainerKekRepairRequired { .. })) => {
            warm_projection_signers(lane.storage, lane.client, container_proj, ctx, warmed_slot)?;
            let warmed_ctx = with_warmed_signers(ctx, warmed_slot.as_ref());
            if let Some(repaired) = projection_for_wrapping(
                lane,
                ContainerProjectionWire::from_wire(container_proj),
                &warmed_ctx,
                known_keks,
            )? {
                *container_proj = repaired;
                return build_seeded_document_create_plan(
                    lane.crypto,
                    lane.rng,
                    container_proj,
                    target.document_id,
                    target.built,
                    ctx.author,
                    target.timestamp_iso,
                );
            }
            let cid = projection_leaf_container_id(container_proj)
                .unwrap_or_default()
                .to_owned();
            Err(SeedError::Sync(SyncError::ContainerKekRepairRequired {
                container_id: cid,
            }))
        }
        Err(err) => Err(err),
    }
}

/// Builds and submits `POST /documents` for a seeded document, repairing stale
/// folder KEKs on demand and retrying bounded `409` stale-state conflicts after
/// refetching the target container's verified projection.
pub(in crate::seed) fn create_seeded_document_with_recovery<
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
>(
    lane: &mut SyncLanePorts<'_, '_, S, H, C, K, R>,
    container_id: &str,
    mut container_proj: Value,
    target: &SeededDocCreateTarget<'_>,
    ctx: &ContainerMutationContext<'_>,
    known_keks: &mut StringMap<Zeroizing<[u8; 32]>>,
    warmed_slot: &mut Option<WriterKeyMap>,
) -> Result<SeededDocCreateOutcome, SeedError> {
    for attempt in 0..=MAX_SEED_CREATE_STALE_RETRIES {
        let plan = build_create_plan_with_kek_repair(
            lane,
            &mut container_proj,
            target,
            ctx,
            known_keks,
            warmed_slot,
        )?;
        match create_document_on_server(
            lane.storage,
            lane.client,
            &plan.request,
            &DocumentCreatePlanExpectation {
                expected_document_id: &plan.document_id,
                expected_content_key_epoch: 1,
                expected_bundle_digest: &plan.bundle_digest,
                expected_event_hash: &plan.event_hash,
                expected_manifest_hash: &plan.manifest_hash,
                expected_target_hash: &plan.target_hash,
                expected_seed_update_id: plan.seed_update_id.as_deref(),
            },
            Some(("documents", target.local_id, &target.built.version_vector)),
        ) {
            Ok(ack) => {
                return Ok(SeededDocCreateOutcome::Created {
                    ack,
                    container_projection: container_proj,
                });
            }
            Err(SyncError::HttpStatus(http)) if http.status == 409 => {
                match classify_seed_create_409(&http, false) {
                    Seed409Class::StaleState {
                        ancestor_rekeys_required,
                    } if attempt < MAX_SEED_CREATE_STALE_RETRIES => {
                        container_proj = refresh_container_projection_after_stale(
                            lane,
                            container_id,
                            ancestor_rekeys_required,
                            ctx,
                            known_keks,
                            warmed_slot,
                        )?;
                    }
                    Seed409Class::StaleState { .. } | Seed409Class::Propagate => {
                        return Err(SeedError::Sync(SyncError::HttpStatus(http)));
                    }
                    Seed409Class::AlreadyExists | Seed409Class::SystemSlotTaken => {
                        return Ok(SeededDocCreateOutcome::AlreadyExists {
                            container_projection: container_proj,
                        });
                    }
                }
            }
            Err(SyncError::HttpStatus(http)) if http.status == 410 => {
                return Ok(SeededDocCreateOutcome::Purged {
                    container_projection: container_proj,
                });
            }
            Err(err) => return Err(SeedError::Sync(err)),
        }
    }
    unreachable!("loop always returns on the final attempt")
}

/// Recovers an existing container on `409 AlreadyExists` or
/// `409 { systemSlotTaken: true }` during [`crate::seed::container_metadata::create_or_fetch_named_container`].
pub(in crate::seed) fn recover_named_container_conflict<
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
>(
    lane: &mut SyncLanePorts<'_, '_, S, H, C, K, R>,
    expected_parent_id: Option<&str>,
    target: &crate::seed::container_metadata::NamedContainerTarget<'_>,
    system_slot_taken: bool,
    mutation_ctx: &ContainerMutationContext<'_>,
    known_keks: &mut StringMap<Zeroizing<[u8; 32]>>,
) -> Result<crate::seed::container_metadata::NamedContainerOutcome, SeedError> {
    use crate::seed::container_metadata::{
        NamedContainerOutcome, ensure_container_metadata_committed,
    };

    if system_slot_taken {
        let (Some(pid), Some(slot)) = (expected_parent_id, target.system_slot) else {
            return Err(SeedError::Sync(SyncError::protocol(
                "systemSlotTaken conflict without expected parent or systemSlot",
            )));
        };
        let (adopted_id, proj) = adopt_taken_system_slot(
            lane.storage,
            lane.client,
            lane.held_citations,
            pid,
            slot,
            mutation_ctx,
        )?;
        ensure_container_metadata_committed(
            lane,
            &adopted_id,
            &proj,
            target.display,
            mutation_ctx,
            known_keks,
        )?;
        return Ok(NamedContainerOutcome::ExistingInPlace(proj));
    }
    let proj = fetch_container_projection_warming(
        lane.storage,
        lane.client,
        lane.held_citations,
        target.container_id,
        mutation_ctx,
    )?
    .into_value();
    let parent_matches = projection_leaf_parent_id(&proj) == expected_parent_id;
    let actual_slot = proj
        .get("path")
        .and_then(Value::as_array)
        .and_then(|arr| arr.last())
        .and_then(|leaf| leaf.get("state"))
        .and_then(|s| s.get("systemSlot"))
        .and_then(Value::as_str);
    if !parent_matches || actual_slot != target.system_slot {
        return Ok(NamedContainerOutcome::MovedElsewhere(proj));
    }
    ensure_container_metadata_committed(
        lane,
        target.container_id,
        &proj,
        target.display,
        mutation_ctx,
        known_keks,
    )?;
    Ok(NamedContainerOutcome::ExistingInPlace(proj))
}
