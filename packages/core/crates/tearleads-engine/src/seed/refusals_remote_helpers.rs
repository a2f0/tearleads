//! Idempotent container/note/grant helpers for remote sync-refusal seeding.

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::containers::{get_container, list_child_containers};
use tearleads_client::repos::documents::get_document;
use zeroize::Zeroizing;

use crate::sync::coordinator::SyncLanePorts;
use crate::sync::http::SyncHttpClient;
use crate::sync::mutations::ContainerMutationContext;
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
use super::document_builder::{SeedDocumentBuildInput, build_seeded_loro_document};
use super::document_online_recovery::{
    FoundingContentCheck, OnlineDocRecoveryTarget, recover_409_online_document,
};
use super::documents::SeedDocument;
use super::resilience::{
    SeededDocCreateOutcome, SeededDocCreateTarget, create_seeded_document_with_recovery,
    fetch_container_projection_warming,
};
use super::runner_online_docs::{PersistOnlineSeedDoc, persist_online_seeded_document};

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
        let proj = fetch_container_projection_warming(
            lane.storage,
            lane.client,
            lane.held_citations,
            folder_id,
            mutation_ctx,
        )?
        .into_value();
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
    let mut parent_proj = parent_projection.clone();
    let proj = match create_or_fetch_named_container(
        &mut lane,
        &mut parent_proj,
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

pub(super) fn projection_leaf_container_id(projection: &Value) -> Option<&str> {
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
    let container_id = projection_leaf_container_id(container_projection).unwrap_or(root_id);
    let mut lane = SyncLanePorts::new(storage, sync_client, crypto, rng, held_citations);
    match create_seeded_document_with_recovery(
        &mut lane,
        container_id,
        container_projection.clone(),
        &SeededDocCreateTarget {
            local_id: &local_id,
            document_id: &document_id,
            built: &built,
            timestamp_iso: ts,
        },
        mutation_ctx,
        known_keks,
    )? {
        SeededDocCreateOutcome::Created {
            ack,
            container_projection: current_proj,
        } => {
            persist_online_seeded_document(
                lane.storage,
                &built,
                &PersistOnlineSeedDoc {
                    local_id: &local_id,
                    document_id: &ack.id,
                    manifest_hash: &ack.manifest_hash,
                    seed_commit_lsn: ack.seed_commit_lsn.as_deref(),
                    container_id: projection_leaf_container_id(&current_proj),
                    organization_id: mutation_ctx.author.organization_id.as_str(),
                    revision_prefix: "remote-refusal",
                },
                ts,
            )?;
            Ok(document_id)
        }
        SeededDocCreateOutcome::AlreadyExists {
            container_projection: current_proj,
        } => {
            let fallback_ctr = projection_leaf_container_id(&current_proj).unwrap_or(root_id);
            let title_prefix = text.lines().next().unwrap_or("");
            let founding_check = FoundingContentCheck::RefusalNote {
                expected_title_prefix: title_prefix,
            };
            let _ = recover_409_online_document(
                &mut lane,
                &OnlineDocRecoveryTarget {
                    local_id: &local_id,
                    document_id: &document_id,
                    fallback_container_id: fallback_ctr,
                    container_projection: Some(&current_proj),
                    organization_id: mutation_ctx.author.organization_id.as_str(),
                },
                &founding_check,
                mutation_ctx,
                known_keks,
                ts,
            )?;
            Ok(document_id)
        }
        SeededDocCreateOutcome::Purged { .. } => Ok(document_id),
    }
}
