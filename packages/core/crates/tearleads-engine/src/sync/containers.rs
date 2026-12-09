//! Container parent-lane and document-lane discovery crawlers over SQLite
//! repositories (`containers`, `container_hydration_tombstones`,
//! `container_sync_watermarks`, `document_lane_revalidations`, `documents`).
//!
//! Enforces:
//! - `ContainerTombstoneRecovery.tla`: unsigned listing tombstones and unsigned
//!   `404 container_not_found` responses quarantine the root and every cached
//!   descendant with `AccessRevoked` fences while strictly preserving
//!   `local_intents`, `documents` metadata, and `container_restoration` receipts;
//!   explicit `Deleted` tombstones never resurrect; `AccessRevoked` fences only
//!   clear via generation-checked `clear_container_tombstone_if_generation` on an
//!   item carrying a fresh (non-replayed) 64-hex `restorationId` receipt.
//! - `DiscoveryLaneResumption.tla`: discovered containers record owed
//!   `document_lane_revalidations` BEFORE advancing the parent watermark
//!   (`UnappliedLaneIsOwed`), and document lanes settle their revalidation
//!   revision only after completing all pages (`SettledLaneIsApplied`).

use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_client::repos::containers::{
    TombstoneReason, clear_container_tombstone_if_generation, get_container,
    get_container_tombstone, quarantine_containers_discovery, upsert_container,
};
use tearleads_client::repos::documents::{
    find_document_by_server_id, get_document, replace_document_container_links,
    unlink_document_container, upsert_document,
};
use tearleads_client::repos::watermarks::{
    ContainerSyncLane, ContainerSyncWatermark, DocumentLaneRevalidation,
    get_container_sync_watermark, request_document_lane_revalidations,
    save_container_sync_watermark, settle_document_lane_revalidation,
};
use tearleads_client::repos::{RepoError, run_in_savepoint};

use super::SyncError;
pub use super::containers_types::{
    DocumentLaneCrawlOutcome, MAX_LANE_CRAWL_PAGES, ParentLaneCrawlOutcome,
};
use super::containers_types::{build_discovered_document_record, build_hydrated_container_record};
pub use super::containers_wire::{
    ContainerDocumentHeadWire, ContainerDocumentLaneRequest, ContainerDocumentLaneResult,
    ContainerDocumentSummaryWire, ContainerDocumentTombstoneWire, ContainerLaneFailure,
    ContainerParentIdItemWire, ContainerParentLaneRequest, ContainerParentLaneResult,
    ContainerSummaryWire, ContainerTombstoneWire, DEFAULT_CONTAINER_READ_LANE_LIMIT,
    MAX_CONTAINER_READ_BATCH_LIMIT, MAX_CONTAINER_READ_LANES, SyncWatermarkWire,
    query_container_document_lanes, query_container_parent_lanes,
};
use super::http::SyncHttpClient;

fn quarantine_authoritative_404<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
    now_iso: &str,
) -> Result<(), SyncError> {
    let _ = quarantine_containers_discovery(storage, &[(container_id, now_iso)])?;
    Ok(())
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
            ContainerParentLaneResult::Failure {
                lane_id: resp_lane,
                failure,
            } => {
                if resp_lane != lane_id {
                    return Err(SyncError::Protocol(format!(
                        "parent-lane response laneId {resp_lane} != requested {lane_id}"
                    )));
                }
                if failure.is_authoritative_not_found()
                    && let Some(pid) = parent_id
                {
                    quarantine_authoritative_404(storage, pid, now_iso)?;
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
                lane_id: resp_lane,
                items,
                tombstones,
                has_more,
                next_watermark,
            } => {
                if resp_lane != lane_id {
                    return Err(SyncError::Protocol(format!(
                        "parent-lane response laneId {resp_lane} != requested {lane_id}"
                    )));
                }
                apply_parent_lane_page(
                    storage,
                    &lane_key,
                    parent_id,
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
    expected_parent_id: Option<&str>,
    items: &[ContainerSummaryWire],
    tombstones: &[ContainerTombstoneWire],
    next_watermark: Option<&SyncWatermarkWire>,
    revalidation_revision: &str,
    now_iso: &str,
    outcome: &mut ParentLaneCrawlOutcome,
) -> Result<(), SyncError> {
    let is_root_lane = expected_parent_id.is_none();
    for item in items {
        if item.parent_id.as_deref() != expected_parent_id {
            return Err(SyncError::Protocol(format!(
                "container {} parentId {:?} disagrees with requested parent lane {:?}",
                item.id, item.parent_id, expected_parent_id
            )));
        }
    }
    for tomb in tombstones {
        if tomb.parent_id.as_deref() != expected_parent_id {
            return Err(SyncError::Protocol(format!(
                "container tombstone {} parentId {:?} disagrees with requested parent lane {:?}",
                tomb.container_id, tomb.parent_id, expected_parent_id
            )));
        }
    }
    let mut page_hydrated = Vec::new();
    let mut page_fenced = Vec::new();
    let mut page_tombstoned = Vec::new();

    run_in_savepoint(storage, "apply_parent_lane", |tx| {
        if !tombstones.is_empty() {
            let removals: Vec<(&str, &str)> = tombstones
                .iter()
                .map(|t| (t.container_id.as_str(), t.updated_at.as_str()))
                .collect();
            let quarantined = quarantine_containers_discovery(tx, &removals)?;
            page_tombstoned.extend(quarantined);
        }

        let mut owed = Vec::new();
        for item in items {
            if let Some(tomb) = get_container_tombstone(tx, &item.id)?
                && !tomb.cleared
            {
                let mut restored = false;
                if tomb.reason == TombstoneReason::AccessRevoked
                    && let Some(rid) = item.restoration_id.as_deref()
                {
                    let rest_lane = ContainerSyncLane::Restoration(item.id.clone());
                    let prev_receipt = get_container_sync_watermark(tx, &rest_lane)?;
                    let is_replayed = prev_receipt
                        .as_ref()
                        .is_some_and(|wm| wm.watermark_id == rid);
                    if !is_replayed
                        && clear_container_tombstone_if_generation(tx, &item.id, tomb.generation)?
                    {
                        let _ = save_container_sync_watermark(
                            tx,
                            &rest_lane,
                            &ContainerSyncWatermark {
                                watermark_updated_at: item.updated_at.clone(),
                                watermark_id: rid.to_owned(),
                                updated_at: now_iso.to_owned(),
                            },
                            Some(now_iso),
                        )?;
                        restored = true;
                    }
                }
                if !restored {
                    page_fenced.push(item.id.clone());
                    continue;
                }
            }
            let existing = get_container(tx, &item.id)?;
            upsert_container(
                tx,
                &build_hydrated_container_record(item, existing.as_ref(), is_root_lane, now_iso),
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
            ContainerDocumentLaneResult::Failure {
                lane_id: resp_lane,
                failure,
            } => {
                if resp_lane != lane_id {
                    return Err(SyncError::Protocol(format!(
                        "document-lane response laneId {resp_lane} != requested {lane_id}"
                    )));
                }
                if failure.is_authoritative_not_found() {
                    quarantine_authoritative_404(storage, container_id, now_iso)?;
                }
                outcome.lane_failure = Some(failure);
                return Ok(outcome);
            }
            ContainerDocumentLaneResult::Page {
                lane_id: resp_lane,
                items,
                tombstones,
                has_more,
                next_watermark,
                ..
            } => {
                if resp_lane != lane_id {
                    return Err(SyncError::Protocol(format!(
                        "document-lane response laneId {resp_lane} != requested {lane_id}"
                    )));
                }
                apply_document_lane_page(
                    storage,
                    container_id,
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
    container_id: &str,
    lane_key: &ContainerSyncLane,
    app_kind: &str,
    items: &[ContainerDocumentSummaryWire],
    tombstones: &[ContainerDocumentTombstoneWire],
    next_watermark: Option<&SyncWatermarkWire>,
    now_iso: &str,
    outcome: &mut DocumentLaneCrawlOutcome,
) -> Result<(), SyncError> {
    for item in items {
        if !item.linked_container_ids.iter().any(|c| c == container_id) {
            return Err(SyncError::Protocol(format!(
                "document {} on container lane {container_id} omitted {container_id} from linkedContainerIds",
                item.id
            )));
        }
    }
    for tomb in tombstones {
        if tomb.container_id != container_id {
            return Err(SyncError::Protocol(format!(
                "document tombstone {} containerId {} disagrees with requested document lane {container_id}",
                tomb.document_id, tomb.container_id
            )));
        }
    }
    let mut page_discovered = Vec::new();
    let mut page_unlinked = Vec::new();

    run_in_savepoint(storage, "apply_doc_lane", |tx| {
        for item in items {
            let existing = find_document_by_server_id(tx, app_kind, &item.id)?;
            let (local_id, record, update_links) = if let Some(mut doc) = existing {
                let is_fresh = item.current_access_epoch >= doc.access_epoch;
                if is_fresh {
                    doc.access_epoch = item.current_access_epoch;
                    doc.access_state_hash = Some(item.current_access_state_hash.clone());
                    doc.effective_access_level
                        .clone_from(&item.effective_access_level);
                }
                now_iso.clone_into(&mut doc.updated_at);
                (doc.local_id.clone(), doc, is_fresh)
            } else {
                if get_document(tx, app_kind, &item.id)?.is_some() {
                    return Err(RepoError::InvalidInput(format!(
                        "discovered document {} collides with existing local row ({app_kind}, {})",
                        item.id, item.id
                    )));
                }
                let doc =
                    build_discovered_document_record(app_kind, item.id.clone(), item, now_iso);
                (item.id.clone(), doc, true)
            };
            let _ = upsert_document(tx, &record)?;
            if update_links {
                let link_refs: Vec<&str> = item
                    .linked_container_ids
                    .iter()
                    .map(String::as_str)
                    .collect();
                replace_document_container_links(tx, &local_id, &link_refs, now_iso)?;
            }
            page_discovered.push(item.id.clone());
        }

        for tomb in tombstones {
            if let Some(existing) = find_document_by_server_id(tx, app_kind, &tomb.document_id)? {
                unlink_document_container(tx, &existing.local_id, &tomb.container_id)?;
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
