//! SQLite queries for folders as [`ProjectionContainerNode`]s, and the row readers
//! that the modules of `editing` share.

use loro::{LoroDoc, LoroValue, ValueOrContainer};
use tearleads_client::ports::{SqlQuery, SqlRow, SqlValue, StoragePort};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::containers::ContainerRecord;
use tearleads_client::repos::documents::get_document;

use crate::crdt::{EngineCrdtError, empty_version_vector};
use crate::sync::SyncError;
use crate::sync::tail_settlement::reconstruct_document_from_storage;

use super::error::EditingError;
use super::session_types::{CONTAINER_METADATA_APP_KIND, normalize_effective_access_level};

pub(super) const CONTAINER_METADATA_MAP_KEY: &str = "container";

/// What a change of a folder answers about it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProjectionContainerNode {
    /// Stable container identifier.
    pub id: String,
    /// Owning organization identifier.
    pub organization_id: String,
    /// Parent container identifier (`None` for top-level roots).
    pub parent_id: Option<String>,
    /// Server document identifier of the encrypted metadata document.
    pub metadata_document_id: Option<String>,
    /// Deterministic system slot (`sys_v1_...`), if any.
    pub system_slot: Option<String>,
    /// Resolved display name (`display_name`, else `/` for roots, else `Untitled`).
    pub name: String,
    /// Custom icon slug, if set.
    pub icon: Option<String>,
    /// Optional server document ID designated as this folder's primary document.
    pub primary_document_id: Option<String>,
    /// Effective access level (`read`, `write`, `admin`).
    pub effective_access_level: String,
    /// Whether listed by the root discovery lane.
    pub root_lane_member: bool,
    /// `false` for a remote folder whose metadata document has not been downloaded yet.
    pub metadata_ready: bool,
}

pub(super) fn query_rows<S: StoragePort + ?Sized>(
    storage: &mut S,
    sql: &str,
    bindings: Vec<SqlValue>,
) -> Result<Vec<SqlRow>, RepoError> {
    let res = storage.exec(&SqlQuery {
        sql: sql.to_owned(),
        bindings,
    })?;
    Ok(res.rows)
}

pub(super) fn col_str(row: &SqlRow, key: &str) -> Option<String> {
    match row.columns.get(key) {
        Some(SqlValue::Text(s)) => Some(s.clone()),
        _ => None,
    }
}

pub(super) fn col_non_empty_str(row: &SqlRow, key: &str) -> Option<String> {
    col_str(row, key).filter(|s| !s.is_empty())
}

fn default_container_name(parent_id: Option<&str>) -> &'static str {
    if parent_id.is_none() { "/" } else { "Untitled" }
}

/// Computes `ContainerNode.metadata_ready` matching `isContainerMetadataReady`:
/// `true` when local-only (`metadata_document_id` is `None`), or when the
/// `container-metadata` row has a non-empty Loro frontier.
#[must_use]
pub(super) fn compute_container_metadata_ready(
    metadata_document_id: Option<&str>,
    metadata_snapshot_end_version: Option<&str>,
) -> bool {
    if metadata_document_id.is_none_or(str::is_empty) {
        return true;
    }
    let Some(frontier) = metadata_snapshot_end_version else {
        return false;
    };
    !frontier.is_empty() && frontier != empty_version_vector()
}

pub(super) fn read_container_metadata_fields(
    doc: &LoroDoc,
    fallback_name: &str,
) -> (String, Option<String>, Option<String>) {
    let map = doc.get_map(CONTAINER_METADATA_MAP_KEY);
    let read_s = |k: &str| match map.get(k) {
        Some(ValueOrContainer::Value(LoroValue::String(s))) if !s.trim().is_empty() => {
            Some((*s).clone())
        }
        _ => None,
    };
    let name = read_s("name").unwrap_or_else(|| fallback_name.to_owned());
    let icon = read_s("icon");
    let primary_document_id = read_s("primaryDocumentId");
    (name, icon, primary_document_id)
}

/// Writes the name and icon that the user sees on `folder` where `doc` has others.
pub(crate) fn write_shown_metadata(
    doc: &LoroDoc,
    folder: &ContainerRecord,
) -> Result<(), EngineCrdtError> {
    let map = doc.get_map(CONTAINER_METADATA_MAP_KEY);
    let (name, icon, _) = read_container_metadata_fields(doc, "");
    if let Some(shown) = folder.display_name.as_deref()
        && !shown.trim().is_empty()
        && shown != name
    {
        map.insert("name", shown)?;
    }
    if folder.icon != icon {
        match folder.icon.as_deref() {
            Some(shown) => map.insert("icon", shown)?,
            None => map.delete("icon")?,
        }
    }
    doc.commit();
    Ok(())
}

fn read_primary_document_id_from_storage<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
) -> Result<Option<String>, EditingError> {
    match reconstruct_document_from_storage(storage, CONTAINER_METADATA_APP_KIND, container_id, 1) {
        Ok(reconstructed) => {
            if reconstructed.checkpoint.is_none() && reconstructed.tail_rows.is_empty() {
                return Ok(None);
            }
            let (_, _, primary) = read_container_metadata_fields(&reconstructed.doc, "");
            Ok(primary)
        }
        Err(SyncError::Repo(RepoError::Storage(err))) => Err(EditingError::Port(err)),
        Err(_) => Ok(None),
    }
}

pub(super) fn container_node_from_record<S: StoragePort + ?Sized>(
    storage: &mut S,
    rec: &ContainerRecord,
) -> Result<ProjectionContainerNode, EditingError> {
    let meta_doc = get_document(storage, CONTAINER_METADATA_APP_KIND, &rec.id)?;
    let effective_meta_doc_id = rec
        .metadata_document_id
        .as_deref()
        .or_else(|| meta_doc.as_ref().and_then(|d| d.document_id.as_deref()));
    let frontier = meta_doc.as_ref().map(|d| d.snapshot_end_version.as_str());
    let metadata_ready = compute_container_metadata_ready(effective_meta_doc_id, frontier);
    let primary_document_id = read_primary_document_id_from_storage(storage, &rec.id)?;
    let name = rec
        .display_name
        .as_deref()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| default_container_name(rec.parent_id.as_deref()))
        .to_owned();

    Ok(ProjectionContainerNode {
        id: rec.id.clone(),
        organization_id: rec.organization_id.clone(),
        parent_id: rec.parent_id.clone(),
        metadata_document_id: effective_meta_doc_id.map(str::to_owned),
        system_slot: rec.system_slot.clone(),
        name,
        icon: rec.icon.clone(),
        primary_document_id,
        effective_access_level: normalize_effective_access_level(&rec.effective_access_level)
            .to_owned(),
        root_lane_member: rec.root_lane_member || rec.parent_id.is_none(),
        metadata_ready,
    })
}
