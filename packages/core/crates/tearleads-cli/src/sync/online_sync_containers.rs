//! Scoped container-tree discovery (`--org` and paused-org filtering with
//! out-of-scope root pruning) for [`crate::online_sync`].

use std::collections::{BTreeMap, BTreeSet, VecDeque};

use tearleads_client::ports::{ClockPort, HttpPort, RngPort, StoragePort, StringSet};
use tearleads_client::repos::containers::{
    ContainerRecord, delete_containers_cascade, get_container, list_all_containers,
};
use tearleads_client::repos::run_in_savepoint;
use tearleads_client::repos::watermarks::{ContainerSyncLane, delete_container_sync_watermark};
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::containers::{
    crawl_container_parent_lane, crawl_root_parent_lane_with_membership,
};
use tearleads_engine::sync::document_write::random_uuid_v4;
use tearleads_engine::sync::http::SyncHttpClient;

use crate::error::CliError;
use crate::online_sync_refusals::{
    RefusedItemKind, RefusedSyncItem, clear_unverified_container_organizations,
    is_item_verification_refusal,
};

const MAX_CONTAINERS_PER_SYNC: usize = 100_000;

/// Crawls the root parent lane and BFS-crawls child parent lanes for every
/// container belonging to `target_org_ids`, returning them parent-first.
pub(crate) fn crawl_target_container_tree<S, H, K, R>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    rng: &mut R,
    target_org_ids: &BTreeSet<String>,
    skipped_paused_org_ids: &[String],
    now_iso: &str,
) -> Result<Vec<ContainerRecord>, CliError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    crawl_target_container_tree_with_refusals(
        storage,
        client,
        rng,
        target_org_ids,
        skipped_paused_org_ids,
        now_iso,
        None,
    )
}

/// Variant of [`crawl_target_container_tree`] that, when `refused_items` is
/// `Some`, skips child parent-lane verification/protocol refusals, resets the
/// affected parent lane watermark, and continues crawling sibling folders.
pub(crate) fn crawl_target_container_tree_with_refusals<S, H, K, R>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    rng: &mut R,
    target_org_ids: &BTreeSet<String>,
    skipped_paused_org_ids: &[String],
    now_iso: &str,
    mut refused_items: Option<&mut Vec<RefusedSyncItem>>,
) -> Result<Vec<ContainerRecord>, CliError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    let pre_existing = list_all_containers(storage)?;
    let pre_existing_ids: BTreeSet<String> = pre_existing.iter().map(|c| c.id.clone()).collect();
    let mut paused_org_ids: StringSet = skipped_paused_org_ids.iter().cloned().collect();
    for ctr in &pre_existing {
        if !target_org_ids.contains(&ctr.organization_id) {
            let _ = paused_org_ids.insert(ctr.organization_id.clone());
        }
    }
    let rev = random_uuid_v4(rng)?;
    let root_res =
        crawl_root_parent_lane_with_membership(storage, client, &paused_org_ids, &rev, now_iso);

    // The root parent lane returns root containers across every organization.
    // Always remove newly inserted roots belonging to non-target or paused orgs
    // and reset the root watermark BEFORE propagating any sweep/fallback error
    // so `--org <id>` and paused-org skipping never leak them into the store or
    // exported archive, and a future unfiltered sync discovers them cleanly.
    let out_of_scope_roots: Vec<String> = list_all_containers(storage)?
        .into_iter()
        .filter(|c| {
            !target_org_ids.contains(&c.organization_id) && !pre_existing_ids.contains(&c.id)
        })
        .map(|c| c.id)
        .collect();
    if !out_of_scope_roots.is_empty() {
        let refs: Vec<&str> = out_of_scope_roots.iter().map(String::as_str).collect();
        run_in_savepoint(storage, "prune_out_of_scope_roots", |tx| {
            delete_containers_cascade(tx, &refs)?;
            clear_unverified_container_organizations(tx, &refs)?;
            let _ = delete_container_sync_watermark(tx, &ContainerSyncLane::Parent(None))?;
            Ok(())
        })?;
    }

    let root_outcome = root_res?;
    if let Some(failure) = root_outcome.lane_failure {
        return Err(CliError::Runtime(format!(
            "failed to discover root containers (HTTP {}): {}",
            failure.status, failure.error
        )));
    }

    let mut queue = VecDeque::new();
    let mut queued = BTreeSet::new();
    for ctr in list_all_containers(storage)? {
        if target_org_ids.contains(&ctr.organization_id) && queued.insert(ctr.id.clone()) {
            queue.push_back(ctr.id);
        }
    }

    let mut visited = 0_usize;
    while let Some(parent_id) = queue.pop_front() {
        visited += 1;
        if visited > MAX_CONTAINERS_PER_SYNC {
            return Err(SyncError::Protocol(
                "container tree crawl exceeded maximum safety bound".to_owned(),
            )
            .into());
        }
        let outcome =
            match crawl_container_parent_lane(storage, client, Some(&parent_id), &rev, now_iso) {
                Ok(outcome) => outcome,
                Err(err) if is_item_verification_refusal(&err) => {
                    if let Some(refused) = refused_items.as_deref_mut() {
                        let _ = delete_container_sync_watermark(
                            storage,
                            &ContainerSyncLane::Parent(Some(parent_id.clone())),
                        )?;
                        refused.push(RefusedSyncItem {
                            kind: RefusedItemKind::Folder,
                            id: parent_id,
                            reason: err.to_string(),
                        });
                        continue;
                    }
                    return Err(err.into());
                }
                Err(err) => return Err(err.into()),
            };
        if let Some(failure) = outcome.lane_failure {
            return Err(CliError::Runtime(format!(
                "failed to discover child containers of {parent_id} (HTTP {}): {}",
                failure.status, failure.error
            )));
        }
        for child_id in outcome.hydrated_container_ids {
            if let Some(child) = get_container(storage, &child_id)?
                && target_org_ids.contains(&child.organization_id)
                && queued.insert(child.id.clone())
            {
                queue.push_back(child.id);
            }
        }
    }

    let target_containers: Vec<ContainerRecord> = list_all_containers(storage)?
        .into_iter()
        .filter(|c| target_org_ids.contains(&c.organization_id))
        .collect();
    Ok(order_containers_parent_first(target_containers))
}

fn order_containers_parent_first(containers: Vec<ContainerRecord>) -> Vec<ContainerRecord> {
    let by_id: BTreeMap<String, ContainerRecord> =
        containers.into_iter().map(|c| (c.id.clone(), c)).collect();
    let mut ordered = Vec::with_capacity(by_id.len());
    let mut placed = BTreeSet::new();
    for _ in 0..=by_id.len() {
        let mut progressed = false;
        for (id, ctr) in &by_id {
            if placed.contains(id) {
                continue;
            }
            let parent_ready = ctr
                .parent_id
                .as_deref()
                .is_none_or(|pid| !by_id.contains_key(pid) || placed.contains(pid));
            if parent_ready {
                let _ = placed.insert(id.clone());
                ordered.push(ctr.clone());
                progressed = true;
            }
        }
        if !progressed {
            break;
        }
    }
    for (id, ctr) in by_id {
        if !placed.contains(&id) {
            ordered.push(ctr);
        }
    }
    ordered
}
