//! Discovery-time adoption and 409 conflict adoption for local-only documents
//! (`documents.document_id IS NULL`) using deterministic `derive_stable_document_id`.

use tearleads_client::ports::{ClockPort, HttpPort, SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::documents::{
    DocumentRecord, DocumentSyncFailure, delete_document_local_records, find_document_by_server_id,
    get_document, list_document_container_links, replace_document_container_links, upsert_document,
};
use tearleads_client::repos::{RepoError, run_in_savepoint};

use crate::auth::derive_stable_document_id;
use crate::crdt::document_shape::{
    RawFieldValue, list_document_attachments, list_document_rows, read_document_text,
    read_raw_structured_fields,
};
use crate::materializer::delete_document_projections;

use super::SyncError;
use super::containers_types::build_discovered_document_record;
use super::containers_wire::ContainerDocumentSummaryWire;
use super::executor::DefaultSyncLaneExecutor;
use super::executor_doc_promote::LocalDocumentPromoteOutcome;
use super::executor_trust::fetch_and_verify_document_projection;
use super::http::SyncHttpClient;
use super::projections_citations::HeldProjectionCitations;
use super::tail_settlement::reconstruct_document_from_storage;

pub(super) fn update_local_document_projection_and_links<S: StoragePort + ?Sized>(
    tx: &mut S,
    local_id: &str,
    document_id: &str,
    org_id: Option<&str>,
    linked_container_ids: &[&str],
    now_iso: &str,
) -> Result<(), RepoError> {
    if let Some(org) = org_id {
        let _ = tx.exec(&SqlQuery {
            sql: r#"UPDATE "document_projection"
                    SET document_id = ?1, organization_id = ?2, updated_at = ?3
                    WHERE local_id = ?4"#
                .to_owned(),
            bindings: vec![
                SqlValue::Text(document_id.to_owned()),
                SqlValue::Text(org.to_owned()),
                SqlValue::Text(now_iso.to_owned()),
                SqlValue::Text(local_id.to_owned()),
            ],
        })?;
    } else {
        let _ = tx.exec(&SqlQuery {
            sql: r#"UPDATE "document_projection"
                    SET document_id = ?1, updated_at = ?2
                    WHERE local_id = ?3"#
                .to_owned(),
            bindings: vec![
                SqlValue::Text(document_id.to_owned()),
                SqlValue::Text(now_iso.to_owned()),
                SqlValue::Text(local_id.to_owned()),
            ],
        })?;
    }
    if local_id != document_id {
        let _ = tx.exec(&SqlQuery {
            sql: r#"DELETE FROM "document_container_projection" WHERE document_id = ?1"#.to_owned(),
            bindings: vec![SqlValue::Text(local_id.to_owned())],
        })?;
    }
    if !linked_container_ids.is_empty() {
        replace_document_container_links(tx, document_id, linked_container_ids, now_iso)?;
    }
    Ok(())
}

const SELF_CONTACT_LOCAL_ID_PREFIX: &str = "self_contact_v1_";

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

#[allow(clippy::too_many_arguments)]
pub(super) fn adopt_conflicted_document_manifest<S, H, K>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    held_citations: &mut HeldProjectionCitations,
    app_kind: &str,
    local_id: &str,
    container_id: &str,
    expected_org_id: &str,
    document_id: &str,
    now_iso: &str,
) -> Result<LocalDocumentPromoteOutcome, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let doc_proj = fetch_and_verify_document_projection(
        exec,
        storage,
        client,
        held_citations,
        document_id,
        now_iso,
    )?;
    let manifest = doc_proj.get("documentManifest");
    let state = manifest.and_then(|m| m.get("state"));
    let proj_org = state
        .and_then(|s| s.get("organizationId"))
        .and_then(serde_json::Value::as_str);
    let in_container = state
        .and_then(|s| s.get("linkedContainerIds"))
        .and_then(serde_json::Value::as_array)
        .is_some_and(|ids| ids.iter().any(|v| v.as_str() == Some(container_id)));
    if proj_org != Some(expected_org_id) || !in_container {
        return Err(SyncError::protocol(
            "Document create conflict belongs to another container or organization",
        ));
    }
    let access_epoch = manifest
        .and_then(|m| m.get("epoch"))
        .and_then(serde_json::Value::as_i64)
        .unwrap_or(1);
    let access_hash = manifest
        .and_then(|m| m.get("manifestHash"))
        .and_then(serde_json::Value::as_str)
        .map(str::to_owned);
    if let Some(existing_remote) = find_document_by_server_id(storage, app_kind, document_id)?
        && existing_remote.local_id != local_id
    {
        if discard_unedited_auto_self_contact_duplicate(
            storage,
            app_kind,
            local_id,
            &existing_remote,
            container_id,
        )? {
            return Ok(LocalDocumentPromoteOutcome::AlreadyAssigned {
                local_id: existing_remote.local_id,
                document_id: Some(document_id.to_owned()),
            });
        }
        return Ok(LocalDocumentPromoteOutcome::AlreadyExists {
            container_id: container_id.to_owned(),
            document_id: document_id.to_owned(),
        });
    }
    run_in_savepoint(storage, "adopt_conflicted_local_doc", |tx| {
        let Some(mut live) = get_document(tx, app_kind, local_id)? else {
            return Ok(());
        };
        if live.document_id.is_some() {
            return Ok(());
        }
        live.document_id = Some(document_id.to_owned());
        live.access_epoch = access_epoch;
        live.access_state_hash.clone_from(&access_hash);
        live.sync_failure = DocumentSyncFailure::None;
        now_iso.clone_into(&mut live.updated_at);
        let _ = upsert_document(tx, &live)?;
        update_local_document_projection_and_links(
            tx,
            local_id,
            document_id,
            Some(expected_org_id),
            &[container_id],
            now_iso,
        )
    })?;
    Ok(LocalDocumentPromoteOutcome::Created {
        local_id: local_id.to_owned(),
        document_id: document_id.to_owned(),
    })
}

/// Checks whether a discovered remote document matches an existing local-only
/// document in `container_id` (via `recovery_document_id` or deterministic
/// `derive_stable_document_id(local_id)`), and if so returns the updated
/// `DocumentRecord` that adopts `item.id` without duplicating the local row.
pub(super) fn adopt_local_only_document_on_discovery<S: StoragePort + ?Sized>(
    tx: &mut S,
    app_kind: &str,
    container_id: &str,
    item: &ContainerDocumentSummaryWire,
    now_iso: &str,
) -> Result<Option<DocumentRecord>, RepoError> {
    let candidates = tx.exec(&SqlQuery {
        sql: r#"SELECT d.local_id, d.recovery_document_id
                FROM "documents" d
                LEFT JOIN "document_projection" p ON p.local_id = d.local_id
                WHERE d.app_kind = ?1
                  AND d.document_id IS NULL
                  AND (
                    p.container_id = ?2
                    OR EXISTS (
                      SELECT 1 FROM "document_container_projection" l
                      WHERE l.document_id = d.local_id AND l.container_id = ?2
                    )
                  )"#
        .to_owned(),
        bindings: vec![
            SqlValue::Text(app_kind.to_owned()),
            SqlValue::Text(container_id.to_owned()),
        ],
    })?;
    let mut matched_local_id: Option<String> = None;
    for row in &candidates.rows {
        let Some(SqlValue::Text(local_id)) = row.columns.get("local_id") else {
            continue;
        };
        let rec_doc_id = match row.columns.get("recovery_document_id") {
            Some(SqlValue::Text(s)) if !s.is_empty() => Some(s.as_str()),
            _ => None,
        };
        let matches = rec_doc_id.map_or_else(
            || derive_stable_document_id(local_id) == item.id,
            |rid| rid == item.id,
        );
        if matches {
            matched_local_id = Some(local_id.clone());
            break;
        }
    }
    let Some(local_id) = matched_local_id else {
        return Ok(None);
    };
    let Some(mut doc) = get_document(tx, app_kind, &local_id)? else {
        return Ok(None);
    };
    if doc.document_id.is_some() {
        return Ok(None);
    }
    doc.document_id = Some(item.id.clone());
    doc.access_epoch = item.current_access_epoch;
    doc.access_state_hash = Some(item.current_access_state_hash.clone());
    doc.effective_access_level
        .clone_from(&item.effective_access_level);
    now_iso.clone_into(&mut doc.updated_at);
    update_local_document_projection_and_links(tx, &local_id, &item.id, None, &[], now_iso)?;
    Ok(Some(doc))
}

/// Resolves the upserted `DocumentRecord` and whether to refresh links for a
/// discovered document summary on `container_id`, adopting matching local-only
/// documents by `recovery_document_id` or `derive_stable_document_id(local_id)`.
pub(super) fn resolve_discovered_doc_record<S: StoragePort + ?Sized>(
    tx: &mut S,
    app_kind: &str,
    container_id: &str,
    item: &ContainerDocumentSummaryWire,
    now_iso: &str,
) -> Result<Option<(DocumentRecord, bool)>, RepoError> {
    if let Some(mut doc) = find_document_by_server_id(tx, app_kind, &item.id)? {
        let is_fresh = item.current_access_epoch >= doc.access_epoch;
        if is_fresh {
            doc.access_epoch = item.current_access_epoch;
            doc.access_state_hash = Some(item.current_access_state_hash.clone());
            doc.effective_access_level
                .clone_from(&item.effective_access_level);
        }
        now_iso.clone_into(&mut doc.updated_at);
        return Ok(Some((doc, is_fresh)));
    }
    if let Some(adopted) =
        adopt_local_only_document_on_discovery(tx, app_kind, container_id, item, now_iso)?
    {
        return Ok(Some((adopted, true)));
    }
    if get_document(tx, app_kind, &item.id)?.is_some() {
        return Ok(None);
    }
    Ok(Some((
        build_discovered_document_record(app_kind, item.id.clone(), item, now_iso),
        true,
    )))
}
