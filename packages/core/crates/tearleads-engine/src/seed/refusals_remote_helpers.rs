//! Idempotent container/note/grant helpers for remote sync-refusal seeding.

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::containers::{get_container, list_child_containers};
use tearleads_client::repos::documents::{
    DocumentRecord, DocumentSyncFailure, get_document, replace_document_container_links,
    upsert_document,
};
use tearleads_client::repos::history::{DocumentHistoryCheckpoint, save_history_checkpoint_cas};
use tearleads_client::repos::{RepoError, run_in_savepoint};
use zeroize::Zeroizing;

use crate::crdt::encode_base64;
use crate::materializer::{DocumentMaterializationInput, materialize_document_projections};
use crate::sync::SyncError;
use crate::sync::coordinator::SyncLanePorts;
use crate::sync::document_write::{DocumentCreatePlanExpectation, create_document_on_server};
use crate::sync::http::SyncHttpClient;
use crate::sync::mutations::{ContainerMutationContext, fetch_single_container_projection};
use crate::sync::projections_wire::HeldProjectionCitations;

use super::SeedError;
use super::container_metadata::{
    ContainerDisplayTarget, NamedContainerOutcome, NamedContainerTarget,
    create_or_fetch_named_container, ensure_container_metadata_committed, unique_child_folder_name,
};
use super::deterministic::{
    SYNC_REFUSALS_NAMESPACE, TRASH_CONTAINER_ICON, TRASH_CONTAINER_NAME,
    derive_organization_trash_system_slot, derive_seed_local_id, derive_stable_document_id,
};
use super::document_builder::{
    SeedDocumentBuildInput, build_seeded_document_create_plan, build_seeded_loro_document,
};
use super::document_online_recovery::{
    FoundingContentCheck, OnlineDocRecoveryTarget, recover_409_online_document,
};
use super::documents::SeedDocument;

pub(super) fn find_trash_container_id<S: StoragePort + ?Sized>(
    storage: &mut S,
    root_id: &str,
    organization_id: &str,
) -> Result<String, SeedError> {
    let expected_slot = derive_organization_trash_system_slot(organization_id);
    let children = list_child_containers(storage, root_id)?;
    children
        .iter()
        .find(|c| {
            c.organization_id == organization_id
                && c.system_slot.as_deref() == Some(expected_slot.as_str())
                && c.display_name.as_deref() == Some(TRASH_CONTAINER_NAME)
                && c.icon.as_deref().is_none_or(|i| i == TRASH_CONTAINER_ICON)
        })
        .map(|c| c.id.clone())
        .ok_or_else(|| {
            SeedError::InvalidSpec(
                "Could not find the personal organization's Trash folder.".to_owned(),
            )
        })
}

/// Ensures a deterministic remote refusal folder exists: reuses any existing
/// local container (or recovers from a `409` conflict on a fresh DB) by
/// fetching and cryptographically verifying its writer projection rather than
/// unconditionally re-posting `/containers/with-metadata-document`.
#[allow(clippy::too_many_arguments)]
pub(super) fn ensure_remote_refusal_folder<S, H, K, C, R>(
    storage: &mut S,
    sync_client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held_citations: &mut HeldProjectionCitations,
    parent_projection: &Value,
    folder_id: &str,
    desired_name: &str,
    allow_moved_on_409: bool,
    mutation_ctx: &ContainerMutationContext<'_>,
    known_keks: &mut tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
) -> Result<Value, SeedError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let display_name = if let Some(parent_id) = projection_leaf_container_id(parent_projection) {
        unique_child_folder_name(storage, parent_id, desired_name)?
    } else {
        desired_name.to_owned()
    };
    let mut lane = SyncLanePorts::new(storage, sync_client, crypto, rng, held_citations);
    if let Some(existing) = get_container(lane.storage, folder_id)? {
        let proj = fetch_single_container_projection(
            lane.storage,
            lane.client,
            lane.held_citations,
            folder_id,
            mutation_ctx,
        )?;
        let target_name = existing.display_name.as_deref().unwrap_or(&display_name);
        ensure_container_metadata_committed(
            &mut lane,
            folder_id,
            &proj,
            ContainerDisplayTarget {
                display_name: target_name,
                icon: None,
            },
            mutation_ctx,
            known_keks,
        )?;
        return Ok(proj);
    }
    let proj = match create_or_fetch_named_container(
        &mut lane,
        parent_projection.clone(),
        &NamedContainerTarget {
            container_id: folder_id,
            system_slot: None,
            display: ContainerDisplayTarget {
                display_name: &display_name,
                icon: None,
            },
        },
        mutation_ctx,
        known_keks,
    )? {
        NamedContainerOutcome::Created(p) | NamedContainerOutcome::ExistingInPlace(p) => p,
        NamedContainerOutcome::MovedElsewhere(p) if allow_moved_on_409 => p,
        NamedContainerOutcome::MovedElsewhere(_) => {
            return Err(SeedError::InvalidSpec(format!(
                "existing refusal folder {folder_id} ({desired_name}) was moved out of its expected parent"
            )));
        }
    };
    Ok(proj)
}

pub(super) fn projection_leaf_parent_id(projection: &Value) -> Option<&str> {
    projection
        .get("path")
        .and_then(Value::as_array)
        .and_then(|p| p.last())
        .and_then(|b| b.get("state"))
        .and_then(|s| s.get("parentContainerId"))
        .and_then(Value::as_str)
}

pub(super) fn has_direct_user_read_grant(projection: &Value, user_id: &str) -> bool {
    projection
        .get("path")
        .and_then(Value::as_array)
        .and_then(|p| p.last())
        .and_then(|b| b.get("state"))
        .and_then(|s| s.get("directGrants"))
        .and_then(Value::as_array)
        .is_some_and(|grants| {
            grants.iter().any(|g| {
                g.get("subjectType").and_then(Value::as_str) == Some("user")
                    && g.get("subjectId").and_then(Value::as_str) == Some(user_id)
                    && matches!(
                        g.get("accessLevel").and_then(Value::as_str),
                        Some("read" | "write" | "admin")
                    )
            })
        })
}

fn projection_leaf_container_id(projection: &Value) -> Option<&str> {
    projection
        .get("path")
        .and_then(Value::as_array)
        .and_then(|p| p.last())
        .and_then(|b| b.get("state"))
        .and_then(|s| s.get("containerId"))
        .and_then(Value::as_str)
}

#[allow(clippy::too_many_arguments)]
pub(super) fn ensure_remote_refusal_note<S, H, K, C, R>(
    storage: &mut S,
    sync_client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held_citations: &mut HeldProjectionCitations,
    container_projection: &Value,
    key: &str,
    text: &str,
    root_id: &str,
    signing_private_key: &[u8],
    mutation_ctx: &ContainerMutationContext<'_>,
    known_keks: &mut tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
    ts: &str,
) -> Result<String, SeedError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let local_id = derive_seed_local_id(
        signing_private_key,
        SYNC_REFUSALS_NAMESPACE,
        &format!("{root_id}/note/{key}"),
    )?;
    let document_id = derive_stable_document_id(&local_id);
    if get_document(storage, "documents", &local_id)?
        .and_then(|d| d.document_id)
        .is_some()
    {
        return Ok(document_id);
    }
    let doc_spec = SeedDocument {
        id: None,
        key: format!("refusal-note/{key}"),
        kind: "note".to_owned(),
        text: Some(text.to_owned()),
        fields: None,
        rows: None,
        row_ids: Vec::new(),
        attachments: Vec::new(),
        favorite: false,
        relative_dates: None,
    };
    let built = build_seeded_loro_document(&SeedDocumentBuildInput {
        local_id: &local_id,
        document: &doc_spec,
        attachments: &[],
        seed_tag: None,
        signing_private_key,
        writer_user_id: &mutation_ctx.author.signer_user_id,
        timestamp_iso: ts,
        runtime_peer_seed: None,
        strict_validation: true,
    })?;
    let plan = build_seeded_document_create_plan(
        crypto,
        rng,
        container_projection,
        &document_id,
        &built,
        mutation_ctx.author,
        ts,
    )?;
    match create_document_on_server(
        storage,
        sync_client,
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
        Some(("documents", &local_id, &built.version_vector)),
    ) {
        Ok(ack) => {
            persist_remote_refusal_note(
                storage,
                &local_id,
                &ack.id,
                &ack.manifest_hash,
                ack.seed_commit_lsn.as_deref(),
                projection_leaf_container_id(container_projection),
                mutation_ctx.author.organization_id.as_str(),
                &built,
                ts,
            )?;
            Ok(document_id)
        }
        Err(SyncError::HttpStatus(http)) if http.status == 409 => {
            let fallback_ctr =
                projection_leaf_container_id(container_projection).unwrap_or(root_id);
            let title_prefix = text.lines().next().unwrap_or("");
            let founding_check = FoundingContentCheck::RefusalNote {
                expected_title_prefix: title_prefix,
            };
            let mut lane = SyncLanePorts::new(storage, sync_client, crypto, rng, held_citations);
            let _ = recover_409_online_document(
                &mut lane,
                &OnlineDocRecoveryTarget {
                    local_id: &local_id,
                    document_id: &document_id,
                    fallback_container_id: fallback_ctr,
                    container_projection: Some(container_projection),
                    organization_id: mutation_ctx.author.organization_id.as_str(),
                },
                &founding_check,
                mutation_ctx,
                known_keks,
                ts,
            )?;
            Ok(document_id)
        }
        Err(SyncError::HttpStatus(http)) if http.status == 410 => Ok(document_id),
        Err(err) => Err(SeedError::Sync(err)),
    }
}

#[allow(clippy::too_many_arguments)]
fn persist_remote_refusal_note<S: StoragePort + ?Sized>(
    storage: &mut S,
    local_id: &str,
    document_id: &str,
    manifest_hash: &str,
    seed_commit_lsn: Option<&str>,
    container_id: Option<&str>,
    organization_id: &str,
    built: &super::document_builder::BuiltSeedDocument,
    ts: &str,
) -> Result<(), SeedError> {
    let snapshot_b64 = encode_base64(&built.snapshot);
    run_in_savepoint(storage, "seed_refusal_note_persist", |tx| {
        upsert_document(
            tx,
            &DocumentRecord {
                app_kind: "documents".to_owned(),
                local_id: local_id.to_owned(),
                document_id: Some(document_id.to_owned()),
                access_epoch: 1,
                access_state_hash: Some(manifest_hash.to_owned()),
                effective_access_level: "admin".to_owned(),
                last_commit_lsn: seed_commit_lsn.map(str::to_owned),
                pending_base_version: Some(built.version_vector.clone()),
                pull_continuation: None,
                peer_salt: None,
                committed_version: Some(built.version_vector.clone()),
                recovery_generation: 0,
                recovery_document_id: None,
                snapshot_end_version: built.version_vector.clone(),
                restored_from_backup: false,
                sync_failure: DocumentSyncFailure::None,
                updated_at: ts.to_owned(),
            },
        )?;
        let saved = save_history_checkpoint_cas(
            tx,
            &DocumentHistoryCheckpoint {
                app_kind: "documents".to_owned(),
                local_id: local_id.to_owned(),
                snapshot: snapshot_b64,
                end_version_vector: built.version_vector.clone(),
                revision: format!("remote-refusal-{document_id}"),
                updated_at: ts.to_owned(),
            },
            None,
        )?;
        if !saved {
            return Err(RepoError::Conflict(format!(
                "history checkpoint CAS conflict persisting remote refusal note {local_id}"
            )));
        }
        if let Some(cid) = container_id {
            replace_document_container_links(tx, document_id, &[cid], ts)?;
        }
        let _ = materialize_document_projections(
            tx,
            &built.doc,
            &DocumentMaterializationInput {
                local_id,
                document_id: Some(document_id),
                container_id,
                organization_id: Some(organization_id),
                icon: None,
                updated_at: ts,
            },
        )?;
        Ok(())
    })?;
    Ok(())
}
