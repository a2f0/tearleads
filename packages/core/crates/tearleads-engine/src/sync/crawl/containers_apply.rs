//! Savepoint-atomic page application helpers for container parent-lane and
//! document-lane discovery crawlers.

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::container_access::{
    normalize_effective_access_level, propagate_container_effective_access_change,
};
use tearleads_client::repos::container_reconcile::{
    DormantContainerMetadata, clear_dormant_container_metadata, retain_dormant_container_metadata,
};
use tearleads_client::repos::containers::{
    ContainerRecord, TombstoneReason, get_container, has_unsynced_container_structural_intent,
    list_all_containers, quarantine_containers_discovery_preserving,
    update_unsynced_container_move_source, upsert_container,
};
use tearleads_client::repos::documents::get_document;
use tearleads_client::repos::intent_ops::{
    get_local_intent, settle_quarantined_container_create_cas,
    wake_hydrated_container_creates_in_tx,
};
use tearleads_client::repos::intents::{LocalIntentLane, LocalIntentSyncStatus};
use tearleads_client::repos::local_sync_notices::keep_names_of_deleted_folders;
use tearleads_client::repos::typed_places::recheck_places_in;
use tearleads_client::repos::watermarks::{
    ContainerSyncLane, ContainerSyncWatermark, DocumentLaneRevalidation,
    request_document_lane_revalidations, save_container_sync_watermark,
    touch_container_sync_watermark_checked_at,
};
use tearleads_client::repos::{RepoError, run_in_savepoint};
use tearleads_core::canonical::StringSet;

use crate::sync::SyncError;
use crate::sync::crawl::container_restorations::containers_batch_entry::LatePages;
use crate::sync::crawl::container_restorations::containers_fence::{
    ContainerFence, is_parent_lane_open, list_late_folders, take_listed_container,
};
use crate::sync::crawl::container_restorations::containers_lane_parents::validate_parent_lane_entries;
use crate::sync::crawl::containers::container_roles::accept_listed_container;
use crate::sync::crawl::containers_types::{
    ParentLaneCrawlOutcome, build_hydrated_container_record,
};
use crate::sync::crawl::containers_wire::{
    ContainerParentIdItemWire, ContainerSummaryWire, ContainerTombstoneWire, SyncWatermarkWire,
};
use crate::sync::crawl::listing_reads::owe_listed_metadata_read;
use crate::sync::crawl::refused_moves;

/// Returns `true` when `frontier` matches or semantically covers `through_version`.
pub(in crate::sync) fn frontier_covers_through_version(
    frontier: &str,
    through_version: Option<&str>,
) -> bool {
    if frontier.is_empty() {
        return false;
    }
    let Some(through) = through_version.filter(|v| !v.is_empty()) else {
        return false;
    };
    through == frontier
        || crate::crdt::satisfies_version_vector(Some(frontier), through).unwrap_or(false)
}

pub(in crate::sync) struct ParentLanePageApplyOptions<'a> {
    pub(in crate::sync) lane_key: &'a ContainerSyncLane,
    pub(in crate::sync) expected_parent_id: Option<&'a str>,
    pub(in crate::sync) next_watermark: Option<&'a SyncWatermarkWire>,
    pub(in crate::sync) revalidation_revision: &'a str,
    pub(in crate::sync) now_iso: &'a str,
    pub(in crate::sync) skip_watermark_write: bool,
    pub(in crate::sync) paused_org_ids: &'a StringSet,
    pub(in crate::sync) extra_preserved_root_ids: &'a StringSet,
    /// How many removals were recorded when the page was asked for, or `None` if
    /// none can have come since.
    pub(in crate::sync) removals_at_request: Option<i64>,
    /// What to do if one has come since.
    pub(in crate::sync) late_pages: LatePages,
}

/// What became of a parent-lane page.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(in crate::sync) enum PageApplication {
    /// The page is stored.
    Applied,
    /// Its parent was removed, so nothing in it counts.
    ParentRemoved,
    /// A folder in it was removed while the page was on its way. The page cannot
    /// say which came first, so it has to be read again.
    Overtaken,
    /// The same, but the page is stored without such folders. Nothing is noted
    /// about them, and the lane's position stays in front of the page.
    LeftOut,
}

#[derive(Default)]
pub(in crate::sync) struct ParentLanePageBuffer {
    hydrated: Vec<String>,
    child_crawls: Vec<String>,
    metadata_syncs: Vec<(String, String)>,
    fenced: Vec<String>,
    owes_restoration: bool,
    tombstoned: Vec<String>,
    woken_creates: bool,
    observed_roots: Vec<ContainerParentIdItemWire>,
    access_changed: bool,
    updated_docs: usize,
    roster_promoted: Vec<String>,
}

impl ParentLanePageBuffer {
    /// Adds what was stored to `outcome`, once the transaction has committed.
    pub(in crate::sync) fn record_in(self, outcome: &mut ParentLaneCrawlOutcome) {
        outcome.hydrated_container_ids.extend(self.hydrated);
        outcome.child_crawl_container_ids.extend(self.child_crawls);
        outcome
            .metadata_sync_container_ids
            .extend(self.metadata_syncs);
        outcome.fenced_container_ids.extend(self.fenced);
        outcome.owes_restoration |= self.owes_restoration;
        outcome.tombstoned_container_ids.extend(self.tombstoned);
        outcome.woken_create_intents |= self.woken_creates;
        outcome.access_changed |= self.access_changed;
        outcome.updated_document_count = outcome
            .updated_document_count
            .saturating_add(self.updated_docs);
        for cid in self.roster_promoted {
            if !outcome.roster_profile_admin_promoted_ids.contains(&cid) {
                outcome.roster_profile_admin_promoted_ids.push(cid);
            }
        }
    }

    fn observe_root(&mut self, listed: &ContainerSummaryWire) {
        self.observed_roots.push(ContainerParentIdItemWire {
            id: listed.id.clone(),
            organization_id: listed.organization_id.clone(),
            parent_id: listed.parent_id.clone(),
            effective_access_level: listed.effective_access_level.clone(),
            system_slot: listed.system_slot.clone(),
        });
    }
}

/// Upserts a hydrated container and returns whether held places woke.
fn upsert_hydrated_container_in_tx<S: StoragePort + ?Sized>(
    tx: &mut S,
    opts: &ParentLanePageApplyOptions<'_>,
    item: &ContainerSummaryWire,
    existing: Option<&ContainerRecord>,
    has_pending_structural: bool,
    has_unsynced_create: bool,
) -> Result<bool, RepoError> {
    let is_root_lane = opts.expected_parent_id.is_none();
    let mut record = build_hydrated_container_record(item, existing, is_root_lane, opts.now_iso);
    if let Some(prev) = existing {
        if has_pending_structural {
            record.parent_id.clone_from(&prev.parent_id);
            record.local_updated_at.clone_from(&prev.local_updated_at);
        }
        if has_unsynced_create {
            record.organization_id.clone_from(&prev.organization_id);
        }
        if opts.paused_org_ids.contains(&item.organization_id) {
            record
                .effective_access_level
                .clone_from(&prev.effective_access_level);
        }
    }
    let changed = existing.is_some_and(|prev| {
        prev.parent_id != item.parent_id || prev.server_updated_at != record.server_updated_at
    });
    upsert_container(tx, &record)?;
    Ok(changed && recheck_places_in(tx, &item.id)?)
}

fn apply_parent_lane_items_in_tx<S: StoragePort + ?Sized>(
    tx: &mut S,
    opts: &ParentLanePageApplyOptions<'_>,
    items: &[ContainerSummaryWire],
    buf: &mut ParentLanePageBuffer,
) -> Result<Vec<DocumentLaneRevalidation>, RepoError> {
    let is_root_lane = opts.expected_parent_id.is_none();
    let mut owed = Vec::new();
    let mut changed_existing: Vec<(String, String)> = Vec::new();
    let refused = refused_moves::list_parked_refused_folder_moves(tx)?;

    for listed in items {
        match take_listed_container(tx, listed, is_root_lane)? {
            ContainerFence::Open => {}
            fence => {
                buf.owes_restoration |= fence != ContainerFence::Deleted;
                buf.fenced.push(listed.id.clone());
                continue;
            }
        }
        if is_root_lane {
            buf.observe_root(listed);
        }
        let existing = get_container(tx, &listed.id)?;
        let has_unsynced_create = existing.is_some()
            && get_local_intent(tx, LocalIntentLane::ContainerCreate, &listed.id)?
                .is_some_and(|i| !matches!(i.sync_status, LocalIntentSyncStatus::Synced));
        let accepted = accept_listed_container(tx, listed, existing.as_ref(), has_unsynced_create)?;
        let (item, is_unproven) = (&accepted.item, accepted.is_unproven());
        let is_paused_org = opts.paused_org_ids.contains(&item.organization_id);
        if !is_paused_org {
            buf.woken_creates |=
                refused_moves::wake_if_listed_elsewhere(tx, &refused, listed, opts.now_iso)?;
        }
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
            !is_unproven
                && e.server_created_at.is_some()
                && e.metadata_document_id.is_some()
                && e.organization_id == item.organization_id
                && effective_parent_matches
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
        }
        buf.access_changed |= access_or_parent_changed || root_member_gained;
        let woke = (!opts.skip_watermark_write
            || !was_held_and_synced
            || access_or_parent_changed
            || root_member_gained)
            && upsert_hydrated_container_in_tx(
                tx,
                opts,
                item,
                existing.as_ref(),
                has_pending_structural,
                has_unsynced_create,
            )?;
        buf.woken_creates |= woke;
        buf.access_changed |= woke;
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
        if !item.metadata_document_id.is_empty()
            && (owe_listed_metadata_read(tx, &accepted, opts.now_iso)? || is_unproven)
        {
            buf.metadata_syncs
                .push((item.id.clone(), item.metadata_document_id.clone()));
        }
    }

    propagate_changed_containers_in_tx(tx, opts, &changed_existing, buf)?;
    Ok(owed)
}

/// Stores what a listing says about `items`, and what their folders owe next.
pub(in crate::sync) fn apply_listed_containers_in_tx<S: StoragePort + ?Sized>(
    tx: &mut S,
    opts: &ParentLanePageApplyOptions<'_>,
    items: &[ContainerSummaryWire],
    buf: &mut ParentLanePageBuffer,
) -> Result<(), RepoError> {
    let waiting = refused_moves::list_moves_without_access(tx, opts.paused_org_ids)?;
    let owed = apply_parent_lane_items_in_tx(tx, opts, items, buf)?;
    buf.woken_creates |= wake_hydrated_container_creates_in_tx(tx, &buf.hydrated, opts.now_iso)?;
    buf.woken_creates |=
        refused_moves::wake_for_restored_access(tx, &waiting, opts.paused_org_ids, opts.now_iso)?;
    let _ = clear_dormant_container_metadata(tx, &buf.hydrated)?;
    // Record owed document-lane revalidations BEFORE advancing parent watermark
    // (`DiscoveryLaneResumption.tla`: `UnappliedLaneIsOwed`).
    request_document_lane_revalidations(tx, &owed)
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
    quarantined_ids: &[String],
    pre_containers: &[ContainerRecord],
    now_iso: &str,
) -> Result<(), RepoError> {
    for cid in quarantined_ids {
        let Some(intent) = get_local_intent(tx, LocalIntentLane::ContainerCreate, cid)? else {
            continue;
        };
        if matches!(intent.sync_status, LocalIntentSyncStatus::Synced) {
            continue;
        }
        let find_ctr = |id: &str| pre_containers.iter().find(|c| c.id == id);
        let (mut cur, mut tomb, mut steps) = (Some(cid.as_str()), None, 0);
        while let Some(id) = cur {
            if let Some(t) = tombstones.iter().find(|t| t.container_id == id) {
                tomb = Some(t);
                break;
            }
            if steps > pre_containers.len() {
                break;
            }
            steps += 1;
            cur = find_ctr(id).and_then(|c| c.parent_id.as_deref());
        }
        let Some(tomb) = tomb else { continue };
        let org_id = find_ctr(cid)
            .map(|c| c.organization_id.as_str())
            .filter(|s| !s.is_empty());
        if tomb.reason == TombstoneReason::Deleted {
            let retain_birth_seed = tomb.container_id != *cid
                || intent.failure_code.as_deref() == Some("foreign_container_create");
            let _ = settle_quarantined_container_create_cas(
                tx,
                &intent,
                org_id,
                retain_birth_seed,
                now_iso,
            )?;
        } else if let Some(org_id) = org_id
            && get_document(tx, crate::editing::CONTAINER_METADATA_APP_KIND, cid)?.is_some()
        {
            // LocalWorkSurvives: retain intent + dormant metadata for Recovery Folders.
            retain_dormant_container_metadata(
                tx,
                &[DormantContainerMetadata {
                    container_id: cid.clone(),
                    organization_id: org_id.to_owned(),
                    retained_at: now_iso.to_owned(),
                }],
            )?;
        }
    }
    Ok(())
}

pub(in crate::sync) fn apply_parent_lane_page<S: StoragePort + ?Sized>(
    storage: &mut S,
    opts: &ParentLanePageApplyOptions<'_>,
    items: &[ContainerSummaryWire],
    tombstones: &[ContainerTombstoneWire],
    outcome: &mut ParentLaneCrawlOutcome,
    observed_root_items: &mut Vec<ContainerParentIdItemWire>,
) -> Result<PageApplication, SyncError> {
    validate_parent_lane_entries(opts.expected_parent_id, items, tombstones)?;
    let mut buf = ParentLanePageBuffer::default();

    let applied = run_in_savepoint(storage, "apply_parent_lane", |tx| {
        if !is_parent_lane_open(tx, opts.expected_parent_id)? {
            return Ok(PageApplication::ParentRemoved);
        }
        let late = list_late_folders(tx, opts.removals_at_request, items)?;
        if !late.is_empty() && matches!(opts.late_pages, LatePages::AskAgain(_)) {
            return Ok(PageApplication::Overtaken);
        }
        // Unwatermarked fallback pages (`skip_watermark_write == true`) only hydrate
        // live roots; skipping tombstones avoids replaying old ancestor tombstones.
        if !opts.skip_watermark_write && !tombstones.is_empty() {
            let removals: Vec<(&str, &str)> = tombstones
                .iter()
                .map(|t| (t.container_id.as_str(), t.updated_at.as_str()))
                .collect();
            let preserved_ids: StringSet = tearleads_core::canonical::StringSet::from_iter(
                items
                    .iter()
                    .map(|item| item.id.clone())
                    .chain(opts.extra_preserved_root_ids.iter().cloned()),
            );
            let pre_containers = list_all_containers(tx)?;
            let deleted: Vec<&str> = tombstones
                .iter()
                .filter(|t| t.reason == TombstoneReason::Deleted)
                .map(|t| t.container_id.as_str())
                .collect();
            keep_names_of_deleted_folders(tx, &deleted, opts.now_iso)?;
            let quarantined =
                quarantine_containers_discovery_preserving(tx, &removals, &preserved_ids)?;
            reconcile_quarantined_creates_in_tx(
                tx,
                tombstones,
                &quarantined.quarantined_ids,
                &pre_containers,
                opts.now_iso,
            )?;
            buf.tombstoned.extend(quarantined.quarantined_ids);
            if quarantined.updated_document_count > 0 {
                buf.access_changed = true;
                buf.updated_docs = buf
                    .updated_docs
                    .saturating_add(quarantined.updated_document_count);
            }
        }
        if late.is_empty() {
            apply_listed_containers_in_tx(tx, opts, items, &mut buf)?;
        } else {
            let in_time: Vec<ContainerSummaryWire> = items
                .iter()
                .filter(|item| !late.contains(&item.id))
                .cloned()
                .collect();
            apply_listed_containers_in_tx(tx, opts, &in_time, &mut buf)?;
        }
        let application = if late.is_empty() {
            PageApplication::Applied
        } else {
            PageApplication::LeftOut
        };

        let holds_position =
            application == PageApplication::LeftOut || opts.late_pages == LatePages::LeftOut;
        if !opts.skip_watermark_write && !holds_position {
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
        Ok(application)
    })?;

    if matches!(applied, PageApplication::Applied | PageApplication::LeftOut) {
        observed_root_items.append(&mut buf.observed_roots);
        buf.record_in(outcome);
    }
    Ok(applied)
}
