//! Savepoint-atomic SQLite persistence for acknowledged container mutations,
//! compound container+metadata creates, and best-effort descendant recitations.

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, advance_access_manifest_checkpoint, get_access_manifest_checkpoint,
};
use tearleads_client::repos::container_attribution::{
    VerifiedAccessObjectKind, record_container_verified_attribution,
};
use tearleads_client::repos::containers::{ContainerRecord, get_container, upsert_container};
use tearleads_client::repos::listed_places::{SignedDirectAccess, record_signed_access_level};
use tearleads_client::repos::local_sync_notices::forget_folder_left_out;
use tearleads_client::repos::typed_places::save_signed_place;
use tearleads_client::repos::verified_manifests::{
    KEK_LEVEL_OBJECT_KIND, VerifiedAccessManifestBundle, write_verified_manifest_bundles,
};
use tearleads_client::repos::{RepoError, run_in_savepoint};

use super::super::SyncError;
use super::ack_verify::expected_targets_json;
use super::plan_helpers::sort_container_wraps_canonically;
use super::wire_types::{
    ContainerCreateWithMetadataAck, ContainerMutationAck, ContainerMutationPlanHead,
    ContainerReciteAck,
};
use crate::sync::crawl::places::places_parse::parse_state_direct_grants;
use crate::sync::crawl::signed_places::encode_readers_json;
use crate::sync::proj::projections_citations::{
    compute_access_manifest_bundle_digest, compute_container_kek_level_digest,
    to_served_access_manifest_bundle,
};
use crate::sync::provenance::access_records::{
    extract_access_event_from_bundle, extract_access_event_from_plan_head,
};

/// Atomically persists a batch of verified container mutation acknowledgements
/// (primary + carried descendant rekeys) inside one SQLite savepoint:
/// 1. Advances `access_manifest_checkpoints` monotonically.
/// 2. Persists verified manifest bundles and authored KEK-level citation rows.
/// 3. Upserts `containers` rows preserving local display metadata.
/// 4. Forgets that a key change left one of them out: it has the current keys now.
///
/// # Errors
/// Returns [`SyncError`] on rollback/equivocation or SQLite failure.
pub fn persist_acknowledged_container_mutations_atomically<S: StoragePort + ?Sized>(
    storage: &mut S,
    entries: &[(&ContainerMutationPlanHead, &ContainerMutationAck)],
    now_iso: &str,
) -> Result<(), SyncError> {
    let mut prepared_bundles = Vec::with_capacity(entries.len().saturating_mul(2));
    for &(plan, ack) in entries {
        prepared_bundles.push(build_verified_manifest_bundle_row(
            plan,
            &ack.bundle_digest,
            now_iso,
        )?);
        if let Some(kek_row) = build_verified_kek_level_row(plan, ack, now_iso)? {
            prepared_bundles.push(kek_row);
        }
    }
    run_in_savepoint(storage, "ack_container_mutations", |tx| {
        for &(plan, ack) in entries {
            forget_folder_left_out(tx, &plan.container_id)?;
            let epoch_i64 = i64::try_from(plan.epoch).map_err(|_| {
                RepoError::InvalidInput("container manifest epoch exceeds i64".to_owned())
            })?;
            let _ = advance_access_manifest_checkpoint(
                tx,
                &AccessManifestCheckpoint {
                    object_kind: "container".to_owned(),
                    organization_id: plan.organization_id.clone(),
                    object_id: plan.container_id.clone(),
                    epoch: epoch_i64,
                    manifest_hash: plan.manifest_hash.clone(),
                    updated_at: now_iso.to_owned(),
                },
            )?;
            let existing = get_container(tx, &plan.container_id)?;
            upsert_container(
                tx,
                &ContainerRecord {
                    id: plan.container_id.clone(),
                    organization_id: plan.organization_id.clone(),
                    parent_id: plan.parent_id.clone(),
                    metadata_document_id: Some(plan.metadata_document_id.clone()),
                    system_slot: plan.system_slot.clone(),
                    display_name: existing.as_ref().and_then(|c| c.display_name.clone()),
                    icon: existing.as_ref().and_then(|c| c.icon.clone()),
                    effective_access_level: existing.as_ref().map_or_else(
                        || plan.effective_access_level.clone(),
                        |c| c.effective_access_level.clone(),
                    ),
                    root_lane_member: existing
                        .as_ref()
                        .map_or(plan.parent_id.is_none(), |c| c.root_lane_member),
                    local_created_at: existing
                        .as_ref()
                        .map_or_else(|| now_iso.to_owned(), |c| c.local_created_at.clone()),
                    local_updated_at: now_iso.to_owned(),
                    server_created_at: Some(ack.created_at.clone()),
                    server_updated_at: Some(ack.updated_at.clone()),
                },
            )?;
            save_signed_place(
                tx,
                &plan.container_id,
                plan.parent_id.as_deref(),
                &encode_readers_json(&parse_state_direct_grants(&plan.state)),
            )?;
            if let Some(rec) = extract_access_event_from_plan_head(plan) {
                record_container_verified_attribution(tx, &[rec])?;
            }
        }
        write_verified_manifest_bundles(tx, &prepared_bundles, now_iso)?;
        Ok(())
    })?;
    Ok(())
}

/// Atomically persists a verified compound container + metadata-document create
/// (`POST /containers/with-metadata-document`) inside one SQLite savepoint.
///
/// # Errors
/// Returns [`SyncError`] on rollback/equivocation or SQLite failure.
pub fn persist_acknowledged_container_create_atomically<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_plan: &ContainerMutationPlanHead,
    metadata_bundle: &Value,
    ack: &ContainerCreateWithMetadataAck,
    now_iso: &str,
) -> Result<(), SyncError> {
    let mut bundles = vec![build_verified_manifest_bundle_row(
        container_plan,
        &ack.container.bundle_digest,
        now_iso,
    )?];
    if let Some(kek_row) = build_verified_kek_level_row(container_plan, &ack.container, now_iso)? {
        bundles.push(kek_row);
    }
    let meta_served = to_served_access_manifest_bundle(metadata_bundle)?;
    let meta_digest = compute_access_manifest_bundle_digest(&meta_served)?;
    if meta_digest != ack.metadata_document.bundle_digest {
        return Err(SyncError::Crypto(
            "Metadata document create response bundleDigest disagreed with authored bundle"
                .to_owned(),
        ));
    }
    let meta_json = serde_json::to_string(&meta_served).map_err(|err| {
        SyncError::Protocol(format!("failed to serialize metadata bundle: {err}"))
    })?;
    bundles.push(VerifiedAccessManifestBundle {
        manifest_hash: ack.metadata_document.manifest_hash.clone(),
        organization_id: container_plan.organization_id.clone(),
        object_kind: "document".to_owned(),
        object_id: ack.metadata_document.id.clone(),
        epoch: 1,
        bundle_json: meta_json,
        bundle_digest: meta_digest,
        verified_at: now_iso.to_owned(),
    });
    run_in_savepoint(storage, "ack_container_create", |tx| {
        let _ = advance_access_manifest_checkpoint(
            tx,
            &AccessManifestCheckpoint {
                object_kind: "container".to_owned(),
                organization_id: container_plan.organization_id.clone(),
                object_id: container_plan.container_id.clone(),
                epoch: 1,
                manifest_hash: container_plan.manifest_hash.clone(),
                updated_at: now_iso.to_owned(),
            },
        )?;
        let _ = advance_access_manifest_checkpoint(
            tx,
            &AccessManifestCheckpoint {
                object_kind: "document".to_owned(),
                organization_id: container_plan.organization_id.clone(),
                object_id: ack.metadata_document.id.clone(),
                epoch: 1,
                manifest_hash: ack.metadata_document.manifest_hash.clone(),
                updated_at: now_iso.to_owned(),
            },
        )?;
        let existing = get_container(tx, &container_plan.container_id)?;
        upsert_container(
            tx,
            &ContainerRecord {
                id: container_plan.container_id.clone(),
                organization_id: container_plan.organization_id.clone(),
                parent_id: container_plan.parent_id.clone(),
                metadata_document_id: Some(container_plan.metadata_document_id.clone()),
                system_slot: container_plan.system_slot.clone(),
                display_name: existing.as_ref().and_then(|c| c.display_name.clone()),
                icon: existing.as_ref().and_then(|c| c.icon.clone()),
                effective_access_level: container_plan.effective_access_level.clone(),
                root_lane_member: container_plan.parent_id.is_none(),
                local_created_at: existing
                    .as_ref()
                    .map_or_else(|| now_iso.to_owned(), |c| c.local_created_at.clone()),
                local_updated_at: now_iso.to_owned(),
                server_created_at: Some(ack.container.created_at.clone()),
                server_updated_at: Some(ack.container.updated_at.clone()),
            },
        )?;
        save_signed_place(
            tx,
            &container_plan.container_id,
            container_plan.parent_id.as_deref(),
            &encode_readers_json(&parse_state_direct_grants(&container_plan.state)),
        )?;
        record_signed_access_level(
            tx,
            &container_plan.container_id,
            &container_plan.effective_access_level,
            SignedDirectAccess::Unknown,
        )?;
        let mut attr_records = Vec::with_capacity(2);
        if let Some(rec) = extract_access_event_from_plan_head(container_plan) {
            attr_records.push(rec);
        }
        if let Some(rec) =
            extract_access_event_from_bundle(metadata_bundle, VerifiedAccessObjectKind::Document)
        {
            attr_records.push(rec);
        }
        record_container_verified_attribution(tx, &attr_records)?;
        write_verified_manifest_bundles(tx, &bundles, now_iso)?;
        Ok(())
    })?;
    Ok(())
}

/// Atomically advances a recited container's checkpoint and verified bundle ONLY
/// if every expected path checkpoint still equals its pinned `(epoch, manifest_hash)`.
/// Returns `Ok(false)` on a benign concurrent local pin advance without error.
///
/// # Errors
/// Returns [`SyncError`] on rollback/equivocation or SQLite failure.
pub fn persist_acknowledged_container_recite_atomically<S: StoragePort + ?Sized>(
    storage: &mut S,
    plan: &ContainerMutationPlanHead,
    ack: &ContainerReciteAck,
    expected_path_pins: &[(&str, &str, u64, &str)],
    now_iso: &str,
) -> Result<bool, SyncError> {
    let bundle_row = build_verified_manifest_bundle_row(plan, &ack.bundle_digest, now_iso)?;
    let epoch_i64 =
        i64::try_from(plan.epoch).map_err(|_| SyncError::protocol("recite epoch exceeds i64"))?;
    let checked_pins: Vec<(&str, &str, i64, &str)> = expected_path_pins
        .iter()
        .map(|&(org_id, ctr_id, exp_epoch, exp_hash)| {
            let exp_i64 = i64::try_from(exp_epoch)
                .map_err(|_| SyncError::protocol("expected recite pin epoch exceeds i64"))?;
            Ok((org_id, ctr_id, exp_i64, exp_hash))
        })
        .collect::<Result<Vec<_>, SyncError>>()?;
    let advanced = run_in_savepoint(storage, "ack_container_recite", |tx| {
        for &(org_id, ctr_id, exp_i64, exp_hash) in &checked_pins {
            let pinned = get_access_manifest_checkpoint(tx, "container", org_id, ctr_id)?;
            if pinned.is_none_or(|cp| cp.epoch != exp_i64 || cp.manifest_hash != exp_hash) {
                return Ok(false);
            }
        }
        let _ = advance_access_manifest_checkpoint(
            tx,
            &AccessManifestCheckpoint {
                object_kind: "container".to_owned(),
                organization_id: plan.organization_id.clone(),
                object_id: plan.container_id.clone(),
                epoch: epoch_i64,
                manifest_hash: plan.manifest_hash.clone(),
                updated_at: now_iso.to_owned(),
            },
        )?;
        write_verified_manifest_bundles(tx, &[bundle_row], now_iso)?;
        if let Some(rec) = extract_access_event_from_plan_head(plan) {
            record_container_verified_attribution(tx, &[rec])?;
        }
        save_signed_place(
            tx,
            &plan.container_id,
            plan.parent_id.as_deref(),
            &encode_readers_json(&parse_state_direct_grants(&plan.state)),
        )?;
        Ok(true)
    })?;
    Ok(advanced)
}

pub(super) fn served_bundle_from_plan_head(
    plan: &ContainerMutationPlanHead,
) -> Result<Value, SyncError> {
    let full = crate::json_obj! {
        "event": crate::json_obj! {
            "body": &plan.body,
            "event": &plan.event,
            "eventHash": &plan.event_hash,
        },
        "manifest": &plan.manifest,
        "manifestHash": &plan.manifest_hash,
        "state": &plan.state,
    };
    to_served_access_manifest_bundle(&full)
}

fn build_verified_manifest_bundle_row(
    plan: &ContainerMutationPlanHead,
    ack_bundle_digest: &str,
    now_iso: &str,
) -> Result<VerifiedAccessManifestBundle, SyncError> {
    let served = served_bundle_from_plan_head(plan)?;
    let local_digest = compute_access_manifest_bundle_digest(&served)?;
    if local_digest != ack_bundle_digest {
        return Err(SyncError::Crypto(
            "Container mutation response bundleDigest disagreed with locally authored bundle"
                .to_owned(),
        ));
    }
    let epoch_i64 =
        i64::try_from(plan.epoch).map_err(|_| SyncError::protocol("manifest epoch exceeds i64"))?;
    let bundle_json = serde_json::to_string(&served)
        .map_err(|err| SyncError::Protocol(format!("failed to serialize served bundle: {err}")))?;
    Ok(VerifiedAccessManifestBundle {
        manifest_hash: plan.manifest_hash.clone(),
        organization_id: plan.organization_id.clone(),
        object_kind: "container".to_owned(),
        object_id: plan.container_id.clone(),
        epoch: epoch_i64,
        bundle_json,
        bundle_digest: local_digest,
        verified_at: now_iso.to_owned(),
    })
}

fn build_verified_kek_level_row(
    plan: &ContainerMutationPlanHead,
    ack: &ContainerMutationAck,
    now_iso: &str,
) -> Result<Option<VerifiedAccessManifestBundle>, SyncError> {
    let Some(key_epoch) = plan.key_epoch.as_ref() else {
        return Ok(None);
    };
    let keyring_val = match ack.container_kek.keyring_hash {
        None => Value::Null,
        Some(_) => plan
            .keyring
            .clone()
            .or_else(|| plan.previous_keyring.clone())
            .unwrap_or(Value::Null),
    };
    let targets = expected_targets_json(&plan.wraps)?;
    let mut sorted_wraps = plan.wraps.clone();
    sort_container_wraps_canonically(&mut sorted_wraps);
    // Digest-only KEK-level citation cache row (matches `persistVerifiedContainerMutation`
    // in TS): full container manifest history lives in the `"container"` verified-manifest
    // rows persisted alongside this row, so `containerManifestHistory` is intentionally empty.
    let level = crate::json_obj! {
        "containerId": &plan.container_id,
        "accessManifestHash": &plan.manifest_hash,
        "containerKeyEpochId": &ack.container_kek.container_key_epoch_id,
        "containerKeyEpoch": ack.container_kek.container_key_epoch,
        "keyring": keyring_val,
        "keyEpoch": key_epoch,
        "keyEpochHash": &ack.container_kek.key_epoch_hash,
        "keyTargetHash": &ack.container_kek.key_target_hash,
        "parentContainerKeyEpochId": &ack.container_kek.parent_container_key_epoch_id,
        "containerManifestHistory": crate::json_arr![],
        "recipientTargets": targets,
        "wraps": sorted_wraps,
    };
    let digest = compute_container_kek_level_digest(&level)?;
    let epoch_i64 =
        i64::try_from(plan.epoch).map_err(|_| SyncError::protocol("manifest epoch exceeds i64"))?;
    let level_json = serde_json::to_string(&level)
        .map_err(|err| SyncError::Protocol(format!("failed to serialize KEK level: {err}")))?;
    Ok(Some(VerifiedAccessManifestBundle {
        manifest_hash: format!("kek:{}:{}", plan.container_id, plan.manifest_hash),
        organization_id: plan.organization_id.clone(),
        object_kind: KEK_LEVEL_OBJECT_KIND.to_owned(),
        object_id: plan.container_id.clone(),
        epoch: epoch_i64,
        bundle_json: level_json,
        bundle_digest: digest,
        verified_at: now_iso.to_owned(),
    }))
}

#[cfg(test)]
#[path = "ack_persist_tests.rs"]
mod tests;
