//! Savepoint-atomic page application helpers for container parent-lane and
//! document-lane discovery crawlers.

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::containers::{
    TombstoneReason, clear_container_tombstone_if_generation, get_container,
    get_container_tombstone, quarantine_containers_discovery, upsert_container,
};
use tearleads_client::repos::documents::get_document;
use tearleads_client::repos::history::list_queued_history_updates;
use tearleads_client::repos::verdicts::get_document_sync_progress;
use tearleads_client::repos::watermarks::{
    ContainerSyncLane, ContainerSyncWatermark, DocumentLaneRevalidation,
    delete_container_sync_watermark, get_container_sync_watermark,
    request_document_lane_revalidations, save_container_sync_watermark,
    touch_container_sync_watermark_checked_at,
};
use tearleads_client::repos::{RepoError, run_in_savepoint};

use super::SyncError;
use super::containers_types::{ParentLaneCrawlOutcome, build_hydrated_container_record};
use super::containers_wire::{ContainerSummaryWire, ContainerTombstoneWire, SyncWatermarkWire};

fn validate_parent_lane_entries(
    expected_parent_id: Option<&str>,
    items: &[ContainerSummaryWire],
    tombstones: &[ContainerTombstoneWire],
) -> Result<(), SyncError> {
    if expected_parent_id.is_none() {
        return validate_root_lane_parents(items, tombstones);
    }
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
    Ok(())
}

/// Returns `true` when `frontier` matches or semantically covers
/// `through_version` (matching TS `cursorCovers` / `satisfiesVersionVector`).
///
/// Exact string equality avoids decoding on matching strings and keeps
/// synthetic unit fixtures working; when `loro::VersionVector`'s `FxHashMap`
/// iteration order encodes equivalent frontiers to different base64 strings,
/// semantic Loro version-vector coverage is decisive.
pub(super) fn frontier_covers_through_version(
    frontier: &str,
    through_version: Option<&str>,
) -> bool {
    if frontier.is_empty() {
        return false;
    }
    let Some(through) = through_version.filter(|v| !v.is_empty()) else {
        return false;
    };
    if through == frontier {
        return true;
    }
    crate::crdt::satisfies_version_vector(Some(frontier), through).unwrap_or(false)
}

fn is_container_metadata_caught_up<S: StoragePort + ?Sized>(
    tx: &mut S,
    item: &ContainerSummaryWire,
) -> Result<bool, RepoError> {
    let meta_kind = crate::editing::CONTAINER_METADATA_APP_KIND;
    let meta_doc = get_document(tx, meta_kind, &item.id)?;
    let has_snapshot = meta_doc
        .as_ref()
        .is_some_and(|d| !d.snapshot_end_version.is_empty());
    if item.metadata_update_count == 0 {
        return Ok(has_snapshot);
    }
    Ok(has_snapshot
        && get_document_sync_progress(tx, meta_kind, &item.id)?.is_some_and(|prog| {
            prog.document_id == item.metadata_document_id
                && prog
                    .through_update_count
                    .is_some_and(|c| c >= item.metadata_update_count)
                && meta_doc.as_ref().is_some_and(|d| {
                    frontier_covers_through_version(
                        &d.snapshot_end_version,
                        prog.through_version.as_deref(),
                    )
                })
        })
        && list_queued_history_updates(tx, meta_kind, &item.id)?.is_empty())
}

#[allow(clippy::too_many_arguments)]
pub(super) fn apply_parent_lane_page<S: StoragePort + ?Sized>(
    storage: &mut S,
    lane_key: &ContainerSyncLane,
    expected_parent_id: Option<&str>,
    items: &[ContainerSummaryWire],
    tombstones: &[ContainerTombstoneWire],
    next_watermark: Option<&SyncWatermarkWire>,
    revalidation_revision: &str,
    now_iso: &str,
    outcome: &mut ParentLaneCrawlOutcome,
) -> Result<bool, SyncError> {
    let is_root_lane = expected_parent_id.is_none();
    validate_parent_lane_entries(expected_parent_id, items, tombstones)?;
    let mut page_hydrated = Vec::new();
    let mut page_child_crawls = Vec::new();
    let mut page_metadata_syncs = Vec::new();
    let mut page_fenced = Vec::new();
    let mut page_tombstoned = Vec::new();

    let applied = run_in_savepoint(storage, "apply_parent_lane", |tx| {
        let cleared_parent = match load_parent_lane_state(tx, expected_parent_id)? {
            ParentLaneGate::Fenced => return Ok(false),
            ParentLaneGate::Open(cleared) => cleared,
        };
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
            if !apply_container_fence_transition(
                tx,
                item,
                cleared_parent.as_ref().map(|(p, g)| (p.as_str(), *g)),
                now_iso,
            )? {
                page_fenced.push(item.id.clone());
                continue;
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
            if item.has_child_containers {
                page_child_crawls.push(item.id.clone());
            }
            if !item.metadata_document_id.is_empty() && !is_container_metadata_caught_up(tx, item)?
            {
                page_metadata_syncs.push((item.id.clone(), item.metadata_document_id.clone()));
            }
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
        } else {
            let _ = touch_container_sync_watermark_checked_at(tx, lane_key, now_iso)?;
        }
        Ok(true)
    })?;

    if applied {
        outcome.hydrated_container_ids.extend(page_hydrated);
        outcome.child_crawl_container_ids.extend(page_child_crawls);
        outcome
            .metadata_sync_container_ids
            .extend(page_metadata_syncs);
        outcome.fenced_container_ids.extend(page_fenced);
        outcome.tombstoned_container_ids.extend(page_tombstoned);
    }
    Ok(applied)
}

/// The root discovery lane (`parentId == null`) lists top-level roots AND every
/// directly granted nested container — including when an owner holds direct
/// grants on both a parent and its nested folder on the same page (matching
/// `listContainerRows.ts` and `containerEvents.ts`). Reject only impossible
/// self-parenting entries (`id == parentId`).
fn validate_root_lane_parents(
    items: &[ContainerSummaryWire],
    tombstones: &[ContainerTombstoneWire],
) -> Result<(), SyncError> {
    for item in items {
        if item.parent_id.as_deref() == Some(item.id.as_str()) {
            return Err(SyncError::Protocol(format!(
                "root-lane container {} cites itself as parentId",
                item.id
            )));
        }
    }
    for tomb in tombstones {
        if tomb.parent_id.as_deref() == Some(tomb.container_id.as_str()) {
            return Err(SyncError::Protocol(format!(
                "root-lane container tombstone {} cites itself as parentId",
                tomb.container_id
            )));
        }
    }
    Ok(())
}

enum ParentLaneGate {
    Fenced,
    Open(Option<(String, i64)>),
}

fn load_parent_lane_state<S: StoragePort + ?Sized>(
    tx: &mut S,
    expected_parent_id: Option<&str>,
) -> Result<ParentLaneGate, RepoError> {
    let Some(pid) = expected_parent_id else {
        return Ok(ParentLaneGate::Open(None));
    };
    let parent_tomb = get_container_tombstone(tx, pid)?;
    if parent_tomb.as_ref().is_some_and(|t| !t.cleared) {
        return Ok(ParentLaneGate::Fenced);
    }
    let cleared = match parent_tomb {
        Some(t) if t.cleared && get_container(tx, pid)?.is_some() => {
            Some((pid.to_owned(), t.generation))
        }
        _ => None,
    };
    Ok(ParentLaneGate::Open(cleared))
}

/// Closed local hydration-fence state assembled from `container_hydration_tombstones`,
/// `container_restoration`, and `container_quarantine_parent`.
enum ContainerFenceState {
    Live {
        last_receipt: Option<String>,
        has_marker: bool,
    },
    FencedDeleted,
    FencedRevoked {
        generation: i64,
        last_receipt: Option<String>,
        inherited_from: Option<(String, String)>,
    },
}

/// Pure transition outcome for one listed container item against its fence state.
enum ContainerFenceDecision {
    StayFenced,
    AllowLive {
        record_receipt: Option<String>,
        clear_marker: bool,
    },
    ClearViaOwnReceipt {
        generation: i64,
        receipt: String,
    },
    ClearViaParentRestoration {
        generation: i64,
    },
}

fn parse_generation_pair(raw: &str) -> Option<(i64, i64)> {
    let (child_str, parent_str) = raw.split_once(':')?;
    Some((child_str.parse().ok()?, parent_str.parse().ok()?))
}

/// Pure transition function governing container fence clearing and receipt
/// persistence (`ContainerTombstoneRecovery.tla`, matching `restorationReceipt.ts`).
///
/// When `FencedRevoked` observes a persistent already-consumed `restorationId`
/// (the API keeps returning an older `access_revoked` restoration ID while its
/// loss row exists), it falls through to the generation-bound `inherited_from`
/// parent quarantine check (`marker_child_gen == generation` and
/// `parent_gen >= marker_parent_gen`) instead of staying permanently fenced.
fn evaluate_container_fence(
    state: &ContainerFenceState,
    item_restoration_id: Option<&str>,
    cleared_parent: Option<(&str, i64)>,
) -> ContainerFenceDecision {
    match state {
        ContainerFenceState::FencedDeleted => ContainerFenceDecision::StayFenced,
        ContainerFenceState::FencedRevoked {
            generation,
            last_receipt,
            inherited_from,
        } => {
            if let Some(rid) = item_restoration_id
                && last_receipt.as_deref() != Some(rid)
            {
                return ContainerFenceDecision::ClearViaOwnReceipt {
                    generation: *generation,
                    receipt: rid.to_owned(),
                };
            }
            if let (Some((marker_pid, marker_pair)), Some((pid, parent_gen))) =
                (inherited_from.as_ref(), cleared_parent)
                && marker_pid == pid
                && let Some((marker_child_gen, marker_parent_gen)) =
                    parse_generation_pair(marker_pair)
                && marker_child_gen == *generation
                && parent_gen >= marker_parent_gen
            {
                return ContainerFenceDecision::ClearViaParentRestoration {
                    generation: *generation,
                };
            }
            ContainerFenceDecision::StayFenced
        }
        ContainerFenceState::Live {
            last_receipt,
            has_marker,
        } => {
            let record_receipt = item_restoration_id
                .filter(|&rid| last_receipt.as_deref() != Some(rid))
                .map(str::to_owned);
            ContainerFenceDecision::AllowLive {
                record_receipt,
                clear_marker: *has_marker,
            }
        }
    }
}

fn load_container_fence_state<S: StoragePort + ?Sized>(
    tx: &mut S,
    container_id: &str,
) -> Result<ContainerFenceState, RepoError> {
    let last_receipt =
        get_container_sync_watermark(tx, &ContainerSyncLane::Restoration(container_id.to_owned()))?
            .map(|wm| wm.watermark_id);
    let marker = get_container_sync_watermark(
        tx,
        &ContainerSyncLane::QuarantineParent(container_id.to_owned()),
    )?;
    if let Some(tomb) = get_container_tombstone(tx, container_id)?
        && !tomb.cleared
    {
        return Ok(match tomb.reason {
            TombstoneReason::Deleted => ContainerFenceState::FencedDeleted,
            TombstoneReason::AccessRevoked => ContainerFenceState::FencedRevoked {
                generation: tomb.generation,
                last_receipt,
                inherited_from: marker.map(|m| (m.watermark_id, m.watermark_updated_at)),
            },
        });
    }
    Ok(ContainerFenceState::Live {
        last_receipt,
        has_marker: marker.is_some(),
    })
}

fn apply_container_fence_transition<S: StoragePort + ?Sized>(
    tx: &mut S,
    item: &ContainerSummaryWire,
    cleared_parent: Option<(&str, i64)>,
    now_iso: &str,
) -> Result<bool, RepoError> {
    let state = load_container_fence_state(tx, &item.id)?;
    let rest_lane = ContainerSyncLane::Restoration(item.id.clone());
    let marker_lane = ContainerSyncLane::QuarantineParent(item.id.clone());

    match evaluate_container_fence(&state, item.restoration_id.as_deref(), cleared_parent) {
        ContainerFenceDecision::StayFenced => Ok(false),
        ContainerFenceDecision::AllowLive {
            record_receipt,
            clear_marker,
        } => {
            if clear_marker {
                let _ = delete_container_sync_watermark(tx, &marker_lane)?;
            }
            if let Some(rid) = record_receipt {
                let _ = save_container_sync_watermark(
                    tx,
                    &rest_lane,
                    &ContainerSyncWatermark {
                        watermark_updated_at: item.updated_at.clone(),
                        watermark_id: rid,
                        updated_at: now_iso.to_owned(),
                    },
                    Some(now_iso),
                )?;
            }
            Ok(true)
        }
        ContainerFenceDecision::ClearViaOwnReceipt {
            generation,
            receipt,
        } => {
            if !clear_container_tombstone_if_generation(tx, &item.id, generation)? {
                return Ok(false);
            }
            let _ = save_container_sync_watermark(
                tx,
                &rest_lane,
                &ContainerSyncWatermark {
                    watermark_updated_at: item.updated_at.clone(),
                    watermark_id: receipt,
                    updated_at: now_iso.to_owned(),
                },
                Some(now_iso),
            )?;
            let _ = delete_container_sync_watermark(tx, &marker_lane)?;
            Ok(true)
        }
        ContainerFenceDecision::ClearViaParentRestoration { generation } => {
            if !clear_container_tombstone_if_generation(tx, &item.id, generation)? {
                return Ok(false);
            }
            let _ = delete_container_sync_watermark(tx, &marker_lane)?;
            Ok(true)
        }
    }
}
