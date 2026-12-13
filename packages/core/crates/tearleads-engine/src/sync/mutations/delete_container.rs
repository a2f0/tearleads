//! Remote & local container deletion (`DELETE /containers/{id}`), subtree
//! purge (`purgeContainer`), and Trash emptying (`emptyTrash`).

use std::collections::{BTreeMap, BTreeSet};

use tearleads_client::ports::{
    BulkCryptoPort, ClockPort, HttpPort, RngPort, SqlQuery, SqlValue, StoragePort,
};
use tearleads_client::repos::containers::{
    ContainerRecord, TombstoneReason, delete_containers_cascade, get_container,
    list_all_containers, record_container_tombstone,
};
use tearleads_client::repos::documents::{
    delete_document_local_records, list_document_container_links,
};
use tearleads_client::repos::run_in_savepoint;
use tearleads_client::repos::search::delete_container_search_entry;

use crate::materializer::delete_document_projections;
use crate::seed::deterministic::derive_organization_trash_system_slot;

use super::super::SyncError;
use super::super::document_link_set::{DocumentLinkSetOp, mutate_document_link_set};
use super::super::executor::DefaultSyncLaneExecutor;
use super::super::http::SyncHttpClient;
use super::super::projections_citations::HeldProjectionCitations;
use super::super::validate_path_segment;

const MAXIMAL_DELETE_FENCE: &str = "9999-12-31T23:59:59.999Z";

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
    /// Deleted container ids (leaf-first).
    pub deleted_container_ids: Vec<String>,
}

/// Returns `true` when `container` is a Trash system container (either the
/// canonical organization-scoped `sys_v1_...` Trash slot or legacy `"trash"`).
#[must_use]
pub fn is_trash_container(container: &ContainerRecord) -> bool {
    let Some(slot) = container.system_slot.as_deref() else {
        return false;
    };
    slot == "trash" || slot == derive_organization_trash_system_slot(&container.organization_id)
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
    let by_id: BTreeMap<String, ContainerRecord> =
        all.into_iter().map(|c| (c.id.clone(), c)).collect();
    let root = by_id
        .get(root_id)
        .cloned()
        .ok_or_else(|| SyncError::Protocol(format!("container '{root_id}' not found")))?;
    let mut children_by_parent: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
    for rec in by_id.values() {
        if let Some(ref pid) = rec.parent_id {
            children_by_parent
                .entry(pid.as_str())
                .or_default()
                .push(rec.id.as_str());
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
            sorted_kids.sort_unstable();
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

#[derive(Debug, Clone)]
struct AffectedDocumentRow {
    local_id: String,
    document_id: Option<String>,
}

fn collect_documents_in_containers<S: StoragePort + ?Sized>(
    storage: &mut S,
    scope_container_ids: &BTreeSet<String>,
) -> Result<Vec<AffectedDocumentRow>, SyncError> {
    if scope_container_ids.is_empty() {
        return Ok(Vec::new());
    }
    let mut found: BTreeMap<String, Option<String>> = BTreeMap::new();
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
            found.entry(local_id.clone()).or_insert(doc_id);
        }
    }
    Ok(found
        .into_iter()
        .map(|(local_id, document_id)| AffectedDocumentRow {
            local_id,
            document_id,
        })
        .collect())
}

fn teardown_container_local<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
    tombstone_fence: Option<&str>,
) -> Result<(), SyncError> {
    run_in_savepoint(storage, "teardown_container_local", |tx| {
        let _ = delete_container_search_entry(tx, container_id)?;
        let _ = tx.exec(&SqlQuery {
            sql: r#"DELETE FROM "document_intent_link_targets"
                    WHERE container_id = ?1
                       OR intent_id IN (
                         SELECT id FROM "local_intents"
                         WHERE subject_id = ?1 OR target_container_id = ?1
                       )"#
            .to_owned(),
            bindings: vec![SqlValue::Text(container_id.to_owned())],
        })?;
        let _ = tx.exec(&SqlQuery {
            sql: r#"DELETE FROM "local_intents"
                    WHERE subject_id = ?1 OR target_container_id = ?1"#
                .to_owned(),
            bindings: vec![SqlValue::Text(container_id.to_owned())],
        })?;
        delete_containers_cascade(tx, &[container_id])?;
        if let Some(fence) = tombstone_fence {
            record_container_tombstone(tx, container_id, TombstoneReason::Deleted, fence)?;
        }
        Ok(())
    })?;
    Ok(())
}

/// Deletes a single local-only container (refusing if synced, root, or non-empty).
///
/// # Errors
/// Returns [`SyncError`] if preconditions fail or SQLite errors.
pub fn delete_local_only_container<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
) -> Result<DeleteContainerOutcome, SyncError> {
    let container = get_container(storage, container_id)?
        .ok_or_else(|| SyncError::Protocol(format!("container '{container_id}' not found")))?;
    if container.parent_id.is_none() {
        return Err(SyncError::Protocol(format!(
            "cannot delete root container '{container_id}'"
        )));
    }
    if container.server_created_at.is_some() {
        return Err(SyncError::Protocol(format!(
            "container '{container_id}' is synced and requires remote deletion"
        )));
    }
    let (_, kids) = collect_subtree_containers_leaf_first(storage, container_id, true)?;
    if !kids.is_empty() {
        return Err(SyncError::Protocol(format!(
            "container '{container_id}' is not empty (has child containers); use purgeContainer"
        )));
    }
    let mut scope = BTreeSet::new();
    scope.insert(container_id.to_owned());
    if !collect_documents_in_containers(storage, &scope)?.is_empty() {
        return Err(SyncError::Protocol(format!(
            "container '{container_id}' is not empty (has documents); use purgeContainer"
        )));
    }
    teardown_container_local(storage, container_id, None)?;
    Ok(DeleteContainerOutcome {
        container_id: container_id.to_owned(),
        local_only: true,
        deleted_at: None,
    })
}

/// Deletes a container on the server (`DELETE /containers/{id}`) and tears down
/// local projections + records `TombstoneReason::Deleted`.
///
/// # Errors
/// Returns [`SyncError`] on HTTP refusal (other than 404 `container_not_found`) or SQLite error.
pub fn delete_container_on_server<
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    container_id: &str,
    required_ancestor_id: Option<&str>,
    now_iso: &str,
) -> Result<DeleteContainerOutcome, SyncError> {
    validate_path_segment(container_id, "containerId")?;
    let path = match required_ancestor_id.filter(|s| !s.is_empty()) {
        Some(anc) => {
            validate_path_segment(anc, "requiredAncestorId")?;
            format!("/containers/{container_id}?requiredAncestorId={anc}")
        }
        None => format!("/containers/{container_id}"),
    };
    let deleted_at = match client.delete_json(&path, true) {
        Ok(resp) => resp
            .get("deletedAt")
            .and_then(serde_json::Value::as_str)
            .filter(|s| !s.is_empty())
            .unwrap_or(now_iso)
            .to_owned(),
        Err(SyncError::HttpStatus {
            status: 404,
            code: Some(ref code),
            ..
        }) if code == "container_not_found" => MAXIMAL_DELETE_FENCE.to_owned(),
        Err(err) => return Err(err),
    };
    teardown_container_local(storage, container_id, Some(&deleted_at))?;
    Ok(DeleteContainerOutcome {
        container_id: container_id.to_owned(),
        local_only: false,
        deleted_at: Some(deleted_at),
    })
}

/// Returns `true` when purging `root_id` (with `keep_root`) touches at least
/// one synced container or synced document requiring remote API calls.
///
/// # Errors
/// Returns [`SyncError`] if `root_id` is missing or invalid (`keep_root` on non-Trash).
pub fn purge_requires_remote_sync<S: StoragePort + ?Sized>(
    storage: &mut S,
    root_id: &str,
    keep_root: bool,
) -> Result<bool, SyncError> {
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
    if to_delete.iter().any(|c| c.server_created_at.is_some()) {
        return Ok(true);
    }
    let mut doc_scope: BTreeSet<String> = to_delete.iter().map(|c| c.id.clone()).collect();
    doc_scope.insert(root_id.to_owned());
    let docs = collect_documents_in_containers(storage, &doc_scope)?;
    Ok(docs.iter().any(|d| d.document_id.is_some()))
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
    if purge_requires_remote_sync(storage, root_id, keep_root)? {
        return Err(SyncError::Protocol(
            "subtree contains synced items and requires remote purge".to_owned(),
        ));
    }
    let (_, to_delete) = collect_subtree_containers_leaf_first(storage, root_id, keep_root)?;
    let mut doc_scope: BTreeSet<String> = to_delete.iter().map(|c| c.id.clone()).collect();
    doc_scope.insert(root_id.to_owned());
    let docs = collect_documents_in_containers(storage, &doc_scope)?;
    let mut purged_document_count = 0_usize;
    for doc in &docs {
        run_in_savepoint(storage, "purge_local_doc", |tx| {
            delete_document_projections(tx, &doc.local_id)?;
            let _ = delete_document_local_records(tx, "documents", &doc.local_id)?;
            Ok(())
        })?;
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
        deleted_container_ids,
    })
}

/// Purges all documents and descendant containers inside `root_id` against the
/// live API (`unlink` for multi-linked docs, `POST /documents/{id}/purge` for
/// subtree-only docs, then leaf-first `DELETE /containers/{id}`), optionally
/// keeping `root_id` itself when `keep_root == true` (`emptyTrash`).
///
/// # Errors
/// Returns [`SyncError`] on invalid target, HTTP refusal, crypto failure, or SQLite error.
#[allow(clippy::too_many_arguments)]
pub fn purge_container_tree_remote<S, H, K, C, R>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held: &mut HeldProjectionCitations,
    root_id: &str,
    keep_root: bool,
    now_iso: &str,
) -> Result<PurgeContainerOutcome, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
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
    let mut doc_scope: BTreeSet<String> = to_delete.iter().map(|c| c.id.clone()).collect();
    doc_scope.insert(root_id.to_owned());
    let docs = collect_documents_in_containers(storage, &doc_scope)?;

    let mut purged_document_count = 0_usize;
    let mut unlinked_document_count = 0_usize;
    for doc in &docs {
        let Some(ref server_doc_id) = doc.document_id else {
            run_in_savepoint(storage, "purge_local_doc", |tx| {
                delete_document_projections(tx, &doc.local_id)?;
                let _ = delete_document_local_records(tx, "documents", &doc.local_id)?;
                Ok(())
            })?;
            purged_document_count += 1;
            continue;
        };
        let linked: BTreeSet<String> = list_document_container_links(storage, server_doc_id)?
            .into_iter()
            .collect();
        let outside: Vec<String> = linked.difference(&doc_scope).cloned().collect();
        let inside: Vec<String> = linked.intersection(&doc_scope).cloned().collect();
        if outside.is_empty() {
            if inside.len() > 1 {
                for cid in inside.iter().skip(1) {
                    let _ = mutate_document_link_set(
                        exec,
                        storage,
                        client,
                        crypto,
                        rng,
                        held,
                        server_doc_id,
                        cid,
                        DocumentLinkSetOp::Unlink,
                        now_iso,
                    )?;
                }
            }
            let _ = exec.purge_document(
                storage,
                client,
                rng,
                held,
                "documents",
                server_doc_id,
                now_iso,
            )?;
            purged_document_count += 1;
        } else {
            for cid in &inside {
                let _ = mutate_document_link_set(
                    exec,
                    storage,
                    client,
                    crypto,
                    rng,
                    held,
                    server_doc_id,
                    cid,
                    DocumentLinkSetOp::Unlink,
                    now_iso,
                )?;
            }
            unlinked_document_count += 1;
        }
    }

    let mut deleted_container_ids = Vec::with_capacity(to_delete.len());
    for ctr in &to_delete {
        if ctr.server_created_at.is_none() {
            teardown_container_local(storage, &ctr.id, None)?;
        } else {
            let req_anc = if ctr.id == root_id {
                None
            } else {
                Some(root_id)
            };
            let _ = delete_container_on_server(storage, client, &ctr.id, req_anc, now_iso)?;
        }
        deleted_container_ids.push(ctr.id.clone());
    }

    Ok(PurgeContainerOutcome {
        root_container_id: root_id.to_owned(),
        purged_document_count,
        unlinked_document_count,
        deleted_container_ids,
    })
}
