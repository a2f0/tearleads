//! Remote container deletion (`DELETE /containers/{id}`), subtree purge
//! (`purgeContainer`), and Trash emptying (`emptyTrash`).

use std::collections::BTreeSet;

use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::container_hierarchy::repoint_unlinked_doc_primary;
use tearleads_client::repos::documents::{
    list_document_container_links, replace_document_container_links,
};

use super::super::SyncError;
use super::super::document_link_set::{DocumentLinkSetOp, mutate_document_link_set};
use super::super::executor::DefaultSyncLaneExecutor;
use super::super::http::SyncHttpClient;
use super::super::projections_citations::HeldProjectionCitations;
use super::super::validate_path_segment;
use super::delete_container_local::{
    AffectedDocumentRow, PurgeScope, collect_validated_purge_scope, purge_local_document_rows,
    teardown_container_local,
};
pub use super::delete_container_local::{
    DeleteContainerOutcome, PurgeContainerOutcome, collect_subtree_containers_leaf_first,
    delete_local_only_container, ensure_container_locally_empty, is_trash_container,
    purge_container_tree_local, purge_requires_remote_sync,
};
use super::wire_types::{
    is_already_deleted_container_error, is_already_purged_or_missing_doc_error,
};

const MAXIMAL_DELETE_FENCE: &str = "9999-12-31T23:59:59.999Z";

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
    let _ = ensure_container_locally_empty(storage, container_id)?;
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
        Err(ref err) if is_already_deleted_container_error(err) => MAXIMAL_DELETE_FENCE.to_owned(),
        Err(err) => return Err(err),
    };
    teardown_container_local(storage, container_id, Some(&deleted_at))?;
    Ok(DeleteContainerOutcome {
        container_id: container_id.to_owned(),
        local_only: false,
        deleted_at: Some(deleted_at),
    })
}

enum DocPurgeDisposition {
    Purged,
    Unlinked,
}

#[allow(clippy::too_many_arguments)]
fn purge_or_unlink_synced_doc<S, H, K, C, R>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held: &mut HeldProjectionCitations,
    doc: &AffectedDocumentRow,
    server_doc_id: &str,
    doc_scope: &BTreeSet<String>,
    now_iso: &str,
) -> Result<DocPurgeDisposition, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let linked: BTreeSet<String> = list_document_container_links(storage, server_doc_id)?
        .into_iter()
        .collect();
    let outside: Vec<String> = linked.difference(doc_scope).cloned().collect();
    let inside: Vec<String> = linked.intersection(doc_scope).cloned().collect();
    let to_unlink = if outside.is_empty() {
        inside.get(1..).unwrap_or_default()
    } else {
        inside.as_slice()
    };
    let mut doc_already_gone = false;
    for cid in to_unlink {
        match mutate_document_link_set(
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
        ) {
            Ok(_) => {}
            Err(ref err) if is_already_purged_or_missing_doc_error(err) => {
                doc_already_gone = true;
                break;
            }
            Err(ref err) if is_already_deleted_container_error(err) => {
                let rem: Vec<String> = list_document_container_links(storage, server_doc_id)?
                    .into_iter()
                    .filter(|c| c != cid)
                    .collect();
                let refs: Vec<&str> = rem.iter().map(String::as_str).collect();
                replace_document_container_links(storage, server_doc_id, &refs, now_iso)?;
            }
            Err(err) => return Err(err),
        }
    }
    if outside.is_empty() || doc_already_gone {
        if doc_already_gone {
            purge_local_document_rows(storage, &doc.local_id)?;
        } else {
            match exec.purge_document(
                storage,
                client,
                rng,
                held,
                "documents",
                server_doc_id,
                now_iso,
            ) {
                Ok(_) => {}
                Err(ref err) if is_already_purged_or_missing_doc_error(err) => {
                    purge_local_document_rows(storage, &doc.local_id)?;
                }
                Err(err) => return Err(err),
            }
        }
        return Ok(DocPurgeDisposition::Purged);
    }
    if let Some(surviving) = outside.first() {
        repoint_unlinked_doc_primary(storage, &doc.local_id, doc_scope, surviving, now_iso)?;
    }
    Ok(DocPurgeDisposition::Unlinked)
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
    let PurgeScope {
        to_delete,
        doc_scope,
        docs,
    } = collect_validated_purge_scope(storage, root_id, keep_root)?;

    let mut purged_document_count = 0_usize;
    let mut unlinked_document_count = 0_usize;
    for doc in &docs {
        let Some(ref server_doc_id) = doc.document_id else {
            purge_local_document_rows(storage, &doc.local_id)?;
            purged_document_count += 1;
            continue;
        };
        match purge_or_unlink_synced_doc(
            exec,
            storage,
            client,
            crypto,
            rng,
            held,
            doc,
            server_doc_id,
            &doc_scope,
            now_iso,
        )? {
            DocPurgeDisposition::Purged => purged_document_count += 1,
            DocPurgeDisposition::Unlinked => unlinked_document_count += 1,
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
