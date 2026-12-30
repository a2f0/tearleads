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

/// Renames a container in its encrypted `container-metadata` CRDT document.
///
/// # Errors
/// Returns [`EditingError`] if container is missing, root, read-only, or name is empty.
pub fn rename_container<S: StoragePort + ?Sized>(
    storage: &mut S,
    rng: &mut dyn RngPort,
    container_id: &str,
    name: &str,
    writer: &RecordWriter,
    now_iso: &str,
) -> Result<ProjectionContainerNode, EditingError> {
    super::container_metadata_ops::rename_container_inner(
        storage,
        rng,
        container_id,
        name,
        writer,
        None,
        now_iso,
    )
}

/// Like [`rename_container`], embedding an ML-DSA-87 `PeerClaim` when
/// `claim_signer` is provided.
///
/// # Errors
/// As for [`rename_container`].
pub fn rename_container_with_signer<S: StoragePort + ?Sized>(
    storage: &mut S,
    rng: &mut dyn RngPort,
    container_id: &str,
    name: &str,
    writer: &RecordWriter,
    claim_signer: Option<&crate::sync::peer_claim::PeerClaimSigner>,
    now_iso: &str,
) -> Result<ProjectionContainerNode, EditingError> {
    super::container_metadata_ops::rename_container_inner(
        storage,
        rng,
        container_id,
        name,
        writer,
        claim_signer,
        now_iso,
    )
}

/// Sets or clears a container's icon slug in its encrypted `container-metadata`
/// CRDT document.
///
/// # Errors
/// Returns [`EditingError`] if container is missing or read-only.
pub fn set_container_icon<S: StoragePort + ?Sized>(
    storage: &mut S,
    rng: &mut dyn RngPort,
    container_id: &str,
    icon: Option<&str>,
    writer: &RecordWriter,
    now_iso: &str,
) -> Result<ProjectionContainerNode, EditingError> {
    set_container_icon_with_signer(storage, rng, container_id, icon, writer, None, now_iso)
}

/// Like [`set_container_icon`], embedding an ML-DSA-87 `PeerClaim` when
/// `claim_signer` is provided.
///
/// # Errors
/// As for [`set_container_icon`].
pub fn set_container_icon_with_signer<S: StoragePort + ?Sized>(
    storage: &mut S,
    rng: &mut dyn RngPort,
    container_id: &str,
    icon: Option<&str>,
    writer: &RecordWriter,
    claim_signer: Option<&crate::sync::peer_claim::PeerClaimSigner>,
    now_iso: &str,
) -> Result<ProjectionContainerNode, EditingError> {
    let container = get_container(storage, container_id)?
        .ok_or_else(|| EditingError::ContainerNotFound(container_id.to_owned()))?;
    if !can_write_effective_access_level(&container.effective_access_level) {
        return Err(EditingError::ReadOnlyAccess(container_id.to_owned()));
    }
    let normalized = super::session_types::normalize_icon_id(icon);
    let current_icon = container.icon.clone();
    let mut mutate = |map: &loro::LoroMap| -> Result<bool, EditingError> {
        let current = match map.get("icon") {
            Some(loro::ValueOrContainer::Value(loro::LoroValue::String(s)))
                if !s.trim().is_empty() =>
            {
                Some((*s).clone())
            }
            _ => None,
        };
        if current == normalized && current_icon == normalized {
            return Ok(false);
        }
        match &normalized {
            Some(slug) => {
                map.insert("icon", slug.as_str())
                    .map_err(crate::crdt::EngineCrdtError::from)?;
            }
            None => {
                if map.get("icon").is_some() {
                    map.delete("icon")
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
            claim_signer,
            now_iso,
            savepoint_name: "set_container_icon",
            sync_projection_fields: true,
        },
        &mut mutate,
    )?;
    let updated = get_container(storage, container_id)?
        .ok_or_else(|| EditingError::ContainerNotFound(container_id.to_owned()))?;
    container_node_from_record(storage, &updated)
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
pub fn set_container_primary_document<S: StoragePort + ?Sized>(
    storage: &mut S,
    rng: &mut dyn RngPort,
    container_id: &str,
    document_id: Option<&str>,
    writer: &RecordWriter,
    now_iso: &str,
) -> Result<ProjectionContainerNode, EditingError> {
    set_container_primary_document_with_signer(
        storage,
        rng,
        container_id,
        document_id,
        writer,
        None,
        now_iso,
    )
}

/// Like [`set_container_primary_document`], embedding an ML-DSA-87 `PeerClaim`
/// when `claim_signer` is provided.
///
/// # Errors
/// As for [`set_container_primary_document`].
pub fn set_container_primary_document_with_signer<S: StoragePort + ?Sized>(
    storage: &mut S,
    rng: &mut dyn RngPort,
    container_id: &str,
    document_id: Option<&str>,
    writer: &RecordWriter,
    claim_signer: Option<&crate::sync::peer_claim::PeerClaimSigner>,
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
            claim_signer,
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
