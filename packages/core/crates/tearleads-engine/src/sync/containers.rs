//! Container parent-lane and document-lane discovery crawlers over SQLite
//! repositories (`containers`, `container_hydration_tombstones`,
//! `container_sync_watermarks`, `document_lane_revalidations`, `documents`).
//!
//! Enforces:
//! - `ContainerTombstoneRecovery.tla`: `Deleted` tombstones never resurrect;
//!   `AccessRevoked` tombstones block stale listings until cleared via
//!   generation-checked `clear_container_tombstone_if_generation` on an item
//!   carrying a verified `restorationId`.
//! - `DiscoveryLaneResumption.tla`: discovered containers record owed
//!   `document_lane_revalidations` BEFORE advancing the parent watermark
//!   (`UnappliedLaneIsOwed`), and document lanes settle their revalidation
//!   revision only after completing all pages (`SettledLaneIsApplied`).

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort, SqlValue, StoragePort};
use tearleads_client::repos::containers::{
    ContainerRecord, TombstoneReason, clear_container_tombstone_if_generation,
    delete_containers_cascade, get_container, get_container_tombstone, record_container_tombstone,
    upsert_container,
};
use tearleads_client::repos::documents::{
    DocumentRecord, DocumentSyncFailure, find_document_by_server_id,
    replace_document_container_links, upsert_document,
};
use tearleads_client::repos::run_in_savepoint;
use tearleads_client::repos::watermarks::{
    ContainerSyncLane, ContainerSyncWatermark, DocumentLaneRevalidation,
    get_container_sync_watermark, request_document_lane_revalidations,
    save_container_sync_watermark, settle_document_lane_revalidation,
};

use super::SyncError;
pub use super::containers_wire::{
    ContainerDocumentHeadWire, ContainerDocumentLaneRequest, ContainerDocumentLaneResult,
    ContainerDocumentSummaryWire, ContainerDocumentTombstoneWire, ContainerLaneFailure,
    ContainerParentIdItemWire, ContainerParentLaneRequest, ContainerParentLaneResult,
    ContainerSummaryWire, ContainerTombstoneWire, DEFAULT_CONTAINER_READ_LANE_LIMIT,
    MAX_CONTAINER_READ_BATCH_LIMIT, MAX_CONTAINER_READ_LANES, SyncWatermarkWire,
    query_container_document_lanes, query_container_parent_lanes,
};
use super::http::SyncHttpClient;

/// Maximum pages crawled in a single lane pass (guards against buggy/malicious
/// infinite `hasMore: true` server loops).
pub const MAX_LANE_CRAWL_PAGES: usize = 1024;

/// Summary returned by [`crawl_container_parent_lane`].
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

/// Summary returned by [`crawl_container_document_lane`].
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

/// Crawls one container parent lane (`None` = root lane, `Some(id)` = child lane)
/// to exhaustion from its persisted watermark, enforcing tombstone fences and
/// recording owed document-lane revalidations atomically with watermark updates.
///
/// # Errors
/// Returns [`SyncError`] on HTTP failure, protocol violation, pagination overflow,
/// or SQLite repository error (such as cross-org ownership mismatch).
pub fn crawl_container_parent_lane<S, H, K>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    parent_id: Option<&str>,
    revalidation_revision: &str,
    now_iso: &str,
) -> Result<ParentLaneCrawlOutcome, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let lane_key = ContainerSyncLane::Parent(parent_id.map(str::to_owned));
    let mut watermark =
        get_container_sync_watermark(storage, &lane_key)?.map(|wm| SyncWatermarkWire {
            id: wm.watermark_id,
            updated_at: wm.watermark_updated_at,
        });
    let lane_id = parent_id.map_or_else(|| "root".to_owned(), |p| format!("parent:{p}"));
    let mut outcome = ParentLaneCrawlOutcome::default();

    for _ in 0..MAX_LANE_CRAWL_PAGES {
        let results = query_container_parent_lanes(
            client,
            &[ContainerParentLaneRequest {
                lane_id: lane_id.clone(),
                parent_id: parent_id.map(str::to_owned),
                watermark: watermark.clone(),
                limit: Some(DEFAULT_CONTAINER_READ_LANE_LIMIT),
                ids_only: false,
            }],
        )?;
        let Some(first) = results.into_iter().next() else {
            return Err(SyncError::Protocol(
                "parent-lanes query returned empty results".to_owned(),
            ));
        };
        outcome.pages_fetched += 1;

        match first {
            ContainerParentLaneResult::Failure { failure, .. } => {
                if failure.is_authoritative_not_found()
                    && let Some(pid) = parent_id
                {
                    let _ = record_container_tombstone(
                        storage,
                        pid,
                        TombstoneReason::Deleted,
                        now_iso,
                    )?;
                    delete_containers_cascade(storage, &[pid])?;
                }
                outcome.lane_failure = Some(failure);
                return Ok(outcome);
            }
            ContainerParentLaneResult::IdsPage { .. } => {
                return Err(SyncError::Protocol(
                    "unexpected idsPage during full parent-lane crawl".to_owned(),
                ));
            }
            ContainerParentLaneResult::Page {
                items,
                tombstones,
                has_more,
                next_watermark,
                ..
            } => {
                apply_parent_lane_page(
                    storage,
                    &lane_key,
                    parent_id.is_none(),
                    &items,
                    &tombstones,
                    next_watermark.as_ref(),
                    revalidation_revision,
                    now_iso,
                    &mut outcome,
                )?;
                if !has_more {
                    return Ok(outcome);
                }
                let Some(next) = next_watermark else {
                    return Err(SyncError::Protocol(
                        "parent lane returned hasMore: true without nextWatermark".to_owned(),
                    ));
                };
                if watermark.as_ref() == Some(&next) {
                    return Err(SyncError::Protocol(
                        "parent lane watermark failed to advance across pages".to_owned(),
                    ));
                }
                watermark = Some(next);
            }
        }
    }

    Err(SyncError::Protocol(format!(
        "parent lane crawl exceeded {MAX_LANE_CRAWL_PAGES} pages"
    )))
}

#[allow(clippy::too_many_arguments)]
fn apply_parent_lane_page<S: StoragePort + ?Sized>(
    storage: &mut S,
    lane_key: &ContainerSyncLane,
    is_root_lane: bool,
    items: &[ContainerSummaryWire],
    tombstones: &[ContainerTombstoneWire],
    next_watermark: Option<&SyncWatermarkWire>,
    revalidation_revision: &str,
    now_iso: &str,
    outcome: &mut ParentLaneCrawlOutcome,
) -> Result<(), SyncError> {
    let mut page_hydrated = Vec::new();
    let mut page_fenced = Vec::new();
    let mut page_tombstoned = Vec::new();

    run_in_savepoint(storage, "apply_parent_lane", |tx| {
        if !tombstones.is_empty() {
            let mut cascade_ids = Vec::with_capacity(tombstones.len());
            for tomb in tombstones {
                let _ = record_container_tombstone(
                    tx,
                    &tomb.container_id,
                    tomb.reason,
                    &tomb.updated_at,
                )?;
                cascade_ids.push(tomb.container_id.as_str());
                page_tombstoned.push(tomb.container_id.clone());
            }
            delete_containers_cascade(tx, &cascade_ids)?;
        }

        let mut owed = Vec::new();
        for item in items {
            if let Some(tomb) = get_container_tombstone(tx, &item.id)?
                && !tomb.cleared
            {
                let may_restore =
                    tomb.reason == TombstoneReason::AccessRevoked && item.restoration_id.is_some();
                if !may_restore
                    || !clear_container_tombstone_if_generation(tx, &item.id, tomb.generation)?
                {
                    page_fenced.push(item.id.clone());
                    continue;
                }
            }
            let existing = get_container(tx, &item.id)?;
            upsert_container(
                tx,
                &ContainerRecord {
                    id: item.id.clone(),
                    organization_id: item.organization_id.clone(),
                    parent_id: item.parent_id.clone(),
                    metadata_document_id: Some(item.metadata_document_id.clone()),
                    system_slot: item.system_slot.clone(),
                    display_name: existing.as_ref().and_then(|c| c.display_name.clone()),
                    icon: existing.as_ref().and_then(|c| c.icon.clone()),
                    effective_access_level: item.effective_access_level.clone(),
                    root_lane_member: is_root_lane
                        || existing.as_ref().is_some_and(|c| c.root_lane_member),
                    local_created_at: existing
                        .as_ref()
                        .map_or_else(|| now_iso.to_owned(), |c| c.local_created_at.clone()),
                    local_updated_at: now_iso.to_owned(),
                    server_created_at: Some(item.created_at.clone()),
                    server_updated_at: Some(item.updated_at.clone()),
                },
            )?;
            owed.push(DocumentLaneRevalidation {
                container_id: item.id.clone(),
                revision: revalidation_revision.to_owned(),
                requested_at: now_iso.to_owned(),
            });
            page_hydrated.push(item.id.clone());
        }
        // Record owed document-lane revalidations BEFORE advancing parent watermark
        // (`DiscoveryLaneResumption.tla`: `UnappliedLaneIsOwed`).
        request_document_lane_revalidations(tx, &owed)?;

        if let Some(wm) = next_watermark {
            let _ = save_container_sync_watermark(
                tx,
                lane_key,
                &ContainerSyncWatermark {
                    watermark_updated_at: wm.updated_at.clone(),
                    watermark_id: wm.id.clone(),
                    updated_at: now_iso.to_owned(),
                },
                Some(now_iso),
            )?;
        }
        Ok(())
    })?;

    outcome.hydrated_container_ids.extend(page_hydrated);
    outcome.fenced_container_ids.extend(page_fenced);
    outcome.tombstoned_container_ids.extend(page_tombstoned);
    Ok(())
}

/// Crawls one container's document listing lane to exhaustion from its persisted
/// watermark, upserting discovered document heads, applying unlink tombstones,
/// advancing the lane watermark, and settling `revalidation_revision` via CAS
/// upon completion (`DiscoveryLaneResumption.tla`: `SettledLaneIsApplied`).
///
/// # Errors
/// Returns [`SyncError`] on HTTP failure, protocol violation, pagination overflow,
/// or repository error.
pub fn crawl_container_document_lane<S, H, K>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    container_id: &str,
    app_kind: &str,
    revalidation_revision: Option<&str>,
    now_iso: &str,
) -> Result<DocumentLaneCrawlOutcome, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let lane_key = ContainerSyncLane::Documents(container_id.to_owned());
    let mut watermark =
        get_container_sync_watermark(storage, &lane_key)?.map(|wm| SyncWatermarkWire {
            id: wm.watermark_id,
            updated_at: wm.watermark_updated_at,
        });
    let lane_id = format!("docs:{container_id}");
    let mut outcome = DocumentLaneCrawlOutcome::default();

    for _ in 0..MAX_LANE_CRAWL_PAGES {
        let results = query_container_document_lanes(
            client,
            &[ContainerDocumentLaneRequest {
                lane_id: lane_id.clone(),
                container_id: container_id.to_owned(),
                watermark: watermark.clone(),
                limit: Some(DEFAULT_CONTAINER_READ_LANE_LIMIT),
                heads_only: false,
            }],
            None,
        )?;
        let Some(first) = results.into_iter().next() else {
            return Err(SyncError::Protocol(
                "document-lanes query returned empty results".to_owned(),
            ));
        };
        outcome.pages_fetched += 1;

        match first {
            ContainerDocumentLaneResult::Failure { failure, .. } => {
                if failure.is_authoritative_not_found() {
                    let _ = record_container_tombstone(
                        storage,
                        container_id,
                        TombstoneReason::Deleted,
                        now_iso,
                    )?;
                    delete_containers_cascade(storage, &[container_id])?;
                }
                outcome.lane_failure = Some(failure);
                return Ok(outcome);
            }
            ContainerDocumentLaneResult::Page {
                items,
                tombstones,
                has_more,
                next_watermark,
                ..
            } => {
                apply_document_lane_page(
                    storage,
                    &lane_key,
                    app_kind,
                    &items,
                    &tombstones,
                    next_watermark.as_ref(),
                    now_iso,
                    &mut outcome,
                )?;
                if !has_more {
                    if let Some(rev) = revalidation_revision {
                        outcome.revalidation_settled =
                            settle_document_lane_revalidation(storage, container_id, rev)?;
                    }
                    return Ok(outcome);
                }
                let Some(next) = next_watermark else {
                    return Err(SyncError::Protocol(
                        "document lane returned hasMore: true without nextWatermark".to_owned(),
                    ));
                };
                if watermark.as_ref() == Some(&next) {
                    return Err(SyncError::Protocol(
                        "document lane watermark failed to advance across pages".to_owned(),
                    ));
                }
                watermark = Some(next);
            }
        }
    }

    Err(SyncError::Protocol(format!(
        "document lane crawl exceeded {MAX_LANE_CRAWL_PAGES} pages"
    )))
}

#[allow(clippy::too_many_arguments)]
fn apply_document_lane_page<S: StoragePort + ?Sized>(
    storage: &mut S,
    lane_key: &ContainerSyncLane,
    app_kind: &str,
    items: &[ContainerDocumentSummaryWire],
    tombstones: &[ContainerDocumentTombstoneWire],
    next_watermark: Option<&SyncWatermarkWire>,
    now_iso: &str,
    outcome: &mut DocumentLaneCrawlOutcome,
) -> Result<(), SyncError> {
    let mut page_discovered = Vec::new();
    let mut page_unlinked = Vec::new();

    run_in_savepoint(storage, "apply_doc_lane", |tx| {
        for item in items {
            let existing = find_document_by_server_id(tx, app_kind, &item.id)?;
            let local_id = existing
                .as_ref()
                .map_or_else(|| item.id.clone(), |d| d.local_id.clone());
            let record = match existing {
                Some(mut doc) => {
                    doc.access_epoch = item.current_access_epoch.max(doc.access_epoch);
                    doc.access_state_hash = Some(item.current_access_state_hash.clone());
                    doc.effective_access_level
                        .clone_from(&item.effective_access_level);
                    now_iso.clone_into(&mut doc.updated_at);
                    doc
                }
                None => DocumentRecord {
                    app_kind: app_kind.to_owned(),
                    local_id: local_id.clone(),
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
                    sync_failure: DocumentSyncFailure::None,
                    updated_at: now_iso.to_owned(),
                },
            };
            let _ = upsert_document(tx, &record)?;
            let link_refs: Vec<&str> = item
                .linked_container_ids
                .iter()
                .map(String::as_str)
                .collect();
            replace_document_container_links(tx, &local_id, &link_refs, now_iso)?;
            page_discovered.push(item.id.clone());
        }

        for tomb in tombstones {
            if let Some(existing) = find_document_by_server_id(tx, app_kind, &tomb.document_id)? {
                let _ = tx.exec(&tearleads_client::ports::SqlQuery {
                    sql: r#"DELETE FROM "document_container_projection"
                            WHERE document_id = ?1 AND container_id = ?2"#
                        .to_owned(),
                    bindings: vec![
                        SqlValue::Text(existing.local_id),
                        SqlValue::Text(tomb.container_id.clone()),
                    ],
                })?;
            }
            page_unlinked.push(tomb.document_id.clone());
        }

        if let Some(wm) = next_watermark {
            let _ = save_container_sync_watermark(
                tx,
                lane_key,
                &ContainerSyncWatermark {
                    watermark_updated_at: wm.updated_at.clone(),
                    watermark_id: wm.id.clone(),
                    updated_at: now_iso.to_owned(),
                },
                Some(now_iso),
            )?;
        }
        Ok(())
    })?;

    outcome.discovered_document_ids.extend(page_discovered);
    outcome.unlinked_document_ids.extend(page_unlinked);
    Ok(())
}

/// Convenience helper for parsing an optional ISO timestamp from wire JSON.
#[must_use]
pub fn json_optional_str<'a>(val: &'a Value, field: &str) -> Option<&'a str> {
    val.get(field).and_then(Value::as_str)
}
