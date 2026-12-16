//! Duplicate local-document cleanup and foreign-create failure helpers shared
//! by document promotion and discovery adoption.

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::RepoError;
use tearleads_client::repos::documents::{
    DocumentRecord, DocumentSyncFailure, clear_document_create_targets,
    delete_document_local_records, find_document_by_server_id, list_document_container_links,
    set_document_sync_failure,
};
use tearleads_client::repos::history::list_queued_history_updates;

use crate::crdt::document_shape::{
    RawFieldValue, list_document_attachments, list_document_rows, read_document_text,
    read_raw_structured_fields,
};
use crate::materializer::delete_document_projections;

use super::SyncError;
use super::executor_doc_promote::LocalDocumentPromoteOutcome;
use super::tail_settlement::reconstruct_document_from_storage;

/// Typed `documents.sync_failure_code` persisted when a local document create
/// collides with a foreign remote document.
pub(super) const FOREIGN_DOCUMENT_CREATE_CODE: &str = "foreign_document_create";

const FOREIGN_DOCUMENT_CREATE_MSG: &str =
    "Document create conflict belongs to another container or organization";

const SELF_CONTACT_LOCAL_ID_PREFIX: &str = "self_contact_v1_";

pub(super) fn is_foreign_document_create_failure(failure: &DocumentSyncFailure) -> bool {
    matches!(
        failure,
        DocumentSyncFailure::Failed { code: Some(c), .. } if c == FOREIGN_DOCUMENT_CREATE_CODE
    )
}

pub(super) fn park_foreign_document_create<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    document_id: &str,
    now_iso: &str,
) -> Result<LocalDocumentPromoteOutcome, SyncError> {
    let _ = set_document_sync_failure(
        storage,
        app_kind,
        local_id,
        &DocumentSyncFailure::Failed {
            code: Some(FOREIGN_DOCUMENT_CREATE_CODE.to_owned()),
            message: FOREIGN_DOCUMENT_CREATE_MSG.to_owned(),
            attempted_at: now_iso.to_owned(),
        },
        now_iso,
    )?;
    clear_document_create_targets(storage, app_kind, local_id)?;
    Ok(LocalDocumentPromoteOutcome::CreateConflict {
        local_id: local_id.to_owned(),
        document_id: document_id.to_owned(),
    })
}

pub(super) fn is_unedited_auto_self_contact_duplicate<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    existing_remote: &DocumentRecord,
    container_id: &str,
) -> Result<bool, SyncError> {
    if app_kind != crate::editing::DOCUMENTS_APP_KIND
        || !local_id.starts_with(SELF_CONTACT_LOCAL_ID_PREFIX)
    {
        return Ok(false);
    }
    let remote_links = list_document_container_links(
        storage,
        existing_remote
            .document_id
            .as_deref()
            .unwrap_or(&existing_remote.local_id),
    )?;
    if !remote_links.iter().any(|cid| cid == container_id) {
        return Ok(false);
    }
    let Ok(rec) = reconstruct_document_from_storage(storage, app_kind, local_id, 1) else {
        return Ok(false);
    };
    if !read_document_text(&rec.doc).trim().is_empty()
        || !list_document_rows(&rec.doc).is_empty()
        || !list_document_attachments(&rec.doc).is_empty()
    {
        return Ok(false);
    }
    Ok(read_raw_structured_fields(&rec.doc)
        .into_sorted_vec()
        .into_iter()
        .all(|(k, v)| {
            matches!(k.as_str(), "isSelf" | "userId" | "encapsulationPublicKey")
                || matches!(v, RawFieldValue::Null)
                || matches!(v, RawFieldValue::String(ref s) if s.trim().is_empty())
        }))
}

pub(super) fn discard_unedited_auto_self_contact_duplicate<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    existing_remote: &DocumentRecord,
    container_id: &str,
) -> Result<bool, SyncError> {
    if !is_unedited_auto_self_contact_duplicate(
        storage,
        app_kind,
        local_id,
        existing_remote,
        container_id,
    )? {
        return Ok(false);
    }
    delete_document_projections(storage, local_id)?;
    let _ = delete_document_local_records(storage, app_kind, local_id)?;
    Ok(true)
}

pub(super) fn discard_unedited_discovery_shell<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    document_id: &str,
) -> Result<bool, RepoError> {
    let Some(existing_remote) = find_document_by_server_id(storage, app_kind, document_id)? else {
        return Ok(false);
    };
    if existing_remote.local_id == local_id
        || existing_remote.local_id != document_id
        || !list_queued_history_updates(storage, app_kind, &existing_remote.local_id)?.is_empty()
    {
        return Ok(false);
    }
    delete_document_projections(storage, &existing_remote.local_id)?;
    let _ = delete_document_local_records(storage, app_kind, &existing_remote.local_id)?;
    Ok(true)
}
