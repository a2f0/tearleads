//! Local subtree inspection, local-only container deletion, and local-only
//! subtree purge helpers backing [`super::delete_container`].

use std::collections::BTreeSet;

use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::container_hierarchy::cleanup_intents_for_deleted_container;
use tearleads_client::repos::containers::{
    ContainerRecord, TombstoneReason, delete_containers_cascade, get_container,
    list_all_containers, record_container_tombstone,
};
use tearleads_client::repos::documents::delete_document_local_records;
use tearleads_client::repos::run_in_savepoint;
use tearleads_client::repos::search::delete_container_search_entry;

use crate::materializer::delete_document_projections;
use crate::seed::deterministic::derive_organization_trash_system_slot;

use super::super::SyncError;
use super::super::purge_placement::ExpectedPurgePlacement;
use super::super::purge_selection::PurgeSelection;

/// Result of deleting a single container.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeleteContainerOutcome {
    /// Deleted container id.
    pub container_id: String,
    /// `true` when deleted locally without a server call.
    pub local_only: bool,
    /// Server-confirmed deletion fence when remote.
    pub deleted_at: Option<String>,
}

/// Result of purging a container subtree or emptying Trash.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PurgeContainerOutcome {
    /// Root container targeted by purge / emptyTrash.
    pub root_container_id: String,
    /// Number of documents purged.
    pub purged_document_count: usize,
    /// Number of multi-linked documents unlinked from the purged subtree.
    pub unlinked_document_count: usize,
    /// Number of documents kept because they are no longer where the user
    /// selected them, or because the server's word that they are gone is unproven.
    pub kept_document_count: usize,
    /// Folders kept because they were moved out or still hold something.
    pub kept_container_ids: Vec<String>,
    /// Deleted container ids (leaf-first).
    pub deleted_container_ids: Vec<String>,
    /// What this run had no requests left for, to start the next one with.
    pub not_reached: Option<PurgeSelection>,
}

#[derive(Debug, Clone)]
pub(super) struct AffectedDocumentRow {
    local_id: String,
    document_id: Option<String>,
}

struct PurgeScope {
    to_delete: Vec<ContainerRecord>,
    root_is_synced: bool,
    expected: ExpectedPurgePlacement,
    docs: Vec<AffectedDocumentRow>,
}

/// Returns `true` when `container` is a Trash system container (either the
/// canonical organization-scoped `sys_v1_...` Trash slot or legacy `"trash"`).
#[must_use]
pub fn is_trash_container(container: &ContainerRecord) -> bool {
    container
        .system_slot
        .as_deref()
        .is_some_and(|slot| is_trash_slot(slot, &container.organization_id))
}

/// Whether `slot` is the Trash slot of `organization_id`, or the legacy one.
pub(in crate::sync) fn is_trash_slot(slot: &str, organization_id: &str) -> bool {
    slot == "trash" || slot == derive_organization_trash_system_slot(organization_id)
}

/// Collects containers in the subtree rooted at `root_id` ordered leaf-first
/// (deepest descendants first, root last if `!keep_root`).
///
/// # Errors
/// Returns [`SyncError`] if `root_id` does not exist or SQLite fails.
pub fn collect_subtree_containers_leaf_first<S: StoragePort + ?Sized>(
    storage: &mut S,
    root_id: &str,
    keep_root: bool,
) -> Result<(ContainerRecord, Vec<ContainerRecord>), SyncError> {
    let all = list_all_containers(storage)?;
    let by_id = tearleads_core::canonical::StringMap::from_pairs(
        all.into_iter().map(|c| (c.id.clone(), c)),
    );
    let root = by_id
        .get(root_id)
        .cloned()
        .ok_or_else(|| SyncError::Protocol(format!("container '{root_id}' not found")))?;
    let mut children_by_parent: tearleads_core::canonical::StringMap<Vec<&str>> =
        tearleads_core::canonical::StringMap::new();
    for rec in by_id.values() {
        if let Some(ref pid) = rec.parent_id
            && let Some(kids) = children_by_parent.get_or_insert_default(pid)
        {
            kids.push(rec.id.as_str());
        }
    }
    let mut visited = BTreeSet::new();
    let mut order_top_down: Vec<String> = Vec::new();
    let mut queue = std::collections::VecDeque::new();
    queue.push_back(root_id.to_owned());
    while let Some(cid) = queue.pop_front() {
        if !visited.insert(cid.clone()) {
            continue;
        }
        order_top_down.push(cid.clone());
        if let Some(kids) = children_by_parent.get(cid.as_str()) {
            let mut sorted_kids = kids.clone();
            tearleads_core::canonical::sort_stable(&mut sorted_kids);
            for kid in sorted_kids {
                queue.push_back(kid.to_owned());
            }
        }
    }
    let mut leaf_first = Vec::new();
    for cid in order_top_down.into_iter().rev() {
        if keep_root && cid == root_id {
            continue;
        }
        if let Some(rec) = by_id.get(&cid) {
            leaf_first.push(rec.clone());
        }
    }
    Ok((root, leaf_first))
}

pub(super) fn collect_documents_in_containers<S: StoragePort + ?Sized>(
    storage: &mut S,
    scope_container_ids: &BTreeSet<String>,
) -> Result<Vec<AffectedDocumentRow>, SyncError> {
    if scope_container_ids.is_empty() {
        return Ok(Vec::new());
    }
    let mut found: tearleads_core::canonical::StringMap<Option<String>> =
        tearleads_core::canonical::StringMap::new();
    for cid in scope_container_ids {
        let res = storage.exec(&SqlQuery {
            sql: r#"SELECT DISTINCT d.local_id, d.document_id
                    FROM "document_projection" d
                    WHERE d.container_id = ?1
                       OR (
                         d.document_id IS NOT NULL
                         AND EXISTS (
                           SELECT 1 FROM "document_container_projection" l
                           WHERE l.document_id = d.document_id AND l.container_id = ?1
                         )
                       )"#
            .to_owned(),
            bindings: vec![SqlValue::Text(cid.clone())],
        })?;
        for row in &res.rows {
            let Some(SqlValue::Text(local_id)) = row.columns.get("local_id") else {
                continue;
            };
            let doc_id = match row.columns.get("document_id") {
                Some(SqlValue::Text(s)) if !s.is_empty() => Some(s.clone()),
                _ => None,
            };
            if !found.contains_key(local_id) {
                let _ = found.insert(local_id.clone(), doc_id);
            }
        }
    }
    Ok(found
        .into_sorted_vec()
        .into_iter()
        .map(|(local_id, document_id)| AffectedDocumentRow {
            local_id,
            document_id,
        })
        .collect())
}

/// Removes all local rows and projections for `local_id` while preserving
/// immutable `document_purge_checkpoints` and `access_manifest_checkpoints`.
///
/// # Errors
/// Returns [`SyncError`] on SQLite failure.
pub fn purge_local_document_rows<S: StoragePort + ?Sized>(
    storage: &mut S,
    local_id: &str,
) -> Result<(), SyncError> {
    run_in_savepoint(storage, "purge_local_doc", |tx| {
        delete_document_projections(tx, local_id)?;
        let _ = delete_document_local_records(tx, "documents", local_id)?;
        Ok(())
    })?;
    Ok(())
}

pub(super) fn teardown_container_local<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
    tombstone_fence: Option<&str>,
) -> Result<(), SyncError> {
    run_in_savepoint(storage, "teardown_container_local", |tx| {
        let _ = delete_container_search_entry(tx, container_id)?;
        cleanup_intents_for_deleted_container(tx, container_id)?;
        delete_containers_cascade(tx, &[container_id])?;
        let _ = delete_document_local_records(
            tx,
            crate::editing::CONTAINER_METADATA_APP_KIND,
            container_id,
        )?;
        if let Some(fence) = tombstone_fence {
            record_container_tombstone(tx, container_id, TombstoneReason::Deleted, fence)?;
        }
        Ok(())
    })?;
    Ok(())
}

/// Ensures `container_id` exists, is not a root container, and has no local
/// child containers or local document links before deleting it.
///
/// # Errors
/// Returns [`SyncError`] if missing, root, non-empty, or SQLite fails.
pub fn ensure_container_locally_empty<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
) -> Result<ContainerRecord, SyncError> {
    let container = get_container(storage, container_id)?
        .ok_or_else(|| SyncError::Protocol(format!("container '{container_id}' not found")))?;
    if container.parent_id.is_none() {
        return Err(SyncError::Protocol(format!(
            "cannot delete root container '{container_id}'"
        )));
    }
    if let Some(content) = local_container_content(storage, container_id)? {
        return Err(SyncError::Protocol(format!(
            "container '{container_id}' is not empty (has {content}); use purgeContainer"
        )));
    }
    Ok(container)
}

/// Names what `container_id` still holds on this device, if anything.
pub(super) fn local_container_content<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
) -> Result<Option<&'static str>, SyncError> {
    let (_, kids) = collect_subtree_containers_leaf_first(storage, container_id, true)?;
    if !kids.is_empty() {
        return Ok(Some("child containers"));
    }
    let scope = tearleads_core::canonical::collect_btree_set([container_id.to_owned()]);
    let docs = collect_documents_in_containers(storage, &scope)?;
    Ok((!docs.is_empty()).then_some("documents"))
}

/// Deletes a single local-only container (refusing if synced, root, or non-empty).
///
/// # Errors
/// Returns [`SyncError`] if preconditions fail or SQLite errors.
pub fn delete_local_only_container<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
) -> Result<DeleteContainerOutcome, SyncError> {
    let container = ensure_container_locally_empty(storage, container_id)?;
    if container.server_created_at.is_some() {
        return Err(SyncError::Protocol(format!(
            "container '{container_id}' is synced and requires remote deletion"
        )));
    }
    teardown_container_local(storage, container_id, None)?;
    Ok(DeleteContainerOutcome {
        container_id: container_id.to_owned(),
        local_only: true,
        deleted_at: None,
    })
}

fn collect_validated_purge_scope<S: StoragePort + ?Sized>(
    storage: &mut S,
    root_id: &str,
    keep_root: bool,
) -> Result<PurgeScope, SyncError> {
    let (root, to_delete) = collect_subtree_containers_leaf_first(storage, root_id, keep_root)?;
    if keep_root && !is_trash_container(&root) {
        return Err(SyncError::Protocol(format!(
            "emptyTrash requires a Trash system container; '{root_id}' is not Trash"
        )));
    }
    if !keep_root && root.parent_id.is_none() {
        return Err(SyncError::Protocol(format!(
            "cannot purge root container '{root_id}'"
        )));
    }
    let mut doc_scope =
        tearleads_core::canonical::collect_btree_set(to_delete.iter().map(|c| c.id.clone()));
    doc_scope.insert(root_id.to_owned());
    let docs = collect_documents_in_containers(storage, &doc_scope)?;
    Ok(PurgeScope {
        to_delete,
        expected: ExpectedPurgePlacement::subtree(storage, &root, doc_scope)?,
        root_is_synced: root.server_created_at.is_some(),
        docs,
    })
}

/// Returns the selection to delete when purging `root_id` (with `keep_root`)
/// touches at least one synced container or synced document requiring remote API
/// calls, or takes anything out of a synced folder, whose signed place has to be
/// checked. Returns `None` if nothing needs the API.
///
/// # Errors
/// Returns [`SyncError`] if `root_id` is missing or invalid (`keep_root` on non-Trash).
pub fn selection_for_remote_purge<S: StoragePort + ?Sized>(
    storage: &mut S,
    root_id: &str,
    keep_root: bool,
) -> Result<Option<PurgeSelection>, SyncError> {
    let scope = collect_validated_purge_scope(storage, root_id, keep_root)?;
    let is_remote = (scope.root_is_synced
        && !(scope.docs.is_empty() && scope.to_delete.is_empty()))
        || scope
            .to_delete
            .iter()
            .any(|c| c.server_created_at.is_some())
        || scope.docs.iter().any(|d| d.document_id.is_some());
    Ok(is_remote.then(|| PurgeSelection {
        root_id: root_id.to_owned(),
        keep_root,
        expected: scope.expected,
        documents: scope.docs.into_iter().map(|d| d.local_id).collect(),
        folders: scope.to_delete.into_iter().map(|c| c.id).collect(),
    }))
}

/// What this device still shows where the user selected it: the expected place
/// with only those folders, and the documents in them with their server ids.
///
/// A move made here that is not sent yet is in no signed path, so only the local
/// rows can tell that the user has taken something out since the confirmation.
pub(super) fn still_selected<S: StoragePort + ?Sized>(
    storage: &mut S,
    selection: &PurgeSelection,
) -> Result<
    (
        ExpectedPurgePlacement,
        tearleads_core::canonical::StringMap<Option<String>>,
    ),
    SyncError,
> {
    let expected = &selection.expected;
    let mut folders = BTreeSet::new();
    let root = get_container(storage, &selection.root_id)?;
    if root.is_some_and(|root| root.parent_id.as_deref() == expected.root_parent_id()) {
        let (_, shown) = collect_subtree_containers_leaf_first(storage, &selection.root_id, false)?;
        folders = tearleads_core::canonical::collect_btree_set(shown.into_iter().map(|c| c.id));
        folders.retain(|id| expected.folders().contains(id));
    }
    let documents = collect_documents_in_containers(storage, &folders)?;
    let documents = tearleads_core::canonical::StringMap::from_pairs(
        documents
            .into_iter()
            .map(|row| (row.local_id, row.document_id)),
    );
    Ok((expected.narrowed_to(folders), documents))
}

/// Synchronously purges a strictly local-only container subtree (or local-only Trash contents).
///
/// # Errors
/// Returns [`SyncError`] if `root_id` is missing, non-Trash for `keep_root`, or contains synced items.
pub fn purge_container_tree_local<S: StoragePort + ?Sized>(
    storage: &mut S,
    root_id: &str,
    keep_root: bool,
) -> Result<PurgeContainerOutcome, SyncError> {
    let PurgeScope {
        to_delete, docs, ..
    } = collect_validated_purge_scope(storage, root_id, keep_root)?;
    if to_delete.iter().any(|c| c.server_created_at.is_some())
        || docs.iter().any(|d| d.document_id.is_some())
    {
        return Err(SyncError::protocol(
            "subtree contains synced items and requires remote purge",
        ));
    }
    let mut purged_document_count = 0_usize;
    for doc in &docs {
        purge_local_document_rows(storage, &doc.local_id)?;
        purged_document_count += 1;
    }
    let mut deleted_container_ids = Vec::with_capacity(to_delete.len());
    for ctr in &to_delete {
        teardown_container_local(storage, &ctr.id, None)?;
        deleted_container_ids.push(ctr.id.clone());
    }
    Ok(PurgeContainerOutcome {
        root_container_id: root_id.to_owned(),
        purged_document_count,
        unlinked_document_count: 0,
        kept_document_count: 0,
        kept_container_ids: Vec::new(),
        deleted_container_ids,
        not_reached: None,
    })
}
