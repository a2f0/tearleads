//! Savepoint-atomic page application helpers for container parent-lane and
//! document-lane discovery crawlers.

use std::collections::{BTreeMap, BTreeSet};

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::checkpoints::get_document_purge_checkpoint;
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
    delete_container_sync_watermark, get_container_sync_watermark,
    request_document_lane_revalidations, save_container_sync_watermark,
    settle_document_lane_revalidation,
};
use tearleads_client::repos::{RepoError, run_in_savepoint};

use super::SyncError;
use super::containers_types::{
    DocumentLaneCrawlOutcome, ParentLaneCrawlOutcome, build_discovered_document_record,
    build_hydrated_container_record, iso_timestamp_is_strictly_newer,
};
use super::containers_wire::{
    ContainerDocumentSummaryWire, ContainerDocumentTombstoneWire, ContainerSummaryWire,
    ContainerTombstoneWire, SyncWatermarkWire,
};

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
    if is_root_lane {
        validate_root_lane_parents(storage, items, tombstones)?;
    } else {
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
    }
    let mut page_hydrated = Vec::new();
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
        Ok(true)
    })?;

    if applied {
        outcome.hydrated_container_ids.extend(page_hydrated);
        outcome.fenced_container_ids.extend(page_fenced);
        outcome.tombstoned_container_ids.extend(page_tombstoned);
    }
    Ok(applied)
}

/// Allows inaccessible-parent shared subfolders (matching TS SDK
/// `rootLaneMembershipSweep.ts`) while refusing locally known or same-page parents.
fn validate_root_lane_parents<S: StoragePort + ?Sized>(
    storage: &mut S,
    items: &[ContainerSummaryWire],
    tombstones: &[ContainerTombstoneWire],
) -> Result<(), SyncError> {
    let live_ids: BTreeSet<&str> = items.iter().map(|i| i.id.as_str()).collect();
    let tomb_ids: BTreeSet<&str> = tombstones.iter().map(|t| t.container_id.as_str()).collect();
    for item in items {
        if let Some(pid) = item.parent_id.as_deref()
            && (live_ids.contains(pid)
                || (!tomb_ids.contains(pid) && get_container(storage, pid)?.is_some()))
        {
            return Err(SyncError::Protocol(format!(
                "root-lane container {} cites accessible parentId {pid}",
                item.id
            )));
        }
    }
    for tomb in tombstones {
        if let Some(pid) = tomb.parent_id.as_deref()
            && (live_ids.contains(pid)
                || (!tomb_ids.contains(pid) && get_container(storage, pid)?.is_some()))
        {
            return Err(SyncError::Protocol(format!(
                "root-lane container tombstone {} cites accessible parentId {pid}",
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

#[allow(clippy::too_many_arguments)]
pub(super) fn apply_document_lane_page<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
    lane_key: &ContainerSyncLane,
    app_kind: &str,
    items: &[ContainerDocumentSummaryWire],
    tombstones: &[ContainerDocumentTombstoneWire],
    next_watermark: Option<&SyncWatermarkWire>,
    settle_revision: Option<&str>,
    now_iso: &str,
    outcome: &mut DocumentLaneCrawlOutcome,
) -> Result<bool, SyncError> {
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
    let mut settled = false;
    let item_updated_at_by_id: BTreeMap<&str, &str> = items
        .iter()
        .map(|item| (item.id.as_str(), item.updated_at.as_str()))
        .collect();

    let applied = run_in_savepoint(storage, "apply_doc_lane", |tx| {
        if get_container_tombstone(tx, container_id)?.is_some_and(|t| !t.cleared) {
            return Ok(false);
        }
        for item in items {
            if get_document_purge_checkpoint(tx, &item.id)?.is_some() {
                continue;
            }
            let existing = find_document_by_server_id(tx, app_kind, &item.id)?;
            let (record, update_links) = if let Some(mut doc) = existing {
                let is_fresh = item.current_access_epoch >= doc.access_epoch;
                if is_fresh {
                    doc.access_epoch = item.current_access_epoch;
                    doc.access_state_hash = Some(item.current_access_state_hash.clone());
                    doc.effective_access_level
                        .clone_from(&item.effective_access_level);
                }
                now_iso.clone_into(&mut doc.updated_at);
                (doc, is_fresh)
            } else {
                if get_document(tx, app_kind, &item.id)?.is_some() {
                    // Skip colliding local_id without overwriting the existing
                    // local row or blocking remaining valid items on the page.
                    continue;
                }
                let doc =
                    build_discovered_document_record(app_kind, item.id.clone(), item, now_iso);
                (doc, true)
            };
            let _ = upsert_document(tx, &record)?;
            if update_links {
                let link_refs: Vec<&str> = item
                    .linked_container_ids
                    .iter()
                    .map(String::as_str)
                    .collect();
                replace_document_container_links(tx, &item.id, &link_refs, now_iso)?;
                page_discovered.push(item.id.clone());
            }
        }

        // Commit-ordered unlink tombstones on the requested lane keep live items
        // on earlier or equal normalized UTC instants (`documentDiscoveryInputs.ts`).
        for tomb in tombstones {
            if item_updated_at_by_id
                .get(tomb.document_id.as_str())
                .is_some_and(|&item_ts| !iso_timestamp_is_strictly_newer(&tomb.updated_at, item_ts))
            {
                continue;
            }
            if find_document_by_server_id(tx, app_kind, &tomb.document_id)?.is_some() {
                unlink_document_container(tx, &tomb.document_id, &tomb.container_id)?;
                page_unlinked.push(tomb.document_id.clone());
            }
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
        if let Some(rev) = settle_revision {
            settled = settle_document_lane_revalidation(tx, container_id, rev)?;
        }
        Ok(true)
    })?;

    if applied {
        outcome.discovered_document_ids.extend(page_discovered);
        outcome.unlinked_document_ids.extend(page_unlinked);
        if settle_revision.is_some() {
            outcome.revalidation_settled = settled;
        }
    }
    Ok(applied)
}
