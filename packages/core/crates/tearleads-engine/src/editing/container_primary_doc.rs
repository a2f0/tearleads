//! Renames a folder, and sets its icon and its primary document.

use loro::{LoroMap, LoroValue, ValueOrContainer};
use tearleads_client::ports::{RngPort, SqlValue, StoragePort};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::tombstone_holds::shown_links_sql;

use crate::crdt::EngineCrdtError;
use crate::sync::RecordWriter;
use crate::sync::peer_claim::PeerClaimSigner;

use super::container_metadata_ops::{
    MetadataEditSpec, edit_container_metadata, existing_container, require_writable,
    writable_container,
};
use super::error::EditingError;
use super::local_projection_queries::{ProjectionContainerNode, query_rows};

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

/// Renames a non-root container by editing its encrypted `container-metadata`
/// CRDT document, updating `containers.display_name`, refreshing FTS5 search,
/// and queuing a metadata outbox update.
///
/// With `claim_signer`, the document also gets the writer's ML-DSA-87 `PeerClaim` if it
/// has none yet. The container needs a `metadata_document_id` for that, and `writer` has to
/// come from [`crate::sync::resolve_record_writer_for_signer`] with the key of the same
/// signer. Otherwise the edit is saved without a claim.
///
/// # Errors
/// Returns [`EditingError`] if container is missing, root, read-only, or name is empty.
pub fn rename_container<S: StoragePort + ?Sized>(
    storage: &mut S,
    rng: &mut dyn RngPort,
    container_id: &str,
    name: &str,
    writer: &RecordWriter,
    claim_signer: Option<&PeerClaimSigner>,
    now_iso: &str,
) -> Result<ProjectionContainerNode, EditingError> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err(EditingError::InvalidInput(
            "container name must be non-empty".to_owned(),
        ));
    }
    let container = existing_container(storage, container_id)?;
    if container.parent_id.is_none() {
        return Err(EditingError::InvalidInput(format!(
            "cannot rename root container '{container_id}'"
        )));
    }
    require_writable(&container)?;
    let current_display = container.display_name.clone();
    let mut mutate = |map: &LoroMap| -> Result<bool, EditingError> {
        let current = match map.get("name") {
            Some(ValueOrContainer::Value(LoroValue::String(s))) => Some((*s).clone()),
            _ => None,
        };
        if current.as_deref() == Some(trimmed) && current_display.as_deref() == Some(trimmed) {
            return Ok(false);
        }
        map.insert("name", trimmed).map_err(EngineCrdtError::from)?;
        Ok(true)
    };
    edit_container_metadata(
        storage,
        rng,
        &MetadataEditSpec {
            container: &container,
            writer,
            claim_signer,
            now_iso,
            savepoint_name: "rename_container",
            sync_projection_fields: true,
        },
        &mut mutate,
    )
}

/// Writes `value` at `key`, or removes what is there if there is no value.
fn set_or_remove(map: &LoroMap, key: &str, value: Option<&str>) -> Result<(), EditingError> {
    match value {
        Some(value) => map.insert(key, value),
        None if map.get(key).is_some() => map.delete(key),
        None => Ok(()),
    }
    .map_err(EngineCrdtError::from)?;
    Ok(())
}

/// Sets or clears a container's icon slug in its encrypted `container-metadata`
/// CRDT document.
///
/// `claim_signer` is used as in [`rename_container`].
///
/// # Errors
/// Returns [`EditingError`] if container is missing or read-only.
pub fn set_container_icon<S: StoragePort + ?Sized>(
    storage: &mut S,
    rng: &mut dyn RngPort,
    container_id: &str,
    icon: Option<&str>,
    writer: &RecordWriter,
    claim_signer: Option<&PeerClaimSigner>,
    now_iso: &str,
) -> Result<ProjectionContainerNode, EditingError> {
    let container = writable_container(storage, container_id)?;
    let normalized = super::session_types::normalize_icon_id(icon);
    let current_icon = container.icon.clone();
    let mut mutate = |map: &LoroMap| -> Result<bool, EditingError> {
        let current = match map.get("icon") {
            Some(ValueOrContainer::Value(LoroValue::String(s))) if !s.trim().is_empty() => {
                Some((*s).clone())
            }
            _ => None,
        };
        if current == normalized && current_icon == normalized {
            return Ok(false);
        }
        set_or_remove(map, "icon", normalized.as_deref())?;
        Ok(true)
    };
    edit_container_metadata(
        storage,
        rng,
        &MetadataEditSpec {
            container: &container,
            writer,
            claim_signer,
            now_iso,
            savepoint_name: "set_container_icon",
            sync_projection_fields: true,
        },
        &mut mutate,
    )
}

/// Sets or clears `primaryDocumentId` inside `container_id`'s encrypted
/// `container-metadata` CRDT document and persists the checkpoint, metadata
/// record, and queued outbox update atomically inside one `SAVEPOINT`
/// (`setContainerPrimaryDocumentOperation.ts`).
///
/// `claim_signer` is used as in [`rename_container`].
///
/// # Errors
/// Returns [`EditingError::ContainerNotFound`], [`EditingError::ReadOnlyAccess`],
/// [`EditingError::PrimaryDocumentUnavailable`], [`EditingError::Crdt`], or
/// [`EditingError::Repo`].
pub fn set_container_primary_document<S: StoragePort + ?Sized>(
    storage: &mut S,
    rng: &mut dyn RngPort,
    container_id: &str,
    document_id: Option<&str>,
    writer: &RecordWriter,
    claim_signer: Option<&PeerClaimSigner>,
    now_iso: &str,
) -> Result<ProjectionContainerNode, EditingError> {
    let container = writable_container(storage, container_id)?;
    if let Some(doc_id) = document_id
        && !is_hydrated_linked_document(storage, container_id, doc_id)?
    {
        return Err(EditingError::PrimaryDocumentUnavailable {
            container_id: container_id.to_owned(),
            document_id: doc_id.to_owned(),
        });
    }

    let mut mutate = |map: &LoroMap| -> Result<bool, EditingError> {
        set_or_remove(
            map,
            "primaryDocumentId",
            document_id.filter(|id| !id.is_empty()),
        )?;
        Ok(true)
    };
    edit_container_metadata(
        storage,
        rng,
        &MetadataEditSpec {
            container: &container,
            writer,
            claim_signer,
            now_iso,
            savepoint_name: "set_container_primary_doc",
            sync_projection_fields: false,
        },
        &mut mutate,
    )
}
