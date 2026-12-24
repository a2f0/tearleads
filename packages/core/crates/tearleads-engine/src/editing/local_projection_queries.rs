//! SQLite queries and mutations for container projection nodes (`metadata_ready`),
//! `require_hydrated` Explorer document summaries, and `set_container_primary_document`.

use loro::{LoroDoc, LoroValue, ValueOrContainer};
use tearleads_client::ports::{SqlQuery, SqlRow, SqlValue, StoragePort};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::containers::{ContainerRecord, list_all_containers};
use tearleads_client::repos::documents::get_document;
use tearleads_client::repos::refused_roots::without_refused_roots;
use tearleads_client::repos::tombstone_holds::{
    list_shown_document_container_links, shown_links_sql,
};
use tearleads_core::canonical::StringSet;

use crate::crdt::{EngineCrdtError, empty_version_vector};
use crate::projectors::ORGANIZATION_PROFILE_DOCUMENT_KIND;
use crate::sync::SyncError;
use crate::sync::tail_settlement::reconstruct_document_from_storage;

use super::error::EditingError;
use super::session_types::{CONTAINER_METADATA_APP_KIND, normalize_effective_access_level};

pub(super) const CONTAINER_METADATA_MAP_KEY: &str = "container";

/// Summary projection of one document in a container or Explorer view.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProjectionDocumentSummary {
    /// Stable local document identifier.
    pub local_id: String,
    /// Server document identifier when synced.
    pub document_id: Option<String>,
    /// Selected primary container identifier (`None` when orphaned).
    pub container_id: Option<String>,
    /// Fallback owning organization identifier when orphaned.
    pub organization_id: Option<String>,
    /// Stored document kind.
    pub document_kind: String,
    /// Normalized custom icon slug, if any.
    pub icon: Option<String>,
    /// Projected display title.
    pub title: String,
    /// ISO-8601 updated timestamp.
    pub updated_at: String,
    /// Current access state hash, if known.
    pub access_state_hash: Option<String>,
    /// Effective access level (`read`, `write`, `admin`).
    pub effective_access_level: String,
    /// `false` for unhydrated remote discovery shells (`document_id IS NOT NULL && snapshot_end_version == ""`).
    pub hydrated: bool,
}

/// Materialized container node for the device-first local projection snapshot.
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

/// Snapshot delta loaded for one container from SQLite.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContainerProjectionDelta {
    /// Container identifier.
    pub container_id: String,
    /// Ordered document summaries in `container_id`.
    pub document_summaries: Vec<ProjectionDocumentSummary>,
    /// Full linked container IDs per server `document_id`.
    pub linked_container_ids_by_document_id: tearleads_core::canonical::StringMap<Vec<String>>,
    /// Coordinator `document_revision` captured when this delta began loading.
    pub captured_revision: u64,
}

/// Discovered remote document target produced by the primer (`DiscoveredDocumentTarget`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiscoveredDocumentTarget {
    /// Owning container identifier.
    pub container_id: String,
    /// Server document identifier.
    pub document_id: String,
    /// Local document identifier.
    pub local_id: String,
    /// `true` when the local document is an unhydrated shell awaiting its initial pull.
    pub needs_initial_pull: bool,
}

/// Observable read snapshot of [`super::local_projection::LocalProjectionCoordinator`].
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct LocalProjectionSnapshot {
    /// Whether the container tree has been hydrated from SQLite.
    pub ready: bool,
    /// Whether initial container summaries hydration has triggered.
    pub hydrated_container_summaries: bool,
    /// Currently selected active container ID, if any.
    pub active_container_id: Option<String>,
    /// Materialized container tree nodes.
    pub containers: Vec<ProjectionContainerNode>,
    /// Cached per-container document summaries.
    pub document_summaries_by_container_id:
        tearleads_core::canonical::StringMap<Vec<ProjectionDocumentSummary>>,
    /// Merged linked container IDs per server `document_id`.
    pub linked_container_ids_by_document_id: tearleads_core::canonical::StringMap<Vec<String>>,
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
pub fn compute_container_metadata_ready(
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

/// Loads all local containers as [`ProjectionContainerNode`]s with accurate
/// `metadata_ready` and `primary_document_id` state.
///
/// # Errors
/// Returns [`EditingError::Repo`] if SQLite reads fail.
pub fn load_container_projection_nodes<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<Vec<ProjectionContainerNode>, EditingError> {
    let records = list_all_containers(storage)?;
    let records = without_refused_roots(storage, records)?;
    let mut nodes = Vec::with_capacity(records.len());
    for rec in &records {
        nodes.push(container_node_from_record(storage, rec)?);
    }
    Ok(nodes)
}

fn decode_summary_row(row: &SqlRow) -> Option<ProjectionDocumentSummary> {
    let local_id = col_non_empty_str(row, "local_id")?;
    let document_id = col_non_empty_str(row, "document_id");
    let snapshot_end_version = col_str(row, "snapshot_end_version").unwrap_or_default();
    let hydrated = !(document_id.is_some() && snapshot_end_version.is_empty());
    let level = col_str(row, "effective_access_level").unwrap_or_else(|| "read".to_owned());
    Some(ProjectionDocumentSummary {
        local_id,
        document_id,
        container_id: col_non_empty_str(row, "container_id"),
        organization_id: col_non_empty_str(row, "organization_id"),
        document_kind: col_str(row, "document_kind").unwrap_or_else(|| "note".to_owned()),
        icon: col_non_empty_str(row, "icon"),
        title: col_str(row, "title").unwrap_or_default(),
        updated_at: col_str(row, "updated_at").unwrap_or_default(),
        access_state_hash: col_non_empty_str(row, "access_state_hash"),
        effective_access_level: normalize_effective_access_level(&level).to_owned(),
        hydrated,
    })
}

/// Loads one document summary by `local_id`, optionally requiring hydrated
/// content (`require_hydrated = true` excludes unhydrated remote shells).
///
/// # Errors
/// Returns [`EditingError::Repo`] on SQLite query failure.
pub fn load_document_summary<S: StoragePort + ?Sized>(
    storage: &mut S,
    local_id: &str,
    require_hydrated: bool,
) -> Result<Option<ProjectionDocumentSummary>, EditingError> {
    let filter = if require_hydrated {
        "AND NOT (stored.document_id IS NOT NULL AND stored.snapshot_end_version = '')"
    } else {
        ""
    };
    let rows = query_rows(
        storage,
        &format!(
            r#"SELECT
                 d.local_id, d.document_id, d.container_id, d.organization_id,
                 d.document_kind, d.icon, d.title, d.updated_at,
                 stored.access_state_hash, stored.effective_access_level,
                 COALESCE(stored.snapshot_end_version, '') AS snapshot_end_version
               FROM "document_projection" d
               LEFT JOIN "documents" stored
                 ON stored.app_kind = 'documents' AND stored.local_id = d.local_id
               WHERE d.local_id = ?1 {filter}
               LIMIT 1"#
        ),
        vec![SqlValue::Text(local_id.to_owned())],
    )?;
    Ok(rows.first().and_then(decode_summary_row))
}

/// Queries document summaries placed in `container_id` (primary or by a link
/// that is shown), applying `require_hydrated` Explorer filtering and excluding
/// hidden system kinds.
///
/// # Errors
/// Returns [`EditingError::Repo`] on SQLite query failure.
pub fn query_container_document_summaries<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
    require_hydrated: bool,
    captured_revision: u64,
) -> Result<ContainerProjectionDelta, EditingError> {
    let hydrated_sql = if require_hydrated {
        "AND NOT (stored.document_id IS NOT NULL AND stored.snapshot_end_version = '')"
    } else {
        ""
    };
    let links = shown_links_sql();
    let rows = query_rows(
        storage,
        &format!(
            r#"SELECT
                 d.local_id, d.document_id, d.container_id, d.organization_id,
                 d.document_kind, d.icon, d.title, d.updated_at,
                 stored.access_state_hash, stored.effective_access_level,
                 COALESCE(stored.snapshot_end_version, '') AS snapshot_end_version
               FROM "document_projection" d
               LEFT JOIN "documents" stored
                 ON stored.app_kind = 'documents' AND stored.local_id = d.local_id
               WHERE d.document_kind <> ?2
                 AND (
                   d.container_id = ?1
                   OR (
                     d.document_id IS NOT NULL
                     AND EXISTS (
                       SELECT 1 FROM {links} l
                       WHERE l.document_id = d.document_id AND l.container_id = ?1
                     )
                   )
                 )
                 {hydrated_sql}
               ORDER BY d.updated_at DESC, d.local_id ASC"#
        ),
        vec![
            SqlValue::Text(container_id.to_owned()),
            SqlValue::Text(ORGANIZATION_PROFILE_DOCUMENT_KIND.to_owned()),
        ],
    )?;

    let mut document_summaries = Vec::with_capacity(rows.len());
    let mut linked_container_ids_by_document_id = tearleads_core::canonical::StringMap::new();
    let mut server_doc_ids = StringSet::new();
    for row in &rows {
        if let Some(summary) = decode_summary_row(row) {
            if let Some(ref doc_id) = summary.document_id {
                server_doc_ids.insert(doc_id.clone());
            }
            document_summaries.push(summary);
        }
    }
    for doc_id in server_doc_ids {
        let links = list_shown_document_container_links(storage, &doc_id)?;
        linked_container_ids_by_document_id.insert(doc_id, links);
    }

    Ok(ContainerProjectionDelta {
        container_id: container_id.to_owned(),
        document_summaries,
        linked_container_ids_by_document_id,
        captured_revision,
    })
}
