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

use std::collections::{BTreeMap, BTreeSet, VecDeque};

use crate::ports::{SqlValue, StoragePort};

pub(crate) use super::container_access_docs::list_document_ids_linked_to_containers;
pub use super::container_access_docs::{
    access_level_rank, normalize_effective_access_level,
    recompute_documents_effective_access_for_server_ids,
};
use super::container_access_docs::{
    finalize_access_change_side_effects, is_roster_profiles_container, level_from_rank,
};
use super::containers::{ContainerRecord, list_all_containers};
use super::{RepoError, run_in_savepoint};

const MAX_CONTAINER_PATH_DEPTH: usize = 100;

/// Summary of local container and document effective-access reconciliation.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct RootAccessReconcileOutcome {
    /// Synced container IDs whose `effective_access_level` changed.
    pub updated_container_ids: Vec<String>,
    /// Synced container IDs whose `root_lane_member` flag changed.
    pub root_member_changed_ids: Vec<String>,
    /// Number of `documents` rows (ordinary + `container-metadata`) whose
    /// `effective_access_level` changed.
    pub updated_document_count: usize,
    /// `Roster Profiles` system containers that transitioned from non-`"admin"`
    /// to `"admin"` and had their document-lane watermark cleared and owed
    /// revalidation recorded.
    pub roster_profile_admin_promoted_ids: Vec<String>,
}

impl RootAccessReconcileOutcome {
    /// Returns `true` when any container access level, root-lane membership,
    /// document effective access level, or roster-profile promotion occurred.
    #[must_use]
    pub fn any_changed(&self) -> bool {
        !self.updated_container_ids.is_empty()
            || !self.root_member_changed_ids.is_empty()
            || self.updated_document_count > 0
            || !self.roster_profile_admin_promoted_ids.is_empty()
    }
}

struct DeriveContext<'a> {
    by_id: &'a BTreeMap<&'a str, &'a ContainerRecord>,
    observed: &'a BTreeMap<String, String>,
    paused_org_ids: &'a BTreeSet<String>,
}

fn resolve_derived_level<'a>(
    id: &'a str,
    ctx: &DeriveContext<'a>,
    memo: &mut BTreeMap<&'a str, &'static str>,
    visiting: &mut BTreeSet<&'a str>,
    depth: usize,
) -> &'static str {
    if let Some(&cached) = memo.get(id) {
        return cached;
    }
    let Some(ctr) = ctx.by_id.get(id).copied() else {
        return "read";
    };
    let stored = normalize_effective_access_level(&ctr.effective_access_level);
    if depth >= MAX_CONTAINER_PATH_DEPTH || !visiting.insert(id) {
        return stored;
    }

    let observed_rank = ctx.observed.get(id).map(|lvl| access_level_rank(lvl));
    let parent_rank = ctr
        .parent_id
        .as_deref()
        .and_then(|pid| ctx.by_id.get(pid).copied())
        .filter(|parent| {
            parent.server_created_at.is_some()
                && !ctx.paused_org_ids.contains(&parent.organization_id)
                && parent.organization_id == ctr.organization_id
        })
        .map(|parent| {
            access_level_rank(resolve_derived_level(
                parent.id.as_str(),
                ctx,
                memo,
                visiting,
                depth + 1,
            ))
        });

    let derived = match (observed_rank, parent_rank) {
        (Some(obs), Some(par)) => level_from_rank(obs.max(par)),
        (Some(obs), None) => level_from_rank(obs),
        (None, Some(par)) => level_from_rank(par),
        (None, None) => stored,
    };

    let _ = visiting.remove(id);
    let _ = memo.insert(id, derived);
    derived
}

/// Reconciles `containers.effective_access_level`, `containers.root_lane_member`,
/// linked `documents.effective_access_level`, `container-metadata` document rows,
/// and `Roster Profiles` admin-promotion watermarks from a completed unwatermarked
/// root-lane membership sweep (`observed_access_by_id: container_id -> level`).
///
/// Performs zero SQLite writes when no synced non-paused container changed.
///
/// # Errors
/// Returns [`RepoError`] on SQLite storage or row-decoding failure.
pub fn reconcile_root_membership_and_effective_access<S: StoragePort + ?Sized>(
    storage: &mut S,
    observed_access_by_id: &BTreeMap<String, String>,
    paused_org_ids: &BTreeSet<String>,
    revalidation_revision: &str,
    now_iso: &str,
) -> Result<RootAccessReconcileOutcome, RepoError> {
    run_in_savepoint(storage, "reconcile_root_access", |tx| {
        let containers = list_all_containers(tx)?;
        if containers.is_empty() {
            return Ok(RootAccessReconcileOutcome::default());
        }
        let by_id: BTreeMap<&str, &ContainerRecord> =
            containers.iter().map(|c| (c.id.as_str(), c)).collect();
        let ctx = DeriveContext {
            by_id: &by_id,
            observed: observed_access_by_id,
            paused_org_ids,
        };
        let mut memo: BTreeMap<&str, &'static str> = BTreeMap::new();
        let mut visiting: BTreeSet<&str> = BTreeSet::new();

        let mut update_rows: Vec<Vec<SqlValue>> = Vec::new();
        let mut updated_levels: Vec<(&str, &'static str)> = Vec::new();
        let mut outcome = RootAccessReconcileOutcome::default();

        for ctr in &containers {
            if ctr.server_created_at.is_none() || paused_org_ids.contains(&ctr.organization_id) {
                continue;
            }
            let derived_level =
                resolve_derived_level(ctr.id.as_str(), &ctx, &mut memo, &mut visiting, 0);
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
                if old_level != "admin"
                    && derived_level == "admin"
                    && is_roster_profiles_container(
                        &ctr.organization_id,
                        ctr.system_slot.as_deref(),
                    )
                {
                    outcome
                        .roster_profile_admin_promoted_ids
                        .push(ctr.id.clone());
                }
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
    changed_levels: BTreeMap<&'a str, &'static str>,
    descendant_updates: Vec<Vec<SqlValue>>,
    outcome: RootAccessReconcileOutcome,
}

fn collect_descendant_access_updates<'a>(
    containers: &'a [ContainerRecord],
    changed_containers: &[(&str, &str)],
    paused_org_ids: &BTreeSet<String>,
    now_iso: &str,
) -> PropagationWork<'a> {
    let by_id: BTreeMap<&str, &ContainerRecord> =
        containers.iter().map(|c| (c.id.as_str(), c)).collect();
    let mut children_by_parent: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
    for ctr in containers {
        if let Some(pid) = ctr.parent_id.as_deref() {
            children_by_parent
                .entry(pid)
                .or_default()
                .push(ctr.id.as_str());
        }
    }

    let mut work = PropagationWork {
        changed_levels: BTreeMap::new(),
        descendant_updates: Vec::new(),
        outcome: RootAccessReconcileOutcome::default(),
    };
    let mut queue: VecDeque<(&str, &str, &'static str, usize)> = VecDeque::new();
    let mut visited: BTreeSet<&str> = BTreeSet::new();

    for &(cid, prev_level) in changed_containers {
        let Some(ctr) = by_id.get(cid).copied() else {
            continue;
        };
        if ctr.server_created_at.is_none() || paused_org_ids.contains(&ctr.organization_id) {
            continue;
        }
        let old_norm = normalize_effective_access_level(prev_level);
        let new_norm = normalize_effective_access_level(&ctr.effective_access_level);
        let _ = work.changed_levels.insert(ctr.id.as_str(), new_norm);
        if old_norm != "admin"
            && new_norm == "admin"
            && is_roster_profiles_container(&ctr.organization_id, ctr.system_slot.as_deref())
            && !work
                .outcome
                .roster_profile_admin_promoted_ids
                .iter()
                .any(|existing| existing == &ctr.id)
        {
            work.outcome
                .roster_profile_admin_promoted_ids
                .push(ctr.id.clone());
        }
        if visited.insert(ctr.id.as_str()) {
            queue.push_back((ctr.id.as_str(), ctr.organization_id.as_str(), new_norm, 0));
        }
    }

    while let Some((pid, parent_org, parent_level, depth)) = queue.pop_front() {
        if depth >= MAX_CONTAINER_PATH_DEPTH {
            continue;
        }
        let Some(children) = children_by_parent.get(pid) else {
            continue;
        };
        for &child_id in children {
            let Some(child) = by_id.get(child_id).copied() else {
                continue;
            };
            if child.server_created_at.is_none()
                || paused_org_ids.contains(&child.organization_id)
                || child.organization_id != parent_org
            {
                continue;
            }
            let child_old = normalize_effective_access_level(&child.effective_access_level);
            let child_new = if child.root_lane_member {
                level_from_rank(access_level_rank(child_old).max(access_level_rank(parent_level)))
            } else {
                parent_level
            };
            if child_new != child.effective_access_level {
                work.descendant_updates.push(vec![
                    SqlValue::Text(child_new.to_owned()),
                    SqlValue::Text(now_iso.to_owned()),
                    SqlValue::Text(child.id.clone()),
                ]);
                work.outcome.updated_container_ids.push(child.id.clone());
                let _ = work.changed_levels.insert(child.id.as_str(), child_new);
                if child_old != "admin"
                    && child_new == "admin"
                    && is_roster_profiles_container(
                        &child.organization_id,
                        child.system_slot.as_deref(),
                    )
                {
                    work.outcome
                        .roster_profile_admin_promoted_ids
                        .push(child.id.clone());
                }
            }
            if visited.insert(child.id.as_str()) {
                queue.push_back((
                    child.id.as_str(),
                    child.organization_id.as_str(),
                    child_new,
                    depth + 1,
                ));
            }
        }
    }
    work
}

/// Incrementally propagates container effective-access (or parent-link) changes
/// observed during full-page parent-lane hydration down local subtrees, updates
/// affected `container-metadata` and ordinary linked `documents` rows, and
/// resets `Roster Profiles` document lanes when promoted to `"admin"`.
///
/// Each tuple in `changed_containers` is `(container_id, previous_effective_access_level)`
/// captured before the updated container row was persisted. Non-`root_lane_member`
/// descendants adopt their parent's level exactly (upgrades and downgrades);
/// `root_lane_member` descendants only upgrade when the parent's rank strictly
/// exceeds their stored level (preserving their own direct grant until a full
/// root-membership sweep).
///
/// # Errors
/// Returns [`RepoError`] on SQLite storage or row-decoding failure.
pub fn propagate_container_effective_access_change<S: StoragePort + ?Sized>(
    storage: &mut S,
    changed_containers: &[(&str, &str)],
    paused_org_ids: &BTreeSet<String>,
    revalidation_revision: &str,
    now_iso: &str,
) -> Result<RootAccessReconcileOutcome, RepoError> {
    if changed_containers.is_empty() {
        return Ok(RootAccessReconcileOutcome::default());
    }
    run_in_savepoint(storage, "propagate_container_access", |tx| {
        let containers = list_all_containers(tx)?;
        let mut work = collect_descendant_access_updates(
            &containers,
            changed_containers,
            paused_org_ids,
            now_iso,
        );
        if !work.descendant_updates.is_empty() {
            let _ = tx.exec_many(
                r#"UPDATE "containers"
                   SET effective_access_level = ?1, local_updated_at = ?2
                   WHERE id = ?3"#,
                &work.descendant_updates,
            )?;
        }
        let updated_levels: Vec<(&str, &'static str)> = work.changed_levels.into_iter().collect();
        finalize_access_change_side_effects(
            tx,
            &updated_levels,
            &work.outcome.roster_profile_admin_promoted_ids,
            revalidation_revision,
            now_iso,
            &mut work.outcome.updated_document_count,
        )?;
        Ok(work.outcome)
    })
}
