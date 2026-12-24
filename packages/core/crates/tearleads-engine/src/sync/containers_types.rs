//! Wire types, crawl outcomes, and hydrated SQLite record builders for
//! container parent-lane and document-lane discovery
//! (`POST /containers/parent-lanes/query` and `POST /containers/documents/query`).

use serde_json::Value;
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
        crate::json_obj! { "id": &self.id, "updatedAt": &self.updated_at }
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
    /// Server hint indicating whether this container has accessible child containers.
    pub has_child_containers: bool,
    /// Server-advertised metadata document update count (`0` when absent or empty).
    pub metadata_update_count: i64,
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
    /// Hydrated containers reported by the server as having child containers.
    pub child_crawl_container_ids: Vec<String>,
    /// Hydrated `(container_id, metadata_document_id)` pairs whose metadata
    /// document update count is ahead of local processed progress.
    pub metadata_sync_container_ids: Vec<(String, String)>,
    /// Containers skipped due to an active tombstone fence.
    pub fenced_container_ids: Vec<String>,
    /// Whether one of them now owes a read of its signed state.
    pub owes_restoration: bool,
    /// Containers tombstoned and cascaded locally.
    pub tombstoned_container_ids: Vec<String>,
    /// Whether any non-terminal parked `container.create` intent (`Unavailable`,
    /// `Blocked`, or `Denied`) was atomically reset back to `pending` when its
    /// container hydrated live.
    pub woken_create_intents: bool,
    /// Whether any container effective access level or root-lane membership changed.
    pub access_changed: bool,
    /// Number of `documents` rows whose `effective_access_level` changed locally.
    pub updated_document_count: usize,
    /// `Roster Profiles` containers promoted to `"admin"` needing a fresh document crawl.
    pub roster_profile_admin_promoted_ids: Vec<String>,
    /// Non-fatal lane refusal (e.g. `403`, `404 container_not_found`, `409`).
    pub lane_failure: Option<ContainerLaneFailure>,
    /// Total pages consumed.
    pub pages_fetched: usize,
}

/// Summary returned by [`super::containers::crawl_container_document_lane`].
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct DocumentLaneCrawlOutcome {
    /// Server document IDs that have to sync.
    pub discovered_document_ids: Vec<String>,
    /// Server document IDs that a tombstone hides in this container, or that are
    /// listed here without a link, until their signed heads are read.
    pub unplaced_document_ids: Vec<String>,
    /// Whether the caller's revalidation revision was settled via CAS.
    pub revalidation_settled: bool,
    /// Non-fatal lane refusal (`403`, `404`, `409`).
    pub lane_failure: Option<ContainerLaneFailure>,
    /// Total pages consumed.
    pub pages_fetched: usize,
    /// Pages whose mutations were applied to SQLite (strictly less than
    /// `pages_fetched` when a page failed or was skipped due to a tombstone).
    pub applied_pages: usize,
    /// True once any page in this crawl skipped a listing or tombstone due to a
    /// replayable `document.placement` intent, or a listing of a document that
    /// this device has yet to create; later pages keep holding the durable lane
    /// watermark back so the skipped item is not lost.
    pub skipped_for_placement: bool,
    /// True when discovery left a pending local create to the verified 409 retry
    /// path, or met a replayable `document.placement` intent of a document made
    /// here, so the runtime should wake the local-intent replay lane.
    pub wake_local_intents: bool,
}

/// The row of a listed document that this device has never read. It claims no
/// epoch and no head, and `effective_access_level` is that of the folder.
pub(super) fn build_discovered_document_record(
    app_kind: &str,
    item: &ContainerDocumentSummaryWire,
    effective_access_level: String,
    peer_salt: &str,
    now_iso: &str,
) -> tearleads_client::repos::documents::DocumentRecord {
    tearleads_client::repos::documents::DocumentRecord {
        app_kind: app_kind.to_owned(),
        local_id: item.id.clone(),
        document_id: Some(item.id.clone()),
        access_epoch: 1,
        access_state_hash: None,
        effective_access_level,
        last_commit_lsn: None,
        pending_base_version: None,
        pull_continuation: None,
        peer_salt: Some(peer_salt.to_owned()),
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

/// Parses an RFC 3339 / ISO-8601 timestamp (`YYYY-MM-DDTHH:MM:SS[.frac](Z|±HH:MM)`)
/// into `(unix_seconds, nanoseconds)` for precision-normalized ordering.
pub(crate) fn parse_iso8601_utc_nanos(raw: &str) -> Option<(i64, u32)> {
    let b = raw.as_bytes();
    if b.len() < 20 || b.get(4) != Some(&b'-') || b.get(7) != Some(&b'-') {
        return None;
    }
    let sep = *b.get(10)?;
    if sep != b'T' && sep != b't' && sep != b' ' {
        return None;
    }
    if b.get(13) != Some(&b':') || b.get(16) != Some(&b':') {
        return None;
    }
    let year = parse_ascii_digits_i64(raw.get(0..4)?)?;
    let month = parse_ascii_digits_u32(raw.get(5..7)?)?;
    let day = parse_ascii_digits_u32(raw.get(8..10)?)?;
    let hour = parse_ascii_digits_i64(raw.get(11..13)?)?;
    let min = parse_ascii_digits_i64(raw.get(14..16)?)?;
    let sec = parse_ascii_digits_i64(raw.get(17..19)?)?;
    if !(1..=12).contains(&month)
        || day == 0
        || day > days_in_gregorian_month(year, month)
        || hour > 23
        || min > 59
        || sec > 60
    {
        return None;
    }
    let rest = raw.get(19..)?;
    let (frac_part, tz_part) = if let Some(after_dot) = rest.strip_prefix('.') {
        let digits_len = after_dot.bytes().take_while(u8::is_ascii_digit).count();
        if digits_len == 0 {
            return None;
        }
        (after_dot.get(..digits_len)?, after_dot.get(digits_len..)?)
    } else {
        ("", rest)
    };
    let mut nanos = 0_u32;
    let mut place = 100_000_000_u32;
    for digit in frac_part.bytes().take(9) {
        nanos += u32::from(digit - b'0') * place;
        place /= 10;
    }
    let tz_offset_secs: i64 = if tz_part == "Z" || tz_part == "z" {
        0
    } else if tz_part.len() == 6 && tz_part.as_bytes().get(3) == Some(&b':') {
        let sign: i64 = match tz_part.as_bytes().first()? {
            b'+' => 1,
            b'-' => -1,
            _ => return None,
        };
        let tz_h = parse_ascii_digits_i64(tz_part.get(1..3)?)?;
        let tz_m = parse_ascii_digits_i64(tz_part.get(4..6)?)?;
        if tz_h > 23 || tz_m > 59 {
            return None;
        }
        sign * (tz_h * 3600 + tz_m * 60)
    } else {
        return None;
    };
    let y = year - i64::from(month <= 2);
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let m = i64::from(month);
    let doy = (153 * (m + if m > 2 { -3 } else { 9 }) + 2) / 5 + i64::from(day) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days_since_epoch = era * 146_097 + doe - 719_468;
    let secs = days_since_epoch * 86_400 + hour * 3600 + min * 60 + sec - tz_offset_secs;
    Some((secs, nanos))
}

/// Returns `true` iff `candidate` is strictly newer than `baseline` (normalizing
/// RFC 3339 / ISO-8601 timestamps across fractional precision and offsets, with
/// lexicographical fallback only if either string is non-ISO).
pub(super) fn iso_timestamp_is_strictly_newer(candidate: &str, baseline: &str) -> bool {
    match (
        parse_iso8601_utc_nanos(candidate),
        parse_iso8601_utc_nanos(baseline),
    ) {
        (Some(a), Some(b)) => a > b,
        _ => candidate > baseline,
    }
}

const fn days_in_gregorian_month(year: i64, month: u32) -> u32 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if (year % 4 == 0 && year % 100 != 0) || year % 400 == 0 {
                29
            } else {
                28
            }
        }
        _ => 0,
    }
}

fn parse_ascii_digits_i64(slice: &str) -> Option<i64> {
    if slice.is_empty() || !slice.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    slice.parse().ok()
}

fn parse_ascii_digits_u32(slice: &str) -> Option<u32> {
    if slice.is_empty() || !slice.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    slice.parse().ok()
}

#[cfg(test)]
#[path = "containers_types_tests.rs"]
mod tests;
