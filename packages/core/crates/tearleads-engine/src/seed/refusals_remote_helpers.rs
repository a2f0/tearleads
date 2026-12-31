//! Idempotent container/note/grant helpers for remote sync-refusal seeding.

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::containers::{get_container, list_child_containers};
use tearleads_client::repos::documents::get_document;
use zeroize::Zeroizing;

use crate::sync::mutations::{ContainerMutationContext, SyncLanePorts};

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

/// Target folder metadata for [`ensure_remote_refusal_folder`].
pub(super) struct RemoteRefusalFolderTarget<'a> {
    pub(super) parent_projection: &'a mut Value,
    pub(super) folder_id: &'a str,
    pub(super) desired_name: &'a str,
    pub(super) allow_moved_on_409: bool,
}

/// Ensures a deterministic remote refusal folder exists: reuses any existing
/// local container (or recovers from a `409` conflict on a fresh DB) by
/// fetching and cryptographically verifying its writer projection rather than
/// unconditionally re-posting `/containers/with-metadata-document`.
pub(super) fn ensure_remote_refusal_folder<S, H, K, C, R>(
    lane: &mut SyncLanePorts<'_, '_, S, H, C, K, R>,
    target: &mut RemoteRefusalFolderTarget<'_>,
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
    let display_name =
        if let Some(parent_id) = projection_leaf_container_id(target.parent_projection) {
            unique_child_folder_name(lane.storage, parent_id, target.desired_name)?
        } else {
            target.desired_name.to_owned()
        };
    if let Some(existing) = get_container(lane.storage, target.folder_id)? {
        let proj = fetch_container_projection_warming(
            lane.storage,
            lane.client,
            lane.held_citations,
            target.folder_id,
            mutation_ctx,
        )?
        .into_value();
        let target_name = existing.display_name.as_deref().unwrap_or(&display_name);
        ensure_container_metadata_committed(
            lane,
            target.folder_id,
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
        lane,
        target.parent_projection,
        &NamedContainerTarget {
            container_id: target.folder_id,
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
        NamedContainerOutcome::MovedElsewhere(p) if target.allow_moved_on_409 => p,
        NamedContainerOutcome::MovedElsewhere(_) => {
            return Err(SeedError::InvalidSpec(format!(
                "existing refusal folder {} ({}) was moved out of its expected parent",
                target.folder_id, target.desired_name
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

/// Target note metadata and signing inputs for [`ensure_remote_refusal_note`].
pub(super) struct RemoteRefusalNoteTarget<'a> {
    pub(super) container_projection: &'a Value,
    pub(super) key: &'a str,
    pub(super) text: &'a str,
    pub(super) root_id: &'a str,
    pub(super) signing_private_key: &'a [u8],
    pub(super) ts: &'a str,
}

pub(super) fn ensure_remote_refusal_note<S, H, K, C, R>(
    lane: &mut SyncLanePorts<'_, '_, S, H, C, K, R>,
    target: &RemoteRefusalNoteTarget<'_>,
    mutation_ctx: &ContainerMutationContext<'_>,
    known_keks: &mut tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
) -> Result<String, SeedError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let local_id = derive_seed_local_id(
        target.signing_private_key,
        SYNC_REFUSALS_NAMESPACE,
        &format!("{}/note/{}", target.root_id, target.key),
    )?;
    let document_id = derive_stable_document_id(&local_id);
    if get_document(lane.storage, "documents", &local_id)?
        .and_then(|d| d.document_id)
        .is_some()
    {
        return Ok(document_id);
    }
    let doc_spec = SeedDocument {
        id: None,
        key: format!("refusal-note/{}", target.key),
        kind: "note".to_owned(),
        text: Some(target.text.to_owned()),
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
        signing_private_key: target.signing_private_key,
        writer_user_id: &mutation_ctx.author.signer_user_id,
        timestamp_iso: target.ts,
        runtime_peer_seed: None,
        strict_validation: true,
    })?;
    let container_id =
        projection_leaf_container_id(target.container_projection).unwrap_or(target.root_id);
    let mut warmed = None;
    match create_seeded_document_with_recovery(
        lane,
        container_id,
        target.container_projection.clone(),
        &SeededDocCreateTarget {
            local_id: &local_id,
            document_id: &document_id,
            built: &built,
            timestamp_iso: target.ts,
        },
        mutation_ctx,
        known_keks,
        &mut warmed,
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
                target.ts,
            )?;
            Ok(document_id)
        }
        SeededDocCreateOutcome::AlreadyExists {
            container_projection: current_proj,
        } => {
            let fallback_ctr =
                projection_leaf_container_id(&current_proj).unwrap_or(target.root_id);
            let _ = recover_409_online_document(
                lane,
                &OnlineDocRecoveryTarget {
                    local_id: &local_id,
                    document_id: &document_id,
                    fallback_container_id: fallback_ctr,
                    container_projection: Some(&current_proj),
                    organization_id: mutation_ctx.author.organization_id.as_str(),
                },
                &FoundingContentCheck::RefusalNote {
                    expected_title_prefix: target.text.lines().next().unwrap_or(""),
                },
                mutation_ctx,
                known_keks,
                &mut warmed,
                target.ts,
            )?;
            Ok(document_id)
        }
        SeededDocCreateOutcome::Purged { .. } => Ok(document_id),
    }
}
