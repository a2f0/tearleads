//! Paired root parent-lane crawl driver combining watermarked `"root"` deltas
//! with unwatermarked `"root:membership"` (`idsOnly: true`) sweeps and
//! `"root:membership-full"` fallback hydration.

use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_client::repos::containers::{TombstoneReason, get_container_tombstone};
use tearleads_client::repos::watermarks::{ContainerSyncLane, get_container_sync_watermark};
use tearleads_core::canonical::{StringMap, StringSet};

use crate::sync::SyncError;
use crate::sync::crawl::containers::{
    ContainerLanePageStep, ParentLaneBatchEntry, ParentLaneMode, step_container_parent_lanes_batch,
};
use crate::sync::crawl::containers_membership::{
    ROOT_MEMBERSHIP_FULL_LANE_ID, ROOT_MEMBERSHIP_LANE_ID, RootMembershipSweep,
    RootSweepReconcileOutcome,
};
use crate::sync::crawl::containers_types::{
    MAX_LANE_CRAWL_PAGES, ParentLaneCrawlOutcome, SyncWatermarkWire,
};
use crate::sync::transport::http::SyncHttpClient;

/// Merges `source` crawl counters and discovered IDs into `target`.
pub fn merge_parent_lane_crawl_outcome(
    target: &mut ParentLaneCrawlOutcome,
    source: ParentLaneCrawlOutcome,
) {
    target
        .hydrated_container_ids
        .extend(source.hydrated_container_ids);
    target
        .child_crawl_container_ids
        .extend(source.child_crawl_container_ids);
    target
        .metadata_sync_container_ids
        .extend(source.metadata_sync_container_ids);
    target
        .fenced_container_ids
        .extend(source.fenced_container_ids);
    target
        .tombstoned_container_ids
        .extend(source.tombstoned_container_ids);
    target.owes_restoration |= source.owes_restoration;
    target.woken_create_intents |= source.woken_create_intents;
    target.access_changed |= source.access_changed;
    target.updated_document_count = target
        .updated_document_count
        .saturating_add(source.updated_document_count);
    for cid in source.roster_profile_admin_promoted_ids {
        if !target.roster_profile_admin_promoted_ids.contains(&cid) {
            target.roster_profile_admin_promoted_ids.push(cid);
        }
    }
    if target.lane_failure.is_none() {
        target.lane_failure = source.lane_failure;
    }
    target.pages_fetched = target.pages_fetched.saturating_add(source.pages_fetched);
}

/// Updates `attempted_fenced_generations` after a root crawl or fallback pass:
/// clears entries for newly hydrated containers and records active
/// `AccessRevoked` fence generations for still-fenced containers.
///
/// # Errors
/// Returns [`tearleads_client::repos::RepoError`] on SQLite tombstone lookup failure.
pub fn record_fenced_root_fallback_results<S: StoragePort + ?Sized>(
    storage: &mut S,
    attempted_fenced_generations: &mut StringMap<i64>,
    hydrated_container_ids: &[String],
    fenced_container_ids: &[String],
) -> Result<(), tearleads_client::repos::RepoError> {
    for cid in hydrated_container_ids {
        let _ = attempted_fenced_generations.remove(cid);
    }
    for cid in fenced_container_ids {
        if let Some(tomb) = get_container_tombstone(storage, cid)?
            && !tomb.cleared
            && tomb.reason == TombstoneReason::AccessRevoked
        {
            let _ = attempted_fenced_generations.insert(cid.clone(), tomb.generation);
        }
    }
    Ok(())
}

/// Merges a [`RootSweepReconcileOutcome`] into `target`.
pub fn apply_reconcile_outcome_to_crawl(
    target: &mut ParentLaneCrawlOutcome,
    reconciled: RootSweepReconcileOutcome,
) {
    if reconciled.access.any_changed() {
        target.access_changed = true;
    }
    target.woken_create_intents |= reconciled.woken_folder_moves;
    target
        .metadata_sync_container_ids
        .extend(reconciled.metadata_sync_container_ids);
    target.updated_document_count = target
        .updated_document_count
        .saturating_add(reconciled.access.updated_document_count);
    for cid in reconciled.access.roster_profile_admin_promoted_ids {
        if !target.roster_profile_admin_promoted_ids.contains(&cid) {
            target.roster_profile_admin_promoted_ids.push(cid);
        }
    }
}

fn make_root_batch_entry(
    lane_id: &str,
    watermark: Option<SyncWatermarkWire>,
    mode: ParentLaneMode,
    paused_org_ids: &StringSet,
    revalidation_revision: &str,
) -> ParentLaneBatchEntry {
    let mut entry = ParentLaneBatchEntry::new(
        None,
        lane_id.to_owned(),
        watermark,
        revalidation_revision.to_owned(),
        paused_org_ids.clone(),
    );
    entry.mode = mode;
    entry
}

/// Borrowed context for [`step_root_membership_lane_page`].
#[derive(Debug)]
pub struct RootMembershipStepCtx<'a> {
    /// Organizations currently paused locally.
    pub paused_org_ids: &'a StringSet,
    /// Un-clearable `AccessRevoked` fence generations already tried on this session.
    pub attempted_fenced_generations: &'a StringMap<i64>,
    /// Active document-lane revalidation revision.
    pub revalidation_revision: &'a str,
}

/// Outcome of advancing one synthetic `MembershipIds` or `MembershipFull`
/// root-membership lane page.
#[derive(Debug)]
pub enum MembershipLanePageAction {
    /// Dispatch the returned next batch entry (next page or started fallback).
    Continue(Box<ParentLaneBatchEntry>),
    /// Sweep drained cleanly (`sweep.is_completed()` is `true`).
    Completed,
    /// Sweep failed (either a server `lane_failure` when `None`, or a protocol,
    /// pagination, or SQLite error when `Some`).
    Failed(Option<SyncError>),
}

/// Shared pure step advancing `sweep` by one `MembershipIds` or
/// `MembershipFull` page, merging `entry.outcome` into `accumulated`, and
/// returning the next action for both the native engine and WASM drivers.
pub fn step_root_membership_lane_page<S: StoragePort + ?Sized>(
    storage: &mut S,
    mut entry: ParentLaneBatchEntry,
    step_res: Result<ContainerLanePageStep, SyncError>,
    ctx: &RootMembershipStepCtx<'_>,
    accumulated: &mut ParentLaneCrawlOutcome,
    sweep: &mut RootMembershipSweep,
) -> MembershipLanePageAction {
    let step = match step_res {
        Ok(step) => step,
        Err(err) => {
            sweep.mark_failed();
            return MembershipLanePageAction::Failed(Some(err));
        }
    };
    let page_items = std::mem::take(&mut entry.last_page_root_items);
    let lane_failed = entry.outcome.lane_failure.is_some() || !step.applied;
    let mode = entry.mode;
    let entry_outcome = std::mem::take(&mut entry.outcome);
    merge_parent_lane_crawl_outcome(accumulated, entry_outcome);
    if lane_failed {
        sweep.mark_failed();
        return MembershipLanePageAction::Failed(None);
    }

    let pages_fetched = sweep.record_page_fetched();
    if mode == ParentLaneMode::MembershipIds {
        match sweep.record_ids_page(
            storage,
            &page_items,
            ctx.paused_org_ids,
            ctx.attempted_fenced_generations,
        ) {
            Ok(true) => {
                sweep.start_fallback();
                MembershipLanePageAction::Continue(Box::new(make_root_batch_entry(
                    ROOT_MEMBERSHIP_FULL_LANE_ID,
                    None,
                    ParentLaneMode::MembershipFull,
                    ctx.paused_org_ids,
                    ctx.revalidation_revision,
                )))
            }
            Ok(false) if step.has_more && pages_fetched < MAX_LANE_CRAWL_PAGES => {
                entry.watermark = step.next_watermark;
                MembershipLanePageAction::Continue(Box::new(entry))
            }
            Ok(false) if !step.has_more => {
                sweep.mark_complete();
                MembershipLanePageAction::Completed
            }
            Ok(false) => {
                sweep.mark_failed();
                MembershipLanePageAction::Failed(Some(SyncError::Protocol(format!(
                    "root membership sweep exceeded {MAX_LANE_CRAWL_PAGES} pages"
                ))))
            }
            Err(err) => {
                sweep.mark_failed();
                MembershipLanePageAction::Failed(Some(err))
            }
        }
    } else {
        sweep.record_full_page_items(&page_items);
        if step.has_more && pages_fetched < MAX_LANE_CRAWL_PAGES {
            entry.watermark = step.next_watermark;
            MembershipLanePageAction::Continue(Box::new(entry))
        } else if !step.has_more {
            sweep.mark_complete();
            MembershipLanePageAction::Completed
        } else {
            sweep.mark_failed();
            MembershipLanePageAction::Failed(Some(SyncError::Protocol(format!(
                "root membership sweep exceeded {MAX_LANE_CRAWL_PAGES} pages"
            ))))
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn advance_root_crawl_round<S: StoragePort + ?Sized>(
    storage: &mut S,
    entries: Vec<ParentLaneBatchEntry>,
    steps: Vec<Result<ContainerLanePageStep, SyncError>>,
    paired_ids_only: bool,
    step_ctx: &RootMembershipStepCtx<'_>,
    combined: &mut ParentLaneCrawlOutcome,
    sweep: &mut RootMembershipSweep,
    sweep_error: &mut Option<SyncError>,
) -> Result<(Vec<ParentLaneBatchEntry>, bool), SyncError> {
    let mut next_entries = Vec::new();
    let mut abort_sweep = false;
    let mut delta_round_tombstoned = Vec::new();
    let mut delta_round_items = Vec::new();

    for (mut entry, step_res) in entries.into_iter().zip(steps) {
        if entry.lane_id != "root" {
            match step_root_membership_lane_page(
                storage, entry, step_res, step_ctx, combined, sweep,
            ) {
                MembershipLanePageAction::Continue(next) => next_entries.push(*next),
                MembershipLanePageAction::Failed(Some(err @ SyncError::Repo(_))) => {
                    return Err(err);
                }
                MembershipLanePageAction::Failed(Some(err)) => {
                    // Defer returning protocol/pagination sweep errors until the
                    // round's `"root"` delta commits and fenced generations update.
                    let _ = sweep_error.get_or_insert(err);
                }
                MembershipLanePageAction::Completed | MembershipLanePageAction::Failed(None) => {}
            }
            continue;
        }
        let step = step_res?;
        let page_items = std::mem::take(&mut entry.last_page_root_items);
        let entry_tombstoned = std::mem::take(&mut entry.last_page_tombstoned_ids);
        let lane_failed = entry.outcome.lane_failure.is_some() || !step.applied;
        let entry_outcome = std::mem::take(&mut entry.outcome);
        merge_parent_lane_crawl_outcome(combined, entry_outcome);

        if lane_failed {
            sweep.mark_failed();
            abort_sweep = true;
            continue;
        }
        if paired_ids_only {
            delta_round_tombstoned.extend(entry_tombstoned);
            delta_round_items.extend(page_items);
        } else {
            sweep.record_full_page_items(&page_items);
            if !step.has_more {
                sweep.mark_complete();
            }
        }
        if step.has_more {
            entry.watermark = step.next_watermark;
            next_entries.push(entry);
        }
    }
    // Apply paired `"root"` delta observations after any `start_fallback()` in
    // this round so grants observed on the delta lane are never cleared by fallback.
    if paired_ids_only && !abort_sweep {
        sweep.remove_observed_roots(&delta_round_tombstoned);
        sweep.merge_delta_root_items(&delta_round_items);
        for next in &mut next_entries {
            if next.lane_id == "root" {
                next.preserved_root_ids
                    .extend(sweep.preserved_live_root_ids().map(str::to_owned));
            }
        }
    }
    Ok((next_entries, abort_sweep))
}

/// Crawls the root container parent lane paired with an unwatermarked
/// root-membership sweep and reconciles local container/document effective
/// access levels once the sweep drains cleanly.
///
/// # Errors
/// Returns [`SyncError`] on HTTP failure, protocol violation, pagination
/// overflow, or SQLite repository error.
pub fn crawl_root_parent_lane_with_membership<S, H, K>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    paused_org_ids: &StringSet,
    revalidation_revision: &str,
    now_iso: &str,
) -> Result<ParentLaneCrawlOutcome, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let mut ignored = StringMap::new();
    crawl_root_parent_lane_with_membership_with_fenced_cache(
        storage,
        client,
        paused_org_ids,
        &mut ignored,
        revalidation_revision,
        now_iso,
    )
}

/// Variant of [`crawl_root_parent_lane_with_membership`] that records already-tried
/// un-clearable `AccessRevoked` fence generations in `attempted_fenced_generations`
/// so quiet warm catch-up polls do not repeat full fallback listings until the
/// fence changes or a new invalidation clears the cache.
///
/// # Errors
/// Returns [`SyncError`] on HTTP failure, protocol violation, pagination
/// overflow, or SQLite repository error.
pub fn crawl_root_parent_lane_with_membership_with_fenced_cache<S, H, K>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    paused_org_ids: &StringSet,
    attempted_fenced_generations: &mut StringMap<i64>,
    revalidation_revision: &str,
    now_iso: &str,
) -> Result<ParentLaneCrawlOutcome, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let saved_watermark = get_container_sync_watermark(storage, &ContainerSyncLane::Parent(None))?
        .map(|wm| SyncWatermarkWire {
            id: wm.watermark_id,
            updated_at: wm.watermark_updated_at,
        });
    let paired_ids_only = saved_watermark.is_some();

    let mut active_entries = Vec::with_capacity(if paired_ids_only { 2 } else { 1 });
    active_entries.push(make_root_batch_entry(
        "root",
        saved_watermark,
        ParentLaneMode::Delta,
        paused_org_ids,
        revalidation_revision,
    ));
    if paired_ids_only {
        active_entries.push(make_root_batch_entry(
            ROOT_MEMBERSHIP_LANE_ID,
            None,
            ParentLaneMode::MembershipIds,
            paused_org_ids,
            revalidation_revision,
        ));
    }

    let step_ctx = RootMembershipStepCtx {
        paused_org_ids,
        attempted_fenced_generations,
        revalidation_revision,
    };
    let mut combined = ParentLaneCrawlOutcome::default();
    let mut sweep = RootMembershipSweep::new();
    let mut sweep_error: Option<SyncError> = None;

    for _ in 0..MAX_LANE_CRAWL_PAGES {
        let steps =
            step_container_parent_lanes_batch(storage, client, now_iso, &mut active_entries)?;
        let (next_entries, abort_sweep) = advance_root_crawl_round(
            storage,
            active_entries,
            steps,
            paired_ids_only,
            &step_ctx,
            &mut combined,
            &mut sweep,
            &mut sweep_error,
        )?;
        if abort_sweep || next_entries.is_empty() {
            if !abort_sweep
                && let Some(reconciled) = sweep.finish_and_reconcile(
                    storage,
                    paused_org_ids,
                    revalidation_revision,
                    now_iso,
                )?
            {
                apply_reconcile_outcome_to_crawl(&mut combined, reconciled);
            }
            record_fenced_root_fallback_results(
                storage,
                attempted_fenced_generations,
                &combined.hydrated_container_ids,
                &combined.fenced_container_ids,
            )?;
            if !abort_sweep && let Some(err) = sweep_error {
                return Err(err);
            }
            return Ok(combined);
        }
        active_entries = next_entries;
    }

    Err(SyncError::Protocol(format!(
        "parent lane crawl exceeded {MAX_LANE_CRAWL_PAGES} pages"
    )))
}
