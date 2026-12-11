//! Container primary-document mutation (`setContainerPrimaryDocumentOperation.ts`).

use loro::PeerID;
use tearleads_client::ports::{RngPort, SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::containers::{ContainerRecord, get_container};
use tearleads_client::repos::documents::{
    DocumentRecord, DocumentSyncFailure, get_document, upsert_document,
};
use tearleads_client::repos::history::{
    DocumentHistoryCheckpoint, DocumentHistoryUpdate, HistoryUpdateState, PartialVersionRange,
    append_history_updates, get_history_checkpoint, save_history_checkpoint_cas,
};
use tearleads_client::repos::{RepoError, run_in_savepoint};
use zeroize::{Zeroize as _, Zeroizing};

use crate::crdt::{
    create_document_with_peer_id, decode_base64, encode_base64, encode_version_vector,
    export_all_updates, export_updates_since, import_updates,
};
use crate::sync::document_write::random_uuid_v4;

use super::error::EditingError;
use super::local_projection_queries::{
    CONTAINER_METADATA_MAP_KEY, ProjectionContainerNode, container_node_from_record, query_rows,
};
use super::session_types::{CONTAINER_METADATA_APP_KIND, can_write_effective_access_level};

fn is_hydrated_linked_document<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
    document_id: &str,
) -> Result<bool, RepoError> {
    let rows = query_rows(
        storage,
        r#"SELECT 1
           FROM "document_projection" d
           LEFT JOIN "documents" stored
             ON stored.app_kind = 'documents' AND stored.local_id = d.local_id
           WHERE d.document_id = ?1
             AND (
               d.container_id = ?2
               OR EXISTS (
                 SELECT 1 FROM "document_container_projection" l
                 WHERE l.document_id = d.document_id AND l.container_id = ?2
               )
             )
             AND NOT (stored.document_id IS NOT NULL AND stored.snapshot_end_version = '')
           LIMIT 1"#,
        vec![
            SqlValue::Text(document_id.to_owned()),
            SqlValue::Text(container_id.to_owned()),
        ],
    )?;
    Ok(!rows.is_empty())
}

struct UpdatedMetaDoc {
    before_vv: String,
    end_vv: String,
    checkpoint_b64: String,
    outbox_delta_b64: String,
}

fn build_updated_meta_doc(
    container: &ContainerRecord,
    existing_cp: Option<&DocumentHistoryCheckpoint>,
    document_id: Option<&str>,
    peer_id: PeerID,
) -> Result<UpdatedMetaDoc, EditingError> {
    let doc = create_document_with_peer_id(peer_id)?;
    if let Some(cp) = existing_cp
        && !cp.snapshot.is_empty()
    {
        let bytes = Zeroizing::new(decode_base64(&cp.snapshot)?);
        import_updates(&doc, &[bytes.as_slice()])?;
    }
    let before_vv = encode_version_vector(&doc);
    let map = doc.get_map(CONTAINER_METADATA_MAP_KEY);
    if map.get("name").is_none()
        && let Some(ref name) = container.display_name
    {
        map.insert("name", name.as_str())
            .map_err(crate::crdt::EngineCrdtError::from)?;
    }
    match document_id {
        Some(doc_id) if !doc_id.is_empty() => {
            map.insert("primaryDocumentId", doc_id)
                .map_err(crate::crdt::EngineCrdtError::from)?;
        }
        _ => {
            if map.get("primaryDocumentId").is_some() {
                map.delete("primaryDocumentId")
                    .map_err(crate::crdt::EngineCrdtError::from)?;
            }
        }
    }
    doc.commit();
    let mut all_updates = export_all_updates(&doc)?;
    let checkpoint_b64 = encode_base64(&all_updates);
    all_updates.zeroize();
    let mut delta_updates = export_updates_since(&doc, Some(&before_vv))?;
    let outbox_delta_b64 = encode_base64(&delta_updates);
    delta_updates.zeroize();
    let end_vv = encode_version_vector(&doc);
    Ok(UpdatedMetaDoc {
        before_vv,
        end_vv,
        checkpoint_b64,
        outbox_delta_b64,
    })
}

fn build_next_meta_record(
    existing: Option<DocumentRecord>,
    container: &ContainerRecord,
    end_vv: &str,
    now_iso: &str,
) -> DocumentRecord {
    if let Some(mut prev) = existing {
        end_vv.clone_into(&mut prev.snapshot_end_version);
        prev.pending_base_version = Some(end_vv.to_owned());
        now_iso.clone_into(&mut prev.updated_at);
        return prev;
    }
    DocumentRecord {
        app_kind: CONTAINER_METADATA_APP_KIND.to_owned(),
        local_id: container.id.clone(),
        document_id: container.metadata_document_id.clone(),
        access_epoch: 1,
        access_state_hash: None,
        effective_access_level: container.effective_access_level.clone(),
        last_commit_lsn: None,
        pending_base_version: Some(end_vv.to_owned()),
        pull_continuation: None,
        peer_salt: None,
        committed_version: None,
        recovery_generation: 0,
        recovery_document_id: None,
        snapshot_end_version: end_vv.to_owned(),
        restored_from_backup: false,
        sync_failure: DocumentSyncFailure::None,
        updated_at: now_iso.to_owned(),
    }
}

/// Sets or clears `primaryDocumentId` inside `container_id`'s encrypted
/// `container-metadata` CRDT document and persists the checkpoint, metadata
/// record, and queued outbox update atomically inside one `SAVEPOINT`
/// (`setContainerPrimaryDocumentOperation.ts`).
///
/// # Errors
/// Returns [`EditingError::ContainerNotFound`], [`EditingError::ReadOnlyAccess`],
/// [`EditingError::PrimaryDocumentUnavailable`], [`EditingError::Crdt`], or
/// [`EditingError::Repo`].
pub fn set_container_primary_document<S: StoragePort + ?Sized, R: RngPort + ?Sized>(
    storage: &mut S,
    rng: &mut R,
    container_id: &str,
    document_id: Option<&str>,
    peer_id: PeerID,
    now_iso: &str,
) -> Result<ProjectionContainerNode, EditingError> {
    let container = get_container(storage, container_id)?
        .ok_or_else(|| EditingError::ContainerNotFound(container_id.to_owned()))?;
    if !can_write_effective_access_level(&container.effective_access_level) {
        return Err(EditingError::ReadOnlyAccess(container_id.to_owned()));
    }
    if let Some(doc_id) = document_id
        && !is_hydrated_linked_document(storage, container_id, doc_id)?
    {
        return Err(EditingError::PrimaryDocumentUnavailable {
            container_id: container_id.to_owned(),
            document_id: doc_id.to_owned(),
        });
    }

    let existing_cp = get_history_checkpoint(storage, CONTAINER_METADATA_APP_KIND, container_id)?;
    let existing_doc_row = get_document(storage, CONTAINER_METADATA_APP_KIND, container_id)?;
    let updated_meta =
        build_updated_meta_doc(&container, existing_cp.as_ref(), document_id, peer_id)?;
    let outbox_id = random_uuid_v4(rng)?;
    let next_meta_record =
        build_next_meta_record(existing_doc_row, &container, &updated_meta.end_vv, now_iso);
    let next_cp = DocumentHistoryCheckpoint {
        app_kind: CONTAINER_METADATA_APP_KIND.to_owned(),
        local_id: container_id.to_owned(),
        snapshot: updated_meta.checkpoint_b64,
        end_version_vector: updated_meta.end_vv.clone(),
        revision: now_iso.to_owned(),
        updated_at: now_iso.to_owned(),
    };
    let expected_cp_rev = existing_cp.as_ref().map(|c| c.revision.as_str());
    let outbox_row = DocumentHistoryUpdate {
        id: format!("outbox:{outbox_id}"),
        app_kind: CONTAINER_METADATA_APP_KIND.to_owned(),
        local_id: container_id.to_owned(),
        update_data: updated_meta.outbox_delta_b64,
        created_at: now_iso.to_owned(),
        state: HistoryUpdateState::Outbox {
            update_id: outbox_id,
            partial: Some(PartialVersionRange {
                start_version_vector: updated_meta.before_vv,
                end_version_vector: updated_meta.end_vv,
            }),
            rekey_count: 0,
        },
    };

    run_in_savepoint(storage, "set_container_primary_doc", |tx| {
        let _ = upsert_document(tx, &next_meta_record)?;
        if !save_history_checkpoint_cas(tx, &next_cp, expected_cp_rev)? {
            return Err(RepoError::InvalidInput(format!(
                "container metadata checkpoint revision conflict for '{container_id}'"
            )));
        }
        append_history_updates(tx, std::slice::from_ref(&outbox_row))?;
        let _ = tx.exec(&SqlQuery {
            sql: r#"UPDATE "containers" SET local_updated_at = ?2 WHERE id = ?1"#.to_owned(),
            bindings: vec![
                SqlValue::Text(container_id.to_owned()),
                SqlValue::Text(now_iso.to_owned()),
            ],
        })?;
        Ok(())
    })?;

    let updated = get_container(storage, container_id)?
        .ok_or_else(|| EditingError::ContainerNotFound(container_id.to_owned()))?;
    container_node_from_record(storage, &updated)
}
