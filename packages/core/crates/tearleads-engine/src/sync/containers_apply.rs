//! Savepoint-atomic page application helpers for container parent-lane and
//! document-lane discovery crawlers.

use std::collections::BTreeSet;

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::container_access::{
    normalize_effective_access_level, propagate_container_effective_access_change,
};
use tearleads_client::repos::container_reconcile::{
    DormantContainerMetadata, retain_dormant_container_metadata,
};
use tearleads_client::repos::containers::{
    ContainerRecord, DiscoveryQuarantineOutcome, TombstoneReason, get_container,
    has_unsynced_container_structural_intent, quarantine_containers_discovery_preserving,
    update_unsynced_container_move_source, upsert_container,
};
use tearleads_client::repos::documents::get_document;
use tearleads_client::repos::history::list_queued_history_updates;
use tearleads_client::repos::intent_ops::{
    get_local_intent, settle_quarantined_container_create_cas,
    wake_hydrated_container_creates_in_tx,
};
use tearleads_client::repos::intents::{LocalIntentLane, LocalIntentSyncStatus};
use tearleads_client::repos::verdicts::get_document_sync_progress;
use tearleads_client::repos::watermarks::{
    ContainerSyncLane, ContainerSyncWatermark, DocumentLaneRevalidation,
    request_document_lane_revalidations, save_container_sync_watermark,
    touch_container_sync_watermark_checked_at,
};
use tearleads_client::repos::{RepoError, run_in_savepoint};

use super::SyncError;
use super::containers_fence::{
    ParentLaneGate, apply_container_fence_transition, load_parent_lane_state,
};
use super::containers_types::{ParentLaneCrawlOutcome, build_hydrated_container_record};
use super::containers_wire::{
    ContainerParentIdItemWire, ContainerSummaryWire, ContainerTombstoneWire, SyncWatermarkWire,
};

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

pub(super) struct ParentLanePageApplyOptions<'a> {
    pub(super) lane_key: &'a ContainerSyncLane,
    pub(super) expected_parent_id: Option<&'a str>,
    pub(super) next_watermark: Option<&'a SyncWatermarkWire>,
    pub(super) revalidation_revision: &'a str,
    pub(super) now_iso: &'a str,
    pub(super) skip_watermark_write: bool,
    pub(super) paused_org_ids: &'a BTreeSet<String>,
    pub(super) extra_preserved_root_ids: &'a BTreeSet<String>,
}

#[derive(Default)]
struct ParentLanePageBuffer {
    hydrated: Vec<String>,
    child_crawls: Vec<String>,
    metadata_syncs: Vec<(String, String)>,
    fenced: Vec<String>,
    tombstoned: Vec<String>,
    woken_creates: bool,
    observed_roots: Vec<ContainerParentIdItemWire>,
    access_changed: bool,
    updated_docs: usize,
    roster_promoted: Vec<String>,
}

fn upsert_hydrated_container_in_tx<S: StoragePort + ?Sized>(
    tx: &mut S,
    opts: &ParentLanePageApplyOptions<'_>,
    item: &ContainerSummaryWire,
    existing: Option<&ContainerRecord>,
    has_pending_structural: bool,
    has_unsynced_create: bool,
) -> Result<(), RepoError> {
    let is_root_lane = opts.expected_parent_id.is_none();
    let mut record = build_hydrated_container_record(item, existing, is_root_lane, opts.now_iso);
    if has_pending_structural && let Some(prev) = existing {
        record.parent_id.clone_from(&prev.parent_id);
        record.local_updated_at.clone_from(&prev.local_updated_at);
    }
    if has_unsynced_create && let Some(prev) = existing {
        record.organization_id.clone_from(&prev.organization_id);
        record.system_slot.clone_from(&prev.system_slot);
    }
    if opts.paused_org_ids.contains(&item.organization_id)
        && let Some(prev) = existing
    {
        record
            .effective_access_level
            .clone_from(&prev.effective_access_level);
    }
    upsert_container(tx, &record)
}

fn apply_parent_lane_items_in_tx<S: StoragePort + ?Sized>(
    tx: &mut S,
    opts: &ParentLanePageApplyOptions<'_>,
    items: &[ContainerSummaryWire],
    cleared_parent: Option<(&str, i64)>,
    buf: &mut ParentLanePageBuffer,
) -> Result<Vec<DocumentLaneRevalidation>, RepoError> {
    let is_root_lane = opts.expected_parent_id.is_none();
    let mut owed = Vec::new();
    let mut changed_existing: Vec<(String, String)> = Vec::new();

    for item in items {
        if !apply_container_fence_transition(tx, item, cleared_parent, opts.now_iso)? {
            buf.fenced.push(item.id.clone());
            continue;
        }
        if is_root_lane {
            buf.observed_roots.push(ContainerParentIdItemWire {
                id: item.id.clone(),
                organization_id: item.organization_id.clone(),
                parent_id: item.parent_id.clone(),
                effective_access_level: item.effective_access_level.clone(),
                system_slot: item.system_slot.clone(),
            });
        }
        let existing = get_container(tx, &item.id)?;
        let is_paused_org = opts.paused_org_ids.contains(&item.organization_id);
        let has_unsynced_create = existing.is_some()
            && get_local_intent(tx, LocalIntentLane::ContainerCreate, &item.id)?
                .is_some_and(|i| !matches!(i.sync_status, LocalIntentSyncStatus::Synced));
        let has_pending_structural = has_unsynced_create
            || (existing.is_some() && has_unsynced_container_structural_intent(tx, &item.id)?);
        let move_source_changed = has_pending_structural
            && update_unsynced_container_move_source(tx, &item.id, item.parent_id.as_deref())?;
        let effective_parent_matches = existing.as_ref().is_some_and(|e| {
            if has_pending_structural {
                !move_source_changed
            } else {
                e.parent_id == item.parent_id
            }
        });
        let was_held_and_synced = existing.as_ref().is_some_and(|e| {
            e.server_created_at.is_some()
                && e.metadata_document_id.is_some()
                && e.organization_id == item.organization_id
                && effective_parent_matches
                && e.system_slot == item.system_slot
        });
        let access_changed = !is_paused_org
            && existing.as_ref().is_some_and(|e| {
                normalize_effective_access_level(&e.effective_access_level)
                    != normalize_effective_access_level(&item.effective_access_level)
            });
        let parent_changed = if has_pending_structural {
            move_source_changed
        } else {
            existing
                .as_ref()
                .is_some_and(|e| e.parent_id != item.parent_id)
        };
        let access_or_parent_changed = access_changed || parent_changed;
        let root_member_gained =
            is_root_lane && existing.as_ref().is_some_and(|e| !e.root_lane_member);
        if access_or_parent_changed && let Some(prev) = existing.as_ref() {
            changed_existing.push((item.id.clone(), prev.effective_access_level.clone()));
            buf.access_changed = true;
        }
        if root_member_gained {
            buf.access_changed = true;
        }
        if !opts.skip_watermark_write
            || !was_held_and_synced
            || access_or_parent_changed
            || root_member_gained
        {
            upsert_hydrated_container_in_tx(
                tx,
                opts,
                item,
                existing.as_ref(),
                has_pending_structural,
                has_unsynced_create,
            )?;
        }
        if opts.skip_watermark_write && was_held_and_synced {
            continue;
        }
        owed.push(DocumentLaneRevalidation {
            container_id: item.id.clone(),
            revision: opts.revalidation_revision.to_owned(),
            requested_at: opts.now_iso.to_owned(),
        });
        buf.hydrated.push(item.id.clone());
        if item.has_child_containers {
            buf.child_crawls.push(item.id.clone());
        }
        if !item.metadata_document_id.is_empty() && !is_container_metadata_caught_up(tx, item)? {
            buf.metadata_syncs
                .push((item.id.clone(), item.metadata_document_id.clone()));
        }
    }

    propagate_changed_containers_in_tx(tx, opts, &changed_existing, buf)?;
    Ok(owed)
}

fn propagate_changed_containers_in_tx<S: StoragePort + ?Sized>(
    tx: &mut S,
    opts: &ParentLanePageApplyOptions<'_>,
    changed_existing: &[(String, String)],
    buf: &mut ParentLanePageBuffer,
) -> Result<(), RepoError> {
    if changed_existing.is_empty() {
        return Ok(());
    }
    let changed_refs: Vec<(&str, &str)> = changed_existing
        .iter()
        .map(|(cid, prev)| (cid.as_str(), prev.as_str()))
        .collect();
    let prop = propagate_container_effective_access_change(
        tx,
        &changed_refs,
        opts.paused_org_ids,
        opts.revalidation_revision,
        opts.now_iso,
    )?;
    if prop.any_changed() {
        buf.access_changed = true;
    }
    buf.updated_docs = buf.updated_docs.saturating_add(prop.updated_document_count);
    buf.roster_promoted
        .extend(prop.roster_profile_admin_promoted_ids);
    Ok(())
}

fn reconcile_quarantined_creates_in_tx<S: StoragePort + ?Sized>(
    tx: &mut S,
    tombstones: &[ContainerTombstoneWire],
    quarantined: &DiscoveryQuarantineOutcome,
    now_iso: &str,
) -> Result<(), RepoError> {
    let deleted_roots: BTreeSet<&str> = tombstones
        .iter()
        .filter(|t| t.reason == TombstoneReason::Deleted)
        .map(|t| t.container_id.as_str())
        .collect();
    let org_by_id =
        tearleads_core::canonical::StringMap::from_pairs(quarantined.quarantined_orgs.clone());
    for (cid, root_id) in &quarantined.quarantined_by_root {
        let Some(intent) = get_local_intent(tx, LocalIntentLane::ContainerCreate, cid)? else {
            continue;
        };
        if matches!(intent.sync_status, LocalIntentSyncStatus::Synced) {
            continue;
        }
        if deleted_roots.contains(root_id.as_str()) {
            let retain_birth_seed = !deleted_roots.contains(cid.as_str())
                || intent.failure_code.as_deref() == Some("foreign_container_create");
            let _ = settle_quarantined_container_create_cas(
                tx,
                &intent,
                org_by_id.get(cid.as_str()).map(String::as_str),
                retain_birth_seed,
                now_iso,
            )?;
        } else if cid != root_id
            && let Some(org_id) = org_by_id.get(cid.as_str())
            && get_document(tx, crate::editing::CONTAINER_METADATA_APP_KIND, cid)?.is_some()
        {
            // LocalWorkSurvives: retain intent + dormant metadata for Recovery Folders.
            retain_dormant_container_metadata(
                tx,
                &[DormantContainerMetadata {
                    container_id: cid.clone(),
                    organization_id: org_id.clone(),
                    retained_at: now_iso.to_owned(),
                }],
            )?;
        }
    }
    Ok(())
}

pub(super) fn apply_parent_lane_page<S: StoragePort + ?Sized>(
    storage: &mut S,
    opts: &ParentLanePageApplyOptions<'_>,
    items: &[ContainerSummaryWire],
    tombstones: &[ContainerTombstoneWire],
    outcome: &mut ParentLaneCrawlOutcome,
    observed_root_items: &mut Vec<ContainerParentIdItemWire>,
) -> Result<bool, SyncError> {
    validate_parent_lane_entries(opts.expected_parent_id, items, tombstones)?;
    let mut buf = ParentLanePageBuffer::default();

    let applied = run_in_savepoint(storage, "apply_parent_lane", |tx| {
        let cleared_parent = match load_parent_lane_state(tx, opts.expected_parent_id)? {
            ParentLaneGate::Fenced => return Ok(false),
            ParentLaneGate::Open(cleared) => cleared,
        };
        // Unwatermarked fallback pages (`skip_watermark_write == true`) only
        // exist to hydrate missing/structurally changed live roots during a
        // warm catch-up where the paired watermarked `"root"` delta lane
        // already processed all tombstones since the saved watermark. Skipping
        // historical tombstones here prevents replaying an old ancestor
        // tombstone over an independently shared descendant.
        if !opts.skip_watermark_write && !tombstones.is_empty() {
            // Order explicit `deleted` roots before `access_revoked` roots so a
            // deleted subtree under a revoked ancestor maps to its deleted root.
            let removals: Vec<(&str, &str)> = tombstones
                .iter()
                .filter(|t| t.reason == TombstoneReason::Deleted)
                .chain(
                    tombstones
                        .iter()
                        .filter(|t| t.reason != TombstoneReason::Deleted),
                )
                .map(|t| (t.container_id.as_str(), t.updated_at.as_str()))
                .collect();
            let preserved_ids: BTreeSet<String> = tearleads_core::canonical::collect_btree_set(
                items
                    .iter()
                    .map(|item| item.id.clone())
                    .chain(opts.extra_preserved_root_ids.iter().cloned()),
            );
            let quarantined =
                quarantine_containers_discovery_preserving(tx, &removals, &preserved_ids)?;
            reconcile_quarantined_creates_in_tx(tx, tombstones, &quarantined, opts.now_iso)?;
            buf.tombstoned.extend(quarantined.quarantined_ids);
            if quarantined.updated_document_count > 0 {
                buf.access_changed = true;
                buf.updated_docs = buf
                    .updated_docs
                    .saturating_add(quarantined.updated_document_count);
            }
        }
        let owed = apply_parent_lane_items_in_tx(
            tx,
            opts,
            items,
            cleared_parent.as_ref().map(|(p, g)| (p.as_str(), *g)),
            &mut buf,
        )?;
        buf.woken_creates |=
            wake_hydrated_container_creates_in_tx(tx, &buf.hydrated, opts.now_iso)?;
        // Record owed document-lane revalidations BEFORE advancing parent watermark
        // (`DiscoveryLaneResumption.tla`: `UnappliedLaneIsOwed`).
        request_document_lane_revalidations(tx, &owed)?;

        if !opts.skip_watermark_write {
            if let Some(wm) = opts.next_watermark {
                let _ = save_container_sync_watermark(
                    tx,
                    opts.lane_key,
                    &ContainerSyncWatermark {
                        watermark_updated_at: wm.updated_at.clone(),
                        watermark_id: wm.id.clone(),
                        updated_at: opts.now_iso.to_owned(),
                    },
                    Some(opts.now_iso),
                )?;
            } else {
                let _ = touch_container_sync_watermark_checked_at(tx, opts.lane_key, opts.now_iso)?;
            }
        }
        Ok(true)
    })?;

    if applied {
        outcome.hydrated_container_ids.extend(buf.hydrated);
        outcome.child_crawl_container_ids.extend(buf.child_crawls);
        outcome
            .metadata_sync_container_ids
            .extend(buf.metadata_syncs);
        outcome.fenced_container_ids.extend(buf.fenced);
        outcome.tombstoned_container_ids.extend(buf.tombstoned);
        outcome.woken_create_intents |= buf.woken_creates;
        outcome.access_changed |= buf.access_changed;
        outcome.updated_document_count = outcome
            .updated_document_count
            .saturating_add(buf.updated_docs);
        for cid in buf.roster_promoted {
            if !outcome.roster_profile_admin_promoted_ids.contains(&cid) {
                outcome.roster_profile_admin_promoted_ids.push(cid);
            }
        }
        observed_root_items.extend(buf.observed_roots);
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
