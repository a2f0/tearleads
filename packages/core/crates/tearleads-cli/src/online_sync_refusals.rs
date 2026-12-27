//! Classification, unverified-row pruning, and human reporting for folders,
//! documents, attachments, groups, and organizations refused by cryptographic
//! or integrity checks during an online `tearleads backup`.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::Value;
use tearleads_client::ports::{PortError, SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::attachments::list_pending_attachments;
use tearleads_client::repos::checkpoints::list_access_manifest_checkpoints_of_object;
use tearleads_client::repos::container_reconcile::forget_unheld_container_metadata_revalidations;
use tearleads_client::repos::containers::{
    ContainerRecord, count_pending_container_intents, delete_containers_cascade,
    has_unsynced_container_structural_intent, list_child_containers,
};
use tearleads_client::repos::documents::{
    delete_document_local_records, delete_document_projection, get_document,
    get_document_projection, has_secondary_document_projections, list_document_container_links,
    list_document_projections_in_container,
};
use tearleads_client::repos::history::has_queued_history_updates;
use tearleads_client::repos::watermarks::{ContainerSyncLane, delete_container_sync_watermark};
use tearleads_client::repos::{RepoError, run_in_savepoint};
use tearleads_engine::sync::SyncError;

use crate::error::CliError;
use crate::io_ctx::{CliIo, printable};
use crate::online_sync_keys::DOCUMENTS_APP_KIND;

const MAX_ERROR_SUMMARY_ITEMS: usize = 10;

/// Kind of synced object refused during an online backup pass.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum RefusedItemKind {
    Organization,
    Group,
    Folder,
    Document,
    Attachment,
}

impl RefusedItemKind {
    #[must_use]
    pub(crate) const fn label(self) -> &'static str {
        match self {
            Self::Organization => "organization",
            Self::Group => "group",
            Self::Folder => "folder",
            Self::Document => "document",
            Self::Attachment => "attachment for document",
        }
    }
}

/// One organization, group, folder, document, or attachment refused by security checks.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct RefusedSyncItem {
    /// Object category.
    pub(crate) kind: RefusedItemKind,
    /// Server identifier of the refused object (or owning document for attachments).
    pub(crate) id: String,
    /// Diagnostic reason reported by the verifier.
    pub(crate) reason: String,
}

/// Outcome of a resilient container metadata batch sync pass.
#[derive(Debug, Default)]
pub(crate) struct ContainerBatchSyncOutcome {
    /// Verified container projections indexed by container ID.
    pub(crate) projections: BTreeMap<String, Value>,
    /// Container IDs whose metadata document finished syncing cleanly.
    pub(crate) metadata_ready: BTreeSet<String>,
    /// Containers refused by security verification during this pass.
    pub(crate) refused_containers: Vec<ContainerRecord>,
    /// Human-reportable refusal records for every skipped container.
    pub(crate) refused_items: Vec<RefusedSyncItem>,
}

/// Outcome of a resilient document batch sync pass.
#[derive(Debug, Default)]
pub(crate) struct DocumentBatchSyncOutcome {
    /// Number of documents whose content synced cleanly.
    pub(crate) synced_docs: usize,
    /// Number of attachment blobs hydrated during this pass.
    pub(crate) hydrated_blobs: usize,
    /// `(local_id, document_id)` pairs whose document verification/pull failed.
    pub(crate) refused_docs: Vec<(String, String)>,
    /// Human-reportable refusal records for skipped documents and attachments.
    pub(crate) refused_items: Vec<RefusedSyncItem>,
}

fn is_crypto_port_item_refusal(msg: &str) -> bool {
    let lower = msg.to_ascii_lowercase();
    !lower.contains("canary") && !lower.contains("seal") && !lower.contains("rng")
}

fn is_crypto_item_refusal(msg: &str) -> bool {
    !msg.starts_with("failed to persist hydrated blob:")
        && !msg.starts_with("failed to persist recovered blob:")
        && !msg.starts_with("failed to read local attachment blob:")
        && !msg.starts_with("blob source read failed:")
        && !msg.starts_with("blob source hash read failed:")
}

/// Returns `true` when `err` is a cryptographic, keying, protocol, or integrity
/// refusal for a single synced item rather than an account-wide, HTTP, network,
/// timeout, local crypto canary/seal, or local-storage/blob-store fault.
#[must_use]
pub(crate) fn is_item_verification_refusal(err: &SyncError) -> bool {
    match err {
        SyncError::Keying(_)
        | SyncError::ContentKeyEpochPinConflict(_)
        | SyncError::Core(_)
        | SyncError::Protocol(_)
        | SyncError::MissingPurgeProof
        | SyncError::ContainerAuthorAccess(_)
        | SyncError::ContainerKekTargetUnreachable { .. }
        | SyncError::ContainerPathTooDeep
        | SyncError::ContainerMoveCycle
        | SyncError::BlobExceedsHydrationLimit(_)
        | SyncError::Crdt(_)
        | SyncError::Repo(
            RepoError::RollbackDetected(_)
            | RepoError::EquivocationDetected(_)
            | RepoError::OwnershipMismatch(_),
        ) => true,
        SyncError::Crypto(msg) => is_crypto_item_refusal(msg),
        SyncError::Port(PortError::CryptoFailed(msg)) => is_crypto_port_item_refusal(msg),
        _ => false,
    }
}

/// Returns `true` when `err` wraps an item-scoped verification refusal
/// (including direct repository checkpoint/ownership refusals from policy sync).
#[must_use]
pub(crate) fn cli_err_is_item_refusal(err: &CliError) -> bool {
    match err {
        CliError::Sync(sync_err) => is_item_verification_refusal(sync_err),
        CliError::Core(_)
        | CliError::Repo(
            RepoError::RollbackDetected(_)
            | RepoError::EquivocationDetected(_)
            | RepoError::OwnershipMismatch(_),
        ) => true,
        _ => false,
    }
}

/// Returns `true` when `documents` holds at least one row for `app_kind`.
pub(crate) fn has_any_documents<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
) -> Result<bool, CliError> {
    let res = storage
        .exec(&SqlQuery {
            sql: r#"SELECT 1 FROM "documents" WHERE app_kind = ?1 LIMIT 1"#.to_owned(),
            bindings: vec![SqlValue::Text(app_kind.to_owned())],
        })
        .map_err(RepoError::Storage)?;
    Ok(!res.rows.is_empty())
}

fn container_has_linked_records<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
) -> Result<bool, CliError> {
    let bind = vec![SqlValue::Text(container_id.to_owned())];
    for sql in [
        r#"SELECT 1 FROM "document_container_projection" WHERE container_id = ?1 LIMIT 1"#,
        r#"SELECT 1 FROM "contact_projection" WHERE container_id = ?1 LIMIT 1"#,
    ] {
        let res = storage
            .exec(&SqlQuery {
                sql: sql.to_owned(),
                bindings: bind.clone(),
            })
            .map_err(RepoError::Storage)?;
        if !res.rows.is_empty() {
            return Ok(true);
        }
    }
    Ok(false)
}

fn document_has_local_intents<S: StoragePort + ?Sized>(
    storage: &mut S,
    local_id: &str,
    doc_id: &str,
) -> Result<bool, CliError> {
    let res = storage
        .exec(&SqlQuery {
            sql: r#"SELECT 1 FROM "local_intents"
                    WHERE local_id = ?1 OR subject_id = ?1 OR subject_id = ?2
                    LIMIT 1"#
                .to_owned(),
            bindings: vec![
                SqlValue::Text(local_id.to_owned()),
                SqlValue::Text(doc_id.to_owned()),
            ],
        })
        .map_err(RepoError::Storage)?;
    Ok(!res.rows.is_empty())
}

/// Removes server-discovered containers that failed verification without ever
/// committing a verified access manifest checkpoint or holding local work, and
/// resets their parent lane watermarks so a future sync re-discovers them cleanly.
///
/// Previously verified containers (which hold a checkpoint), local-only or
/// locally-mutated containers, parents of surviving children, and containers
/// with materialized documents/contacts are strictly preserved to avoid data loss.
pub(crate) fn prune_unverified_refused_containers<S: StoragePort + ?Sized>(
    storage: &mut S,
    refused: &[ContainerRecord],
) -> Result<(), CliError> {
    let mut candidates: Vec<&ContainerRecord> = Vec::new();
    for ctr in refused {
        if ctr.server_created_at.is_none()
            || !list_access_manifest_checkpoints_of_object(storage, "container", &ctr.id)?
                .is_empty()
            || has_unsynced_container_structural_intent(storage, &ctr.id)?
            || count_pending_container_intents(storage, &ctr.id)? > 0
            || !list_document_projections_in_container(storage, &ctr.id)?.is_empty()
            || container_has_linked_records(storage, &ctr.id)?
        {
            continue;
        }
        candidates.push(ctr);
    }
    // Keep any parent whose local children include a surviving (non-pruned) container.
    let mut candidate_ids: BTreeSet<&str> = candidates.iter().map(|c| c.id.as_str()).collect();
    loop {
        let mut retained_parent = false;
        let snapshot: Vec<&str> = candidate_ids.iter().copied().collect();
        for cid in snapshot {
            if list_child_containers(storage, cid)?
                .iter()
                .any(|child| !candidate_ids.contains(child.id.as_str()))
            {
                let _ = candidate_ids.remove(cid);
                retained_parent = true;
            }
        }
        if !retained_parent {
            break;
        }
    }
    let to_delete: Vec<&ContainerRecord> = candidates
        .into_iter()
        .filter(|c| candidate_ids.contains(c.id.as_str()))
        .collect();
    if to_delete.is_empty() {
        return Ok(());
    }
    let ids: Vec<&str> = to_delete.iter().map(|c| c.id.as_str()).collect();
    let mut parent_lanes: BTreeSet<Option<String>> = BTreeSet::new();
    for ctr in &to_delete {
        let _ = parent_lanes.insert(ctr.parent_id.clone());
        if ctr.root_lane_member {
            let _ = parent_lanes.insert(None);
        }
    }
    run_in_savepoint(storage, "prune_refused_ctrs", |tx| {
        delete_containers_cascade(tx, &ids)?;
        clear_unverified_container_organizations(tx, &ids)?;
        let _ = forget_unheld_container_metadata_revalidations(tx)?;
        for parent_id in &parent_lanes {
            let _ =
                delete_container_sync_watermark(tx, &ContainerSyncLane::Parent(parent_id.clone()))?;
        }
        Ok(())
    })?;
    Ok(())
}

/// Drops `'container_organization'` watermarks written by
/// `delete_containers_cascade` for containers that have no verified access
/// manifest checkpoint, so unverified or refused listings never pin a spoofed
/// organization in the store or exported `.tbu` archive.
pub(crate) fn clear_unverified_container_organizations<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_ids: &[&str],
) -> Result<(), RepoError> {
    for id in container_ids {
        if !list_access_manifest_checkpoints_of_object(storage, "container", id)?.is_empty() {
            continue;
        }
        let _ = storage
            .exec(&SqlQuery {
                sql: r#"DELETE FROM "container_sync_watermarks"
                        WHERE lane_kind = 'container_organization' AND lane_id = ?1"#
                    .to_owned(),
                bindings: vec![SqlValue::Text((*id).to_owned())],
            })
            .map_err(RepoError::Storage)?;
    }
    Ok(())
}

/// Removes unverified discovery stub rows for documents that failed verification
/// without ever committing a verified checkpoint or holding local content/edits,
/// and resets affected container document-lane watermarks so a future sync
/// retries them cleanly.
///
/// Previously verified documents (checkpoint, durable `snapshot_end_version`,
/// or projection present) and documents with queued local edits, local intents,
/// or pending attachments are strictly preserved.
pub(crate) fn prune_unverified_refused_documents<S: StoragePort + ?Sized>(
    storage: &mut S,
    refused: &[(String, String)],
    containers_by_doc: &BTreeMap<String, BTreeSet<String>>,
) -> Result<(), CliError> {
    let mut lanes_to_reset: BTreeSet<String> = BTreeSet::new();
    for (local_id, doc_id) in refused {
        if let Some(cids) = containers_by_doc.get(doc_id) {
            lanes_to_reset.extend(cids.iter().cloned());
        }
        for cid in list_document_container_links(storage, doc_id)? {
            let _ = lanes_to_reset.insert(cid);
        }
        let is_unverified_stub =
            list_access_manifest_checkpoints_of_object(storage, "document", doc_id)?.is_empty()
                && get_document(storage, DOCUMENTS_APP_KIND, local_id)?
                    .is_none_or(|doc| doc.snapshot_end_version.is_empty())
                && get_document_projection(storage, local_id)?.is_none()
                && has_secondary_document_projections(storage, local_id)? == (false, false)
                && !has_queued_history_updates(storage, DOCUMENTS_APP_KIND, local_id)?
                && !document_has_local_intents(storage, local_id, doc_id)?
                && list_pending_attachments(storage, local_id)?.is_empty();
        if is_unverified_stub {
            let _ = delete_document_local_records(storage, DOCUMENTS_APP_KIND, local_id)?;
            delete_document_projection(storage, local_id)?;
        }
    }
    for cid in lanes_to_reset {
        let _ = delete_container_sync_watermark(storage, &ContainerSyncLane::Documents(cid))?;
    }
    Ok(())
}

/// Prunes any unverified discovery stubs associated with `container_id` (such as
/// rows inserted by earlier savepointed pages before a later document-lane page
/// failed) and resets `container_id`'s document-lane watermark.
pub(crate) fn prune_unverified_docs_in_container<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
) -> Result<(), CliError> {
    let res = storage
        .exec(&SqlQuery {
            sql: r#"SELECT DISTINCT d.local_id, d.document_id
                    FROM "documents" d
                    INNER JOIN "document_container_projection" l
                      ON l.document_id = d.document_id
                    WHERE d.app_kind = ?1
                      AND d.document_id IS NOT NULL
                      AND l.container_id = ?2"#
                .to_owned(),
            bindings: vec![
                SqlValue::Text(DOCUMENTS_APP_KIND.to_owned()),
                SqlValue::Text(container_id.to_owned()),
            ],
        })
        .map_err(RepoError::Storage)?;
    let mut linked = Vec::with_capacity(res.rows.len());
    for row in &res.rows {
        if let (Some(SqlValue::Text(local_id)), Some(SqlValue::Text(doc_id))) =
            (row.columns.get("local_id"), row.columns.get("document_id"))
        {
            linked.push((local_id.clone(), doc_id.clone()));
        }
    }
    if !linked.is_empty() {
        prune_unverified_refused_documents(storage, &linked, &BTreeMap::new())?;
    }
    let _ = delete_container_sync_watermark(
        storage,
        &ContainerSyncLane::Documents(container_id.to_owned()),
    )?;
    Ok(())
}

/// Deterministically sorts and deduplicates refused items by `(kind, id)`.
#[must_use]
pub(crate) fn normalize_refused_items(items: Vec<RefusedSyncItem>) -> Vec<RefusedSyncItem> {
    let mut by_key: BTreeMap<(RefusedItemKind, String), String> = BTreeMap::new();
    for item in items {
        let _ = by_key.entry((item.kind, item.id)).or_insert(item.reason);
    }
    by_key
        .into_iter()
        .map(|((kind, id), reason)| RefusedSyncItem { kind, id, reason })
        .collect()
}

/// Emits one sanitized stderr warning for every refused item.
pub(crate) fn report_refused_items<I: CliIo>(
    refused: &[RefusedSyncItem],
    io: &mut I,
) -> Result<(), CliError> {
    for item in refused {
        io.write_stderr_line(&printable(&format!(
            "Warning: skipped refused {} {}: {}",
            item.kind.label(),
            item.id,
            item.reason
        )))?;
    }
    Ok(())
}

/// Concise sanitized summary of refused item labels/IDs for the final CLI error.
#[must_use]
pub(crate) fn format_refused_summary(refused: &[RefusedSyncItem]) -> String {
    let mut parts: Vec<String> = refused
        .iter()
        .take(MAX_ERROR_SUMMARY_ITEMS)
        .map(|item| format!("{} {}", item.kind.label(), item.id))
        .collect();
    if refused.len() > MAX_ERROR_SUMMARY_ITEMS {
        parts.push(format!(
            "and {} more",
            refused.len() - MAX_ERROR_SUMMARY_ITEMS
        ));
    }
    printable(&parts.join(", "))
}
