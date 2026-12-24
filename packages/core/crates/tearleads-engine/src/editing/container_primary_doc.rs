//! Container primary-document mutation (`setContainerPrimaryDocumentOperation.ts`).

use tearleads_client::ports::{RngPort, SqlValue, StoragePort};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::tombstone_holds::shown_links_sql;

use crate::sync::RecordWriter;

use super::container_metadata_ops::{MetadataEditSpec, persist_container_metadata_edit};
use super::error::EditingError;
use super::local_projection_queries::{
    ProjectionContainerNode, container_node_from_record, query_rows,
};
use super::session_types::can_write_effective_access_level;

fn is_hydrated_linked_document<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
    document_id: &str,
) -> Result<bool, RepoError> {
    let rows = query_rows(
        storage,
        &format!(
            r#"SELECT 1
           FROM "document_projection" d
           LEFT JOIN "documents" stored
             ON stored.app_kind = 'documents' AND stored.local_id = d.local_id
           WHERE d.document_id = ?1
             AND (
               d.container_id = ?2
               OR EXISTS (
                 SELECT 1 FROM {} l
                 WHERE l.document_id = d.document_id AND l.container_id = ?2
               )
             )
             AND NOT (stored.document_id IS NOT NULL AND stored.snapshot_end_version = '')
           LIMIT 1"#,
            shown_links_sql()
        ),
        vec![
            SqlValue::Text(document_id.to_owned()),
            SqlValue::Text(container_id.to_owned()),
        ],
    )?;
    Ok(!rows.is_empty())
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
    writer: &RecordWriter,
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

    let mut mutate = |map: &loro::LoroMap| -> Result<bool, EditingError> {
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
        Ok(true)
    };
    let _ = persist_container_metadata_edit(
        storage,
        rng,
        &MetadataEditSpec {
            container: &container,
            writer,
            now_iso,
            savepoint_name: "set_container_primary_doc",
            sync_projection_fields: false,
        },
        &mut mutate,
    )?;

    let updated = get_container(storage, container_id)?
        .ok_or_else(|| EditingError::ContainerNotFound(container_id.to_owned()))?;
    container_node_from_record(storage, &updated)
}
