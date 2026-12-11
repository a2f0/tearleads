//! Online container metadata document display-name and icon commitment
//! (`POST /documents/{metadataDocumentId}/sync`), including idempotent retry
//! via `push_queued_document_updates_with_heal` when an existing or `409`
//! container is still missing its committed display name or icon.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Value, json};
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::containers::{get_container, list_child_containers, upsert_container};
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, PartialVersionRange, append_history_updates,
    list_queued_history_updates,
};
use zeroize::Zeroizing;

use crate::crdt::{
    EngineCrdtError, create_document, encode_base64, export_all_updates, get_import_blob_metadata,
};
use crate::sync::SyncError;
use crate::sync::document_push::{
    DocumentPushOutcome, DocumentPushRequest, push_queued_document_updates, random_uuid_v4,
};
use crate::sync::document_stale_heal::push_queued_document_updates_with_heal;
use crate::sync::document_sync_wire::DocumentPullFrontier;
use crate::sync::http::SyncHttpClient;
use crate::sync::mutations::{
    ContainerMutationAuthor, ContainerMutationContext, CreatedContainerResult, create_container,
};
use crate::sync::projections::query_document_writer_projections;
use crate::sync::projections_wire::{DecodedDocumentProjectionItem, HeldProjectionCitations};

use super::SeedError;
use super::deterministic::unique_folder_name;
use super::refusals_remote_helpers::fetch_verified_container_projection;

/// Local `app_kind` used for container metadata Loro documents.
pub(super) const CONTAINER_METADATA_APP_KIND: &str = "container-metadata";

/// Computes a sibling-disambiguated display name under `parent_id` using
/// existing local child container names (`unique_folder_name`).
pub(super) fn unique_child_folder_name<S: StoragePort + ?Sized>(
    storage: &mut S,
    parent_id: &str,
    desired_name: &str,
) -> Result<String, SeedError> {
    let siblings = list_child_containers(storage, parent_id)?;
    let sibling_names: BTreeSet<String> = siblings
        .iter()
        .filter_map(|c| c.display_name.clone())
        .collect();
    Ok(unique_folder_name(desired_name, &sibling_names))
}

fn queue_container_metadata_update<S, R>(
    storage: &mut S,
    rng: &mut R,
    container_id: &str,
    display_name: &str,
    icon: Option<&str>,
    now_iso: &str,
) -> Result<String, SeedError>
where
    S: StoragePort + ?Sized,
    R: RngPort + ?Sized,
{
    let mut peer_seed = [0_u8; 32];
    rng.fill_bytes(&mut peer_seed)
        .map_err(|err| SeedError::Sync(err.into()))?;
    let doc = create_document(&peer_seed)?;
    let map = doc.get_map("container");
    map.insert("name", display_name)
        .map_err(EngineCrdtError::from)?;
    if let Some(icon_slug) = icon {
        map.insert("icon", icon_slug)
            .map_err(EngineCrdtError::from)?;
    }
    doc.commit();

    let update_bytes = export_all_updates(&doc)?;
    let meta = get_import_blob_metadata(&update_bytes)?;
    let update_id = random_uuid_v4(rng)?;
    let end_vv = meta.partial_end_version_vector.clone();
    let history_row = DocumentHistoryUpdate {
        id: format!("local:{update_id}"),
        app_kind: CONTAINER_METADATA_APP_KIND.to_owned(),
        local_id: container_id.to_owned(),
        update_data: encode_base64(&update_bytes),
        created_at: now_iso.to_owned(),
        state: HistoryUpdateState::QueuedLocal {
            update_id,
            partial: Some(PartialVersionRange {
                start_version_vector: meta.partial_start_version_vector,
                end_version_vector: meta.partial_end_version_vector,
            }),
            rekey_count: 0,
        },
    };
    append_history_updates(storage, &[history_row])?;
    Ok(end_vv)
}

fn persist_committed_container_display<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
    display_name: &str,
    icon: Option<&str>,
    now_iso: &str,
) -> Result<(), SeedError> {
    if let Some(mut ctr) = get_container(storage, container_id)? {
        ctr.display_name = Some(display_name.to_owned());
        if icon.is_some() {
            ctr.icon = icon.map(str::to_owned);
        }
        now_iso.clone_into(&mut ctr.local_updated_at);
        upsert_container(storage, &ctr)?;
    }
    Ok(())
}

/// Encrypts, signs, and pushes the initial container metadata Loro update
/// (`container["name"]` and optional `container["icon"]`) to
/// `POST /documents/{metadataDocumentId}/sync`, then updates the local SQLite
/// `containers` row with the committed `display_name` and `icon`.
#[allow(clippy::too_many_arguments)]
pub(super) fn push_container_metadata_display_name<S, H, K, C, R>(
    storage: &mut S,
    sync_client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    author: &ContainerMutationAuthor,
    created: &CreatedContainerResult,
    display_name: &str,
    icon: Option<&str>,
    now_iso: &str,
) -> Result<(), SeedError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let container_id = &created.ack.container.container_id;
    let end_vv =
        queue_container_metadata_update(storage, rng, container_id, display_name, icon, now_iso)?;
    let (path_refs, dep_hashes) = extract_container_path_refs(&created.writer_projection)?;
    let frontier = DocumentPullFrontier {
        document_id: created.ack.metadata_document.id.clone(),
        content_key_epoch: created.ack.metadata_document.content_key_epoch,
        expected_link_set_manifest_hash: created.ack.metadata_document.manifest_hash.clone(),
        expected_target_hash: created.ack.metadata_document.target_hash.clone(),
        local_version_vector: Some(end_vv),
        max_page_updates: None,
        min_lsn: None,
        processed_through_update_id: None,
        pull_cursor: None,
    };
    let auth_path_refs = Value::Array(vec![Value::Array(path_refs)]);
    let outcome = push_queued_document_updates(
        storage,
        sync_client,
        crypto,
        rng,
        &DocumentPushRequest {
            app_kind: CONTAINER_METADATA_APP_KIND,
            local_id: container_id,
            organization_id: &author.organization_id,
            frontier: &frontier,
            current_dek: created.metadata_document_dek.clone(),
            authorizing_container_path_refs: &auth_path_refs,
            dependency_manifest_hashes: &dep_hashes,
            writer_user_id: &author.signer_user_id,
            writer_device_id: &author.signer_device_id,
            writer_public_key: &author.signer_public_key,
            writer_secret_key: author.signer_secret_key.clone(),
            content_key_bundle: None,
            rekey_only_pass_count: 0,
            now_iso,
        },
    )?;
    match outcome {
        DocumentPushOutcome::Synced { settled_count, .. } if settled_count >= 1 => {
            persist_committed_container_display(storage, container_id, display_name, icon, now_iso)
        }
        other => Err(SeedError::Sync(SyncError::Protocol(format!(
            "failed to commit container metadata display name for {container_id}: {other:?}"
        )))),
    }
}

/// Retries committing a container's display name (and optional icon) when an
/// existing local row (or `409`-recovered container) is still unnamed, missing
/// its icon, or has an unsettled queued `"container-metadata"` update from a
/// prior failed push. Performs zero network requests once committed.
#[allow(clippy::too_many_arguments)]
pub(super) fn ensure_container_metadata_committed<S, H, K, C, R>(
    storage: &mut S,
    sync_client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held_citations: &mut HeldProjectionCitations,
    container_id: &str,
    writer_projection: &Value,
    display_name: &str,
    icon: Option<&str>,
    mutation_ctx: &ContainerMutationContext<'_>,
    known_keks: &mut BTreeMap<String, Zeroizing<[u8; 32]>>,
) -> Result<(), SeedError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let existing = get_container(storage, container_id)?;
    let queued = list_queued_history_updates(storage, CONTAINER_METADATA_APP_KIND, container_id)?;
    let name_missing = existing.as_ref().is_none_or(|c| c.display_name.is_none());
    let icon_missing = icon.is_some() && existing.as_ref().is_none_or(|c| c.icon.is_none());
    if !name_missing && !icon_missing && queued.is_empty() {
        return Ok(());
    }
    let metadata_doc_id = extract_metadata_document_id(writer_projection, existing.as_ref())?;
    let doc_projection =
        fetch_metadata_document_projection(sync_client, &metadata_doc_id, held_citations)?;
    let local_vv = if let Some(first) = queued.last() {
        queued_end_version_vector(first)
    } else {
        Some(queue_container_metadata_update(
            storage,
            rng,
            container_id,
            display_name,
            icon,
            mutation_ctx.now_iso,
        )?)
    };
    let base_frontier = DocumentPullFrontier {
        document_id: metadata_doc_id.clone(),
        content_key_epoch: 1,
        expected_link_set_manifest_hash: String::new(),
        expected_target_hash: String::new(),
        local_version_vector: local_vv,
        max_page_updates: None,
        min_lsn: None,
        processed_through_update_id: None,
        pull_cursor: None,
    };
    let pushed = push_queued_document_updates_with_heal(
        storage,
        sync_client,
        crypto,
        rng,
        held_citations,
        CONTAINER_METADATA_APP_KIND,
        container_id,
        &metadata_doc_id,
        doc_projection,
        &base_frontier,
        0,
        mutation_ctx,
        known_keks,
    )?;
    match pushed.outcome {
        DocumentPushOutcome::Synced { settled_count, .. } if settled_count >= 1 => {
            persist_committed_container_display(
                storage,
                container_id,
                display_name,
                icon,
                mutation_ctx.now_iso,
            )
        }
        other => Err(SeedError::Sync(SyncError::Protocol(format!(
            "failed to retry container metadata display name for {container_id}: {other:?}"
        )))),
    }
}

/// Creates an online container via `sync::mutations::create_container` and
/// immediately commits its display name (and optional icon) to its metadata
/// document via [`push_container_metadata_display_name`]. Falls back to a
/// cryptographically verified projection fetch and metadata commit retry on HTTP `409`.
///
/// Returns `(writer_projection, newly_created)`.
#[allow(clippy::too_many_arguments)]
pub(super) fn create_or_fetch_named_container<S, H, K, C, R>(
    storage: &mut S,
    sync_client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held_citations: &mut HeldProjectionCitations,
    parent_projection: Value,
    container_id: &str,
    system_slot: Option<&str>,
    display_name: &str,
    icon: Option<&str>,
    mutation_ctx: &ContainerMutationContext<'_>,
    known_keks: &mut BTreeMap<String, Zeroizing<[u8; 32]>>,
) -> Result<(Value, bool), SeedError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    match create_container(
        storage,
        sync_client,
        crypto,
        rng,
        held_citations,
        parent_projection,
        Some(container_id),
        None,
        system_slot,
        &[],
        mutation_ctx,
        known_keks,
    ) {
        Ok(created) => {
            push_container_metadata_display_name(
                storage,
                sync_client,
                crypto,
                rng,
                mutation_ctx.author,
                &created,
                display_name,
                icon,
                mutation_ctx.now_iso,
            )?;
            Ok((created.writer_projection, true))
        }
        Err(SyncError::HttpStatus { status: 409, .. }) => {
            let proj = fetch_verified_container_projection(
                sync_client,
                container_id,
                held_citations,
                mutation_ctx,
            )?;
            ensure_container_metadata_committed(
                storage,
                sync_client,
                crypto,
                rng,
                held_citations,
                container_id,
                &proj,
                display_name,
                icon,
                mutation_ctx,
                known_keks,
            )?;
            Ok((proj, false))
        }
        Err(err) => Err(SeedError::Sync(err)),
    }
}

fn fetch_metadata_document_projection<H, K>(
    sync_client: &mut SyncHttpClient<'_, H, K>,
    metadata_doc_id: &str,
    held_citations: &mut HeldProjectionCitations,
) -> Result<Value, SeedError>
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let ids = vec![metadata_doc_id.to_owned()];
    let batch = query_document_writer_projections(sync_client, &ids, held_citations)?;
    for item in batch.results {
        match item {
            DecodedDocumentProjectionItem::Projection {
                document_id,
                projection,
            } if document_id == metadata_doc_id => return Ok(projection),
            DecodedDocumentProjectionItem::Failure {
                document_id,
                failure,
            } if document_id == metadata_doc_id => {
                return Err(SeedError::Sync(SyncError::HttpStatus {
                    status: failure.status,
                    code: failure.code,
                    message: failure.error,
                    retry_after_ms: None,
                    body: None,
                }));
            }
            _ => {}
        }
    }
    Err(SeedError::Sync(SyncError::Protocol(format!(
        "metadata document projection query omitted {metadata_doc_id}"
    ))))
}

fn extract_metadata_document_id(
    writer_projection: &Value,
    existing: Option<&tearleads_client::repos::containers::ContainerRecord>,
) -> Result<String, SeedError> {
    writer_projection
        .get("path")
        .and_then(Value::as_array)
        .and_then(|arr| arr.last())
        .and_then(|leaf| leaf.get("state"))
        .and_then(|s| s.get("metadataDocumentId"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .or_else(|| existing.and_then(|c| c.metadata_document_id.clone()))
        .ok_or_else(|| {
            SeedError::InvalidSpec(
                "container writer projection missing metadataDocumentId".to_owned(),
            )
        })
}

fn queued_end_version_vector(row: &DocumentHistoryUpdate) -> Option<String> {
    match &row.state {
        HistoryUpdateState::QueuedLocal { partial, .. }
        | HistoryUpdateState::Outbox { partial, .. } => {
            partial.as_ref().map(|p| p.end_version_vector.clone())
        }
        HistoryUpdateState::SettledTail { .. } => None,
    }
}

pub(super) fn extract_container_path_refs(
    writer_projection: &Value,
) -> Result<(Vec<Value>, Vec<String>), SeedError> {
    let path = writer_projection
        .get("path")
        .and_then(Value::as_array)
        .filter(|arr| !arr.is_empty())
        .ok_or_else(|| {
            SeedError::InvalidSpec("container writer projection missing non-empty path".to_owned())
        })?;
    let mut path_refs = Vec::with_capacity(path.len());
    let mut dep_hashes = Vec::with_capacity(path.len());
    for entry in path {
        let mh = entry
            .get("manifestHash")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                SeedError::InvalidSpec("container path bundle missing manifestHash".to_owned())
            })?
            .to_owned();
        let cid = entry
            .get("state")
            .and_then(|s| s.get("containerId"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                SeedError::InvalidSpec("container path bundle missing state.containerId".to_owned())
            })?
            .to_owned();
        path_refs.push(json!({ "containerId": cid, "manifestHash": mh }));
        dep_hashes.push(mh);
    }
    dep_hashes.sort();
    dep_hashes.dedup();
    Ok((path_refs, dep_hashes))
}
