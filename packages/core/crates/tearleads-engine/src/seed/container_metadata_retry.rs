//! Idempotent container metadata retry and local `containers` upsert helpers.

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::containers::{ContainerRecord, get_container, upsert_container};
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, list_queued_history_updates,
};
use zeroize::Zeroizing;

use crate::sync::SyncError;
use crate::sync::document_push::DocumentPushOutcome;
use crate::sync::document_stale_heal::{
    fetch_single_document_projection, push_queued_document_updates_with_heal,
};
use crate::sync::document_sync_wire::DocumentPullFrontier;
use crate::sync::http::SyncHttpClient;
use crate::sync::mutations::{ContainerMutationContext, GroupPrincipalPolicyRef};
use crate::sync::projections_wire::HeldProjectionCitations;

use super::SeedError;
use super::container_metadata::{
    CONTAINER_METADATA_APP_KIND, queue_container_metadata_fields, read_display_from_updates,
};
use super::container_metadata_pull::pull_remote_container_metadata;

/// Ensures a reused or `409`-recovered container has its local `containers` row
/// and committed metadata display name/icon in sync:
/// - Performs zero network requests when the local `containers` row already has
///   `display_name` (and required `icon`) and no metadata update is queued.
/// - When an unsettled queued `"container-metadata"` update already exists from
///   a prior failed push, pushes that exact update and persists the name/icon
///   decoded from the committed CRDT update (never inventing a mismatching name).
/// - When no update is queued (e.g. `409` on a fresh database), pulls and
///   verifies any existing remote metadata updates first so user renames are
///   preserved without overwriting, only pushing missing fields, and always
///   upserts the local `containers` row from the verified `writer_projection`.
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
    known_keks: &mut tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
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
    let doc_projection = fetch_single_document_projection(
        storage,
        sync_client,
        held_citations,
        &metadata_doc_id,
        mutation_ctx,
    )?;

    if let Some(last_queued) = queued.last() {
        return flush_queued_container_metadata(
            storage,
            sync_client,
            crypto,
            rng,
            held_citations,
            container_id,
            &metadata_doc_id,
            writer_projection,
            &doc_projection,
            existing.as_ref(),
            &queued,
            last_queued,
            display_name,
            icon,
            mutation_ctx,
            known_keks,
        );
    }

    // No local queued update: pull and verify committed remote metadata first
    // so we preserve any remote rename and never push redundant updates.
    let (remote_name, remote_icon) = pull_remote_container_metadata(
        storage,
        sync_client,
        crypto,
        rng,
        container_id,
        &metadata_doc_id,
        writer_projection,
        &doc_projection,
        mutation_ctx,
        known_keks,
    )?;
    let need_name = remote_name.is_none();
    let need_icon = icon.is_some() && remote_icon.is_none();
    if need_name || need_icon {
        let write_name = need_name.then_some(display_name);
        let write_icon = need_icon.then_some(icon).flatten();
        let end_vv = queue_container_metadata_fields(
            storage,
            rng,
            container_id,
            write_name,
            write_icon,
            mutation_ctx.now_iso,
        )?;
        let _ = push_and_require_settled(
            storage,
            sync_client,
            crypto,
            rng,
            held_citations,
            container_id,
            &metadata_doc_id,
            doc_projection,
            Some(end_vv),
            mutation_ctx,
            known_keks,
        )?;
    }
    let final_name = remote_name.unwrap_or_else(|| display_name.to_owned());
    let final_icon = remote_icon.or_else(|| icon.map(str::to_owned));
    upsert_committed_container_display(
        storage,
        container_id,
        writer_projection,
        &final_name,
        final_icon.as_deref(),
        &mutation_ctx.author.signer_user_id,
        mutation_ctx.group_policies,
        mutation_ctx.now_iso,
    )
}

#[allow(clippy::too_many_arguments)]
fn flush_queued_container_metadata<S, H, K, C, R>(
    storage: &mut S,
    sync_client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held_citations: &mut HeldProjectionCitations,
    container_id: &str,
    metadata_doc_id: &str,
    writer_projection: &Value,
    doc_projection: &Value,
    existing: Option<&ContainerRecord>,
    queued: &[DocumentHistoryUpdate],
    last_queued: &DocumentHistoryUpdate,
    display_name: &str,
    icon: Option<&str>,
    mutation_ctx: &ContainerMutationContext<'_>,
    known_keks: &mut tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
) -> Result<(), SeedError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let (queued_name, queued_icon) = read_display_from_updates(queued)?;
    let local_vv = queued_end_version_vector(last_queued);
    let had_remote_updates = push_and_require_settled(
        storage,
        sync_client,
        crypto,
        rng,
        held_citations,
        container_id,
        metadata_doc_id,
        doc_projection.clone(),
        local_vv,
        mutation_ctx,
        known_keks,
    )?;
    let (resolved_name, resolved_icon) = if had_remote_updates {
        pull_remote_container_metadata(
            storage,
            sync_client,
            crypto,
            rng,
            container_id,
            metadata_doc_id,
            writer_projection,
            doc_projection,
            mutation_ctx,
            known_keks,
        )?
    } else {
        (queued_name, queued_icon)
    };
    let committed_name = resolved_name
        .or_else(|| existing.and_then(|c| c.display_name.clone()))
        .unwrap_or_else(|| display_name.to_owned());
    let committed_icon = resolved_icon
        .or_else(|| existing.and_then(|c| c.icon.clone()))
        .or_else(|| icon.map(str::to_owned));
    upsert_committed_container_display(
        storage,
        container_id,
        writer_projection,
        &committed_name,
        committed_icon.as_deref(),
        &mutation_ctx.author.signer_user_id,
        mutation_ctx.group_policies,
        mutation_ctx.now_iso,
    )
}

#[allow(clippy::too_many_arguments)]
fn push_and_require_settled<S, H, K, C, R>(
    storage: &mut S,
    sync_client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held_citations: &mut HeldProjectionCitations,
    container_id: &str,
    metadata_doc_id: &str,
    doc_projection: Value,
    local_vv: Option<String>,
    mutation_ctx: &ContainerMutationContext<'_>,
    known_keks: &mut tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
) -> Result<bool, SeedError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let base_frontier =
        build_frontier_from_doc_projection(metadata_doc_id, &doc_projection, local_vv)?;
    let pushed = push_queued_document_updates_with_heal(
        storage,
        sync_client,
        crypto,
        rng,
        held_citations,
        CONTAINER_METADATA_APP_KIND,
        container_id,
        metadata_doc_id,
        doc_projection,
        &base_frontier,
        0,
        mutation_ctx,
        known_keks,
    )?;
    match pushed.outcome {
        DocumentPushOutcome::Synced {
            response,
            settled_count,
            ..
        } if settled_count >= 1 => Ok(!response.updates.is_empty()),
        other => Err(SeedError::Sync(SyncError::Protocol(format!(
            "failed to retry container metadata display name for {container_id}: {}",
            other.kind_name()
        )))),
    }
}

pub(super) fn build_frontier_from_doc_projection(
    document_id: &str,
    doc_projection: &Value,
    local_version_vector: Option<String>,
) -> Result<DocumentPullFrontier, SeedError> {
    let content_key_epoch = u32::try_from(
        doc_projection
            .get("contentKeyBundle")
            .and_then(|b| b.get("contentKeyEpoch"))
            .and_then(Value::as_u64)
            .filter(|&e| e >= 1)
            .ok_or_else(|| {
                SeedError::Sync(SyncError::protocol(
                    "doc projection missing positive contentKeyEpoch",
                ))
            })?,
    )
    .map_err(|_| SeedError::Sync(SyncError::protocol("contentKeyEpoch exceeds u32")))?;
    let manifest_hash = doc_projection
        .get("documentManifest")
        .and_then(|m| m.get("manifestHash"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            SeedError::Sync(SyncError::protocol(
                "doc projection missing documentManifest.manifestHash",
            ))
        })?
        .to_owned();
    let target_hash = doc_projection
        .get("documentKekTargets")
        .and_then(|t| t.get("documentKeyTargetHash"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            SeedError::Sync(SyncError::protocol(
                "doc projection missing documentKekTargets.documentKeyTargetHash",
            ))
        })?
        .to_owned();
    Ok(DocumentPullFrontier {
        document_id: document_id.to_owned(),
        content_key_epoch,
        expected_link_set_manifest_hash: manifest_hash,
        expected_target_hash: target_hash,
        local_version_vector,
        max_page_updates: None,
        min_lsn: None,
        processed_through_update_id: None,
        pull_cursor: None,
    })
}

#[allow(clippy::too_many_arguments)]
pub(super) fn upsert_committed_container_display<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
    writer_projection: &Value,
    display_name: &str,
    icon: Option<&str>,
    actor_user_id: &str,
    group_policies: &tearleads_core::canonical::StringMap<GroupPrincipalPolicyRef>,
    now_iso: &str,
) -> Result<(), SeedError> {
    if let Some(mut ctr) = get_container(storage, container_id)? {
        ctr.display_name = Some(display_name.to_owned());
        if icon.is_some() {
            ctr.icon = icon.map(str::to_owned);
        }
        now_iso.clone_into(&mut ctr.local_updated_at);
        upsert_container(storage, &ctr)?;
        return Ok(());
    }
    let leaf_state = writer_projection
        .get("path")
        .and_then(Value::as_array)
        .and_then(|arr| arr.last())
        .and_then(|leaf| leaf.get("state"))
        .ok_or_else(|| {
            SeedError::InvalidSpec("container writer projection missing leaf state".to_owned())
        })?;
    let org_id = leaf_state
        .get("organizationId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            SeedError::InvalidSpec("container leaf state missing organizationId".to_owned())
        })?;
    let parent_id = leaf_state
        .get("parentContainerId")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let metadata_doc_id = leaf_state
        .get("metadataDocumentId")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let system_slot = leaf_state
        .get("systemSlot")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let effective_access_level =
        derive_effective_access_level(writer_projection, actor_user_id, group_policies);
    upsert_container(
        storage,
        &ContainerRecord {
            id: container_id.to_owned(),
            organization_id: org_id.to_owned(),
            parent_id: parent_id.clone(),
            metadata_document_id: metadata_doc_id,
            system_slot,
            display_name: Some(display_name.to_owned()),
            icon: icon.map(str::to_owned),
            effective_access_level,
            root_lane_member: parent_id.is_none(),
            local_created_at: now_iso.to_owned(),
            local_updated_at: now_iso.to_owned(),
            server_created_at: None,
            server_updated_at: None,
        },
    )?;
    Ok(())
}

pub(super) fn derive_effective_access_level(
    writer_projection: &Value,
    actor_user_id: &str,
    group_policies: &tearleads_core::canonical::StringMap<GroupPrincipalPolicyRef>,
) -> String {
    let mut best_rank = 0_u8;
    if let Some(path) = writer_projection.get("path").and_then(Value::as_array) {
        for bundle in path {
            if let Some(grants) = bundle
                .get("state")
                .and_then(|s| s.get("directGrants"))
                .and_then(Value::as_array)
            {
                for g in grants {
                    let applies = match (
                        g.get("subjectType").and_then(Value::as_str),
                        g.get("subjectId").and_then(Value::as_str),
                    ) {
                        (Some("user"), Some(uid)) => uid == actor_user_id,
                        (Some("group"), Some(gid)) => group_policies
                            .get(gid)
                            .is_some_and(|p| p.member_user_ids.iter().any(|m| m == actor_user_id)),
                        _ => false,
                    };
                    if applies {
                        let rank = match g.get("accessLevel").and_then(Value::as_str) {
                            Some("admin") => 3,
                            Some("write") => 2,
                            Some("read") => 1,
                            _ => 0,
                        };
                        best_rank = best_rank.max(rank);
                    }
                }
            }
        }
    }
    match best_rank {
        3 => "admin".to_owned(),
        2 => "write".to_owned(),
        _ => "read".to_owned(),
    }
}

fn extract_metadata_document_id(
    writer_projection: &Value,
    existing: Option<&ContainerRecord>,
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
