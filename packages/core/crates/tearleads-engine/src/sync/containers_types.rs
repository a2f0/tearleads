//! Wire types, crawl outcomes, and hydrated SQLite record builders for
//! container parent-lane and document-lane discovery
//! (`POST /containers/parent-lanes/query` and `POST /containers/documents/query`).

use serde_json::{Value, json};
use tearleads_client::repos::containers::TombstoneReason;

use super::SyncError;

/// Maximum lanes per parent-lane or document-lane batch request.
pub const MAX_CONTAINER_READ_LANES: usize = 32;
/// Maximum total requested row limit across all lanes in one batch.
pub const MAX_CONTAINER_READ_BATCH_LIMIT: u32 = 500;
/// Default per-lane limit matching `DEFAULT_CONTAINER_READ_LANE_PAGE_LIMIT`.
pub const DEFAULT_CONTAINER_READ_LANE_LIMIT: u32 = 100;

/// Commit-ordered listing watermark (`{ id, updatedAt }`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SyncWatermarkWire {
    /// Cursor item ID.
    pub id: String,
    /// Cursor ISO-8601 `updatedAt`.
    pub updated_at: String,
}

impl SyncWatermarkWire {
    pub(crate) fn to_json(&self) -> Value {
        json!({ "id": self.id, "updatedAt": self.updated_at })
    }

    pub(crate) fn parse_opt(val: Option<&Value>, label: &str) -> Result<Option<Self>, SyncError> {
        match val {
            None | Some(Value::Null) => Ok(None),
            Some(v) => {
                let id = v
                    .get("id")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| SyncError::Protocol(format!("{label} watermark missing id")))?
                    .to_owned();
                let updated_at = v
                    .get("updatedAt")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| {
                        SyncError::Protocol(format!("{label} watermark missing updatedAt"))
                    })?
                    .to_owned();
                Ok(Some(Self { id, updated_at }))
            }
        }
    }
}

/// Request descriptor for one lane in `POST /containers/parent-lanes/query`.
#[derive(Debug, Clone)]
pub struct ContainerParentLaneRequest {
    /// Unique lane identifier within the batch.
    pub lane_id: String,
    /// Parent container ID (`None` for the root lane).
    pub parent_id: Option<String>,
    /// Optional saved watermark cursor.
    pub watermark: Option<SyncWatermarkWire>,
    /// Optional page limit (`1..=500`).
    pub limit: Option<u32>,
    /// When `true` (root lane only), requests compact `idsPage`.
    pub ids_only: bool,
}

/// Request descriptor for one lane in `POST /containers/documents/query`.
#[derive(Debug, Clone)]
pub struct ContainerDocumentLaneRequest {
    /// Unique lane identifier within the batch.
    pub lane_id: String,
    /// Target container ID.
    pub container_id: String,
    /// Optional saved watermark cursor.
    pub watermark: Option<SyncWatermarkWire>,
    /// Optional page limit (`1..=500`).
    pub limit: Option<u32>,
    /// When `true`, requests compact `heads` instead of full `items`.
    pub heads_only: bool,
}

/// Lane-local failure (`403` / `404` / `409`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContainerLaneFailure {
    /// HTTP-equivalent lane failure status (`403`, `404`, `409`).
    pub status: u16,
    /// Optional code (`"container_not_found"` only on authoritative 404).
    pub code: Option<String>,
    /// Server error message.
    pub error: String,
}

impl ContainerLaneFailure {
    /// Returns `true` ONLY for an authoritative `404 container_not_found`.
    #[must_use]
    pub fn is_authoritative_not_found(&self) -> bool {
        self.status == 404 && self.code.as_deref() == Some("container_not_found")
    }
}

/// Container summary item returned by `POST /containers/parent-lanes/query`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContainerSummaryWire {
    /// Container ID.
    pub id: String,
    /// Owning organization ID.
    pub organization_id: String,
    /// Parent container ID (`None` for roots).
    pub parent_id: Option<String>,
    /// Effective access level (`read`, `write`, `admin`).
    pub effective_access_level: String,
    /// Encrypted metadata document server ID.
    pub metadata_document_id: String,
    /// Optional system slot (`sys_v1_...`).
    pub system_slot: Option<String>,
    /// Optional 64-hex `restorationId` proving restored access past a tombstone.
    pub restoration_id: Option<String>,
    /// Server creation timestamp.
    pub created_at: String,
    /// Server update timestamp.
    pub updated_at: String,
}

/// Compact root-lane item returned when `idsOnly: true`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContainerParentIdItemWire {
    /// Container ID.
    pub id: String,
    /// Owning organization ID.
    pub organization_id: String,
    /// Parent container ID (`None` for roots).
    pub parent_id: Option<String>,
    /// Effective access level.
    pub effective_access_level: String,
    /// Optional system slot.
    pub system_slot: Option<String>,
}

/// Container sync tombstone (`access_revoked` or `deleted`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContainerTombstoneWire {
    /// Tombstoned container ID.
    pub container_id: String,
    /// Parent container ID (`None` for roots).
    pub parent_id: Option<String>,
    /// Removal reason.
    pub reason: TombstoneReason,
    /// Server tombstone timestamp.
    pub updated_at: String,
}

/// One lane outcome from `POST /containers/parent-lanes/query`.
#[derive(Debug, Clone)]
pub enum ContainerParentLaneResult {
    /// Full container summary page.
    Page {
        /// Matching request `laneId`.
        lane_id: String,
        /// Listed container summaries.
        items: Vec<ContainerSummaryWire>,
        /// Tombstones observed on this lane.
        tombstones: Vec<ContainerTombstoneWire>,
        /// Whether more pages follow.
        has_more: bool,
        /// Next watermark cursor, if any.
        next_watermark: Option<SyncWatermarkWire>,
    },
    /// Compact `idsOnly` page.
    IdsPage {
        /// Matching request `laneId`.
        lane_id: String,
        /// Compact membership rows.
        items: Vec<ContainerParentIdItemWire>,
        /// Whether more pages follow.
        has_more: bool,
        /// Next watermark cursor, if any.
        next_watermark: Option<SyncWatermarkWire>,
    },
    /// Lane-local refusal (`403` / `404` / `409`).
    Failure {
        /// Matching request `laneId`.
        lane_id: String,
        /// Structured lane failure.
        failure: ContainerLaneFailure,
    },
}

/// Document summary item returned by `POST /containers/documents/query`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContainerDocumentSummaryWire {
    /// Server document ID.
    pub id: String,
    /// Current document access epoch (`>= 1`).
    pub current_access_epoch: i64,
    /// Current document access state hash.
    pub current_access_state_hash: String,
    /// Effective access level (`read`, `write`, `admin`).
    pub effective_access_level: String,
    /// Linked container IDs.
    pub linked_container_ids: Vec<String>,
    /// Server update count.
    pub update_count: i64,
    /// Server creation timestamp.
    pub created_at: String,
    /// Server update timestamp.
    pub updated_at: String,
}

/// Compact document head returned when `headsOnly: true`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContainerDocumentHeadWire {
    /// Server document ID.
    pub id: String,
    /// Current document access epoch.
    pub current_access_epoch: i64,
    /// Current document access state hash.
    pub current_access_state_hash: String,
    /// Server update count.
    pub update_count: i64,
}

/// Container-document unlink tombstone.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContainerDocumentTombstoneWire {
    /// Container ID the document left.
    pub container_id: String,
    /// Document ID.
    pub document_id: String,
    /// Server timestamp.
    pub updated_at: String,
}

/// One lane outcome from `POST /containers/documents/query`.
#[derive(Debug, Clone)]
pub enum ContainerDocumentLaneResult {
    /// Document listing page (`items` for full lanes, `heads` for `headsOnly`).
    Page {
        /// Matching request `laneId`.
        lane_id: String,
        /// Full document summaries (empty when `headsOnly`).
        items: Vec<ContainerDocumentSummaryWire>,
        /// Compact heads (present iff `headsOnly`).
        heads: Option<Vec<ContainerDocumentHeadWire>>,
        /// Unlink tombstones.
        tombstones: Vec<ContainerDocumentTombstoneWire>,
        /// Whether more pages follow.
        has_more: bool,
        /// Next watermark cursor, if any.
        next_watermark: Option<SyncWatermarkWire>,
    },
    /// Lane-local failure (`403` / `404` / `409`).
    Failure {
        /// Matching request `laneId`.
        lane_id: String,
        /// Structured lane failure.
        failure: ContainerLaneFailure,
    },
}

/// Maximum pages crawled in a single lane pass (guards against buggy/malicious
/// infinite `hasMore: true` server loops).
pub const MAX_LANE_CRAWL_PAGES: usize = 1024;

/// Summary returned by [`super::containers::crawl_container_parent_lane`].
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct ParentLaneCrawlOutcome {
    /// Containers hydrated or updated locally.
    pub hydrated_container_ids: Vec<String>,
    /// Containers skipped due to an active tombstone fence.
    pub fenced_container_ids: Vec<String>,
    /// Containers tombstoned and cascaded locally.
    pub tombstoned_container_ids: Vec<String>,
    /// Non-fatal lane refusal (e.g. `403`, `404 container_not_found`, `409`).
    pub lane_failure: Option<ContainerLaneFailure>,
    /// Total pages consumed.
    pub pages_fetched: usize,
}

/// Summary returned by [`super::containers::crawl_container_document_lane`].
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct DocumentLaneCrawlOutcome {
    /// Server document IDs discovered or updated.
    pub discovered_document_ids: Vec<String>,
    /// Server document IDs unlinked from this container via tombstone.
    pub unlinked_document_ids: Vec<String>,
    /// Whether the caller's revalidation revision was settled via CAS.
    pub revalidation_settled: bool,
    /// Non-fatal lane refusal (`403`, `404`, `409`).
    pub lane_failure: Option<ContainerLaneFailure>,
    /// Total pages consumed.
    pub pages_fetched: usize,
}

pub(super) fn build_discovered_document_record(
    app_kind: &str,
    local_id: String,
    item: &ContainerDocumentSummaryWire,
    now_iso: &str,
) -> tearleads_client::repos::documents::DocumentRecord {
    tearleads_client::repos::documents::DocumentRecord {
        app_kind: app_kind.to_owned(),
        local_id,
        document_id: Some(item.id.clone()),
        access_epoch: item.current_access_epoch,
        access_state_hash: Some(item.current_access_state_hash.clone()),
        effective_access_level: item.effective_access_level.clone(),
        last_commit_lsn: None,
        pending_base_version: None,
        pull_continuation: None,
        peer_salt: None,
        committed_version: None,
        recovery_generation: 0,
        recovery_document_id: None,
        snapshot_end_version: String::new(),
        restored_from_backup: false,
        sync_failure: tearleads_client::repos::documents::DocumentSyncFailure::None,
        updated_at: now_iso.to_owned(),
    }
}

pub(super) fn build_hydrated_container_record(
    item: &ContainerSummaryWire,
    existing: Option<&tearleads_client::repos::containers::ContainerRecord>,
    is_root_lane: bool,
    now_iso: &str,
) -> tearleads_client::repos::containers::ContainerRecord {
    tearleads_client::repos::containers::ContainerRecord {
        id: item.id.clone(),
        organization_id: item.organization_id.clone(),
        parent_id: item.parent_id.clone(),
        metadata_document_id: Some(item.metadata_document_id.clone()),
        system_slot: item.system_slot.clone(),
        display_name: existing.and_then(|c| c.display_name.clone()),
        icon: existing.and_then(|c| c.icon.clone()),
        effective_access_level: item.effective_access_level.clone(),
        root_lane_member: is_root_lane || existing.is_some_and(|c| c.root_lane_member),
        local_created_at: existing
            .map_or_else(|| now_iso.to_owned(), |c| c.local_created_at.clone()),
        local_updated_at: now_iso.to_owned(),
        server_created_at: Some(item.created_at.clone()),
        server_updated_at: Some(item.updated_at.clone()),
    }
}
