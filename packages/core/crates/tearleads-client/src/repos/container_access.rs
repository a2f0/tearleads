//! Local container and document `effective_access_level` derivation and
//! propagation across SQLite (`containers`, `documents`,
//! `document_container_projection`, `container_sync_watermarks`, and
//! `document_lane_revalidations`).
//!
//! Tearleads' container access model is monotonically non-decreasing down every
//! parent -> child edge (`effective(C) = max(directGrant(C), effective(parent))`),
//! and every document's effective access is the maximum across its readable
//! linked containers (`effective(D) = max_{C in links(D)} effective(C)`).
//! Completing an unwatermarked root-membership sweep determines the exact
//! `effective_access_level` and `root_lane_member` of every synced container
//! and linked document locally in one SQLite savepoint without re-crawling
//! unchanged subtrees or document lanes.
//!
//! Exception: an organization's `Roster Profiles` system container withholds
//! bound roster profiles from non-`admin` callers on the server. Whenever a
//! `Roster Profiles` container transitions from non-`"admin"` to `"admin"`, its
//! document-lane watermark is cleared and an owed `document_lane_revalidations`
//! row is recorded inside the same savepoint.

use tearleads_core::canonical::{StringMap, StringSet};

use crate::ports::{SqlValue, StoragePort};

pub(crate) use super::container_access_docs::list_document_ids_linked_to_containers;
pub use super::container_access_docs::{
    CONTAINER_METADATA_APP_KIND, access_level_rank, confirm_container_signed_access,
    normalize_effective_access_level, recompute_documents_effective_access_for_server_ids,
};
use super::container_access_docs::{
    apply_propagated_access_updates, build_index, child_propagated_level,
    finalize_access_change_side_effects, find_index, level_from_rank,
    record_roster_admin_promotion,
};
use super::containers::{
    ContainerRecord, list_all_containers, list_unsynced_container_move_sources,
};
use super::listed_places::{SignedAccessInfo, list_listed_places, list_signed_access_info};
use super::{RepoError, run_in_savepoint};

/// Defensive cycle/depth cap aligned with `MAX_CONTAINER_PATH_DEPTH` in `tearleads-engine`.
const MAX_CONTAINER_PATH_DEPTH: usize = 100;

/// Summary of local container and document access updates produced by root-access
/// reconciliation or incremental parent-lane access propagation.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RootAccessReconcileOutcome {
    /// Synced containers whose `effective_access_level` changed.
    pub updated_container_ids: Vec<String>,
    /// Synced containers whose `root_lane_member` flag changed.
    pub root_member_changed_ids: Vec<String>,
    /// Total `documents` rows (`container-metadata` + ordinary synced docs) updated.
    pub updated_document_count: usize,
    /// `Roster Profiles` system container IDs promoted from non-`"admin"` to `"admin"`
    /// whose document-lane watermark was deleted and revalidation was recorded.
    pub roster_profile_admin_promoted_ids: Vec<String>,
}

impl RootAccessReconcileOutcome {
    /// Returns `true` when any container, document, or roster promotion state changed.
    #[must_use]
    pub fn any_changed(&self) -> bool {
        !self.updated_container_ids.is_empty()
            || !self.root_member_changed_ids.is_empty()
            || self.updated_document_count > 0
            || !self.roster_profile_admin_promoted_ids.is_empty()
    }
}

struct DeriveContext<'a> {
    containers: &'a [ContainerRecord],
    index: &'a [(&'a str, usize)],
    observed: &'a StringMap<String>,
    paused_org_ids: &'a StringSet,
    server_places: &'a StringMap<Option<String>>,
    signed_access: &'a StringMap<SignedAccessInfo>,
}

/// Where the server has the folders that are shown somewhere else here: the user is moving
/// them, or their signed heads are not read yet. Their rights come from there.
fn list_server_places<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<StringMap<Option<String>>, RepoError> {
    let mut places = StringMap::from_iter(list_unsynced_container_move_sources(storage)?);
    places.extend(list_listed_places(storage)?);
    Ok(places)
}

fn effective_parent_for_access<'a>(
    ctr: &'a ContainerRecord,
    server_places: &'a StringMap<Option<String>>,
) -> Option<&'a str> {
    server_places
        .get(&ctr.id)
        .unwrap_or(&ctr.parent_id)
        .as_deref()
}

fn resolve_derived_level(
    idx: usize,
    ctx: &DeriveContext<'_>,
    memo: &mut [Option<&'static str>],
    visiting: &mut [bool],
    depth: usize,
) -> &'static str {
    if let Some(Some(cached)) = memo.get(idx) {
        return cached;
    }
    let Some(ctr) = ctx.containers.get(idx) else {
        return "read";
    };
    if let Some(signed_info) = ctx.signed_access.get(ctr.id.as_str()) {
        if let Some(slot) = memo.get_mut(idx) {
            *slot = Some(signed_info.effective);
        }
        return signed_info.effective;
    }
    let stored = normalize_effective_access_level(&ctr.effective_access_level);
    if depth >= MAX_CONTAINER_PATH_DEPTH || visiting.get(idx).copied().unwrap_or(true) {
        return stored;
    }
    if let Some(slot) = visiting.get_mut(idx) {
        *slot = true;
    }

    let observed_rank = ctx
        .observed
        .get(ctr.id.as_str())
        .map(|lvl| access_level_rank(lvl));
    let parent_rank = effective_parent_for_access(ctr, ctx.server_places)
        .and_then(|pid| find_index(ctx.index, pid))
        .filter(|&p_idx| {
            ctx.containers.get(p_idx).is_some_and(|parent| {
                parent.server_created_at.is_some()
                    && !ctx.paused_org_ids.contains(&parent.organization_id)
                    && parent.organization_id == ctr.organization_id
            })
        })
        .map(|p_idx| {
            access_level_rank(resolve_derived_level(p_idx, ctx, memo, visiting, depth + 1))
        });

    let derived = match (observed_rank, parent_rank) {
        (Some(obs), Some(par)) => level_from_rank(obs.max(par)),
        (Some(obs), None) => level_from_rank(obs),
        (None, Some(par)) => level_from_rank(par),
        (None, None) => stored,
    };

    if let Some(slot) = visiting.get_mut(idx) {
        *slot = false;
    }
    if let Some(slot) = memo.get_mut(idx) {
        *slot = Some(derived);
    }
    derived
}

/// Reconciles `containers.effective_access_level`, `containers.root_lane_member`,
/// `container-metadata` rows, ordinary linked `documents.effective_access_level`,
/// and `Roster Profiles` admin promotions from a complete unwatermarked
/// root-lane membership sweep (`observed_access_by_id: container_id -> level`).
///
/// Performs zero SQLite writes when no synced non-paused container changed.
///
/// # Errors
/// Returns [`RepoError`] on SQLite storage or row-decoding failure.
pub fn reconcile_root_membership_and_effective_access<S: StoragePort + ?Sized>(
    storage: &mut S,
    observed_access_by_id: &StringMap<String>,
    paused_org_ids: &StringSet,
    revalidation_revision: &str,
    now_iso: &str,
) -> Result<RootAccessReconcileOutcome, RepoError> {
    run_in_savepoint(storage, "reconcile_root_access", |tx| {
        let containers = list_all_containers(tx)?;
        if containers.is_empty() {
            return Ok(RootAccessReconcileOutcome::default());
        }
        let server_places = list_server_places(tx)?;
        let signed_access = list_signed_access_info(tx)?;
        let index = build_index(&containers);
        let ctx = DeriveContext {
            containers: &containers,
            index: &index,
            observed: observed_access_by_id,
            paused_org_ids,
            server_places: &server_places,
            signed_access: &signed_access,
        };
        let mut memo = vec![None; containers.len()];
        let mut visiting = vec![false; containers.len()];

        let mut update_rows: Vec<Vec<SqlValue>> = Vec::new();
        let mut updated_levels: Vec<(&str, &'static str)> = Vec::new();
        let mut outcome = RootAccessReconcileOutcome::default();

        for (idx, ctr) in containers.iter().enumerate() {
            if ctr.server_created_at.is_none() || paused_org_ids.contains(&ctr.organization_id) {
                continue;
            }
            let derived_level = resolve_derived_level(idx, &ctx, &mut memo, &mut visiting, 0);
            let old_level = normalize_effective_access_level(&ctr.effective_access_level);
            let is_observed = observed_access_by_id.contains_key(ctr.id.as_str());
            let new_root_member = if ctr.parent_id.is_none() {
                ctr.root_lane_member || is_observed
            } else {
                is_observed
            };

            let level_changed = derived_level != ctr.effective_access_level;
            let root_member_changed = new_root_member != ctr.root_lane_member;
            if !level_changed && !root_member_changed {
                continue;
            }
            update_rows.push(vec![
                SqlValue::Text(derived_level.to_owned()),
                SqlValue::Integer(i64::from(new_root_member)),
                SqlValue::Text(now_iso.to_owned()),
                SqlValue::Text(ctr.id.clone()),
            ]);
            if level_changed {
                outcome.updated_container_ids.push(ctr.id.clone());
                updated_levels.push((ctr.id.as_str(), derived_level));
                record_roster_admin_promotion(
                    ctr,
                    old_level,
                    derived_level,
                    &mut outcome.roster_profile_admin_promoted_ids,
                );
            }
            if root_member_changed {
                outcome.root_member_changed_ids.push(ctr.id.clone());
            }
        }

        if update_rows.is_empty() {
            return Ok(outcome);
        }
        let _ = tx.exec_many(
            r#"UPDATE "containers"
               SET effective_access_level = ?1, root_lane_member = ?2, local_updated_at = ?3
               WHERE id = ?4"#,
            &update_rows,
        )?;
        finalize_access_change_side_effects(
            tx,
            &updated_levels,
            &outcome.roster_profile_admin_promoted_ids,
            revalidation_revision,
            now_iso,
            &mut outcome.updated_document_count,
        )?;
        Ok(outcome)
    })
}

struct PropagationWork<'a> {
    updated_levels: Vec<(&'a str, &'static str)>,
    descendant_updates: Vec<Vec<SqlValue>>,
    signed_updates: Vec<Vec<SqlValue>>,
    outcome: RootAccessReconcileOutcome,
}

fn build_children_by_parent(
    containers: &[ContainerRecord],
    index: &[(&str, usize)],
    server_places: &StringMap<Option<String>>,
) -> Vec<Vec<usize>> {
    let mut children_by_parent: Vec<Vec<usize>> = vec![Vec::new(); containers.len()];
    for (idx, ctr) in containers.iter().enumerate() {
        if let Some(p_idx) =
            effective_parent_for_access(ctr, server_places).and_then(|pid| find_index(index, pid))
            && let Some(children) = children_by_parent.get_mut(p_idx)
        {
            children.push(idx);
        }
    }
    children_by_parent
}

struct PropagationContext<'a> {
    paused_org_ids: &'a StringSet,
    server_places: &'a StringMap<Option<String>>,
    listed_places: &'a StringMap<Option<String>>,
    signed_access: &'a StringMap<SignedAccessInfo>,
    verified_ancestors: bool,
    now_iso: &'a str,
}

fn seed_propagation_roots(
    containers: &[ContainerRecord],
    index: &[(&str, usize)],
    changed_containers: &[(&str, &str)],
    paused_org_ids: &StringSet,
    changed_level_by_idx: &mut [Option<&'static str>],
    visited: &mut [bool],
    outcome: &mut RootAccessReconcileOutcome,
) -> Vec<(usize, &'static str, usize)> {
    let mut stack = Vec::new();
    for &(cid, prev_level) in changed_containers {
        let Some(idx) = find_index(index, cid) else {
            continue;
        };
        let Some(ctr) = containers.get(idx) else {
            continue;
        };
        if ctr.server_created_at.is_none() || paused_org_ids.contains(&ctr.organization_id) {
            continue;
        }
        let new_level = normalize_effective_access_level(&ctr.effective_access_level);
        if let Some(slot) = changed_level_by_idx.get_mut(idx) {
            *slot = Some(new_level);
        }
        record_roster_admin_promotion(
            ctr,
            prev_level,
            new_level,
            &mut outcome.roster_profile_admin_promoted_ids,
        );
        if let Some(slot) = visited.get_mut(idx) {
            *slot = true;
        }
        stack.push((idx, new_level, 0));
    }
    stack
}

fn collect_descendant_access_updates<'a>(
    containers: &'a [ContainerRecord],
    changed_containers: &[(&str, &str)],
    ctx: &PropagationContext<'_>,
) -> PropagationWork<'a> {
    let index = build_index(containers);
    let children_by_parent = build_children_by_parent(containers, &index, ctx.server_places);

    let mut changed_level_by_idx: Vec<Option<&'static str>> = vec![None; containers.len()];
    let mut visited = vec![false; containers.len()];
    let mut descendant_updates: Vec<Vec<SqlValue>> = Vec::new();
    let mut signed_updates: Vec<Vec<SqlValue>> = Vec::new();
    let mut outcome = RootAccessReconcileOutcome::default();
    let mut stack = seed_propagation_roots(
        containers,
        &index,
        changed_containers,
        ctx.paused_org_ids,
        &mut changed_level_by_idx,
        &mut visited,
        &mut outcome,
    );

    while let Some((parent_idx, parent_level, depth)) = stack.pop() {
        if depth >= MAX_CONTAINER_PATH_DEPTH {
            continue;
        }
        let (Some(parent_ctr), Some(children)) = (
            containers.get(parent_idx),
            children_by_parent.get(parent_idx),
        ) else {
            continue;
        };
        for &child_idx in children {
            if visited.get(child_idx).copied().unwrap_or(true) {
                continue;
            }
            let Some(child) = containers.get(child_idx) else {
                continue;
            };
            if child.server_created_at.is_none()
                || child.organization_id != parent_ctr.organization_id
                || ctx.paused_org_ids.contains(&child.organization_id)
            {
                continue;
            }
            let old_level = normalize_effective_access_level(&child.effective_access_level);
            let child_new = child_propagated_level(
                child,
                &parent_ctr.id,
                old_level,
                parent_level,
                ctx.signed_access,
                ctx.listed_places,
                ctx.verified_ancestors,
            );
            if let Some(slot) = visited.get_mut(child_idx) {
                *slot = true;
            }
            let signed_changed = ctx.verified_ancestors
                && ctx
                    .signed_access
                    .get(child.id.as_str())
                    .is_some_and(|info| info.effective != child_new);
            if signed_changed {
                signed_updates.push(vec![
                    SqlValue::Text(child.id.clone()),
                    SqlValue::Text(child_new.to_owned()),
                ]);
            }
            let container_changed = child_new != child.effective_access_level;
            if container_changed {
                descendant_updates.push(vec![
                    SqlValue::Text(child_new.to_owned()),
                    SqlValue::Text(ctx.now_iso.to_owned()),
                    SqlValue::Text(child.id.clone()),
                ]);
                outcome.updated_container_ids.push(child.id.clone());
                if let Some(slot) = changed_level_by_idx.get_mut(child_idx) {
                    *slot = Some(child_new);
                }
                record_roster_admin_promotion(
                    child,
                    old_level,
                    child_new,
                    &mut outcome.roster_profile_admin_promoted_ids,
                );
            }
            if container_changed || signed_changed {
                stack.push((child_idx, child_new, depth + 1));
            }
        }
    }

    let updated_levels = changed_level_by_idx
        .into_iter()
        .enumerate()
        .filter_map(|(idx, lvl)| lvl.and_then(|l| containers.get(idx).map(|c| (c.id.as_str(), l))))
        .collect();
    PropagationWork {
        updated_levels,
        descendant_updates,
        signed_updates,
        outcome,
    }
}

pub(super) fn propagate_access_change_in_tx<S: StoragePort + ?Sized>(
    tx: &mut S,
    changed_containers: &[(&str, &str)],
    paused_org_ids: &StringSet,
    verified_ancestors: bool,
    revalidation_revision: &str,
    now_iso: &str,
) -> Result<RootAccessReconcileOutcome, RepoError> {
    if changed_containers.is_empty() {
        return Ok(RootAccessReconcileOutcome::default());
    }
    let containers = list_all_containers(tx)?;
    let listed_places = list_listed_places(tx)?;
    let mut server_places = StringMap::from_iter(list_unsynced_container_move_sources(tx)?);
    server_places.extend(listed_places.clone());
    let signed_access = list_signed_access_info(tx)?;
    let ctx = PropagationContext {
        paused_org_ids,
        server_places: &server_places,
        listed_places: &listed_places,
        signed_access: &signed_access,
        verified_ancestors,
        now_iso,
    };
    let mut work = collect_descendant_access_updates(&containers, changed_containers, &ctx);
    apply_propagated_access_updates(tx, &work.descendant_updates, &work.signed_updates)?;
    finalize_access_change_side_effects(
        tx,
        &work.updated_levels,
        &work.outcome.roster_profile_admin_promoted_ids,
        revalidation_revision,
        now_iso,
        &mut work.outcome.updated_document_count,
    )?;
    Ok(work.outcome)
}

/// Incrementally propagates container effective-access (or parent-link) changes
/// observed during full-page parent-lane hydration down local subtrees, updates
/// affected `container-metadata` and ordinary linked `documents` rows, and
/// resets `Roster Profiles` document lanes when promoted to `"admin"`.
///
/// # Errors
/// Returns [`RepoError`] on SQLite storage or row-decoding failure.
pub fn propagate_container_effective_access_change<S: StoragePort + ?Sized>(
    storage: &mut S,
    changed_containers: &[(&str, &str)],
    paused_org_ids: &StringSet,
    revalidation_revision: &str,
    now_iso: &str,
) -> Result<RootAccessReconcileOutcome, RepoError> {
    if changed_containers.is_empty() {
        return Ok(RootAccessReconcileOutcome::default());
    }
    run_in_savepoint(storage, "propagate_container_access", |tx| {
        propagate_access_change_in_tx(
            tx,
            changed_containers,
            paused_org_ids,
            false,
            revalidation_revision,
            now_iso,
        )
    })
}
