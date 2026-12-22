//! Which folders go with those that the server says are removed.

use crate::ports::{SqlValue, StoragePort};
use tearleads_core::canonical::{StringMap, StringSet};

use super::containers::get_container_tombstone;
use super::intents::CANCELLED_HOLD_KIND;
use super::listed_places::list_listed_places;
use super::{RepoError, exec_sql, opt_text, req_text};

/// Maps each container with an unsynced `container.move` intent to its
/// server-known origin parent so quarantining an optimistic move destination
/// never cascades into a folder the server still keeps outside that subtree.
/// Local-only `container.create` intents are excluded so quarantined creates
/// still flow through `reconcile_quarantined_creates_in_tx` into Recovery Folders.
fn load_unsynced_move_origin_parents<S: StoragePort + ?Sized>(
    tx: &mut S,
) -> Result<StringMap<String>, RepoError> {
    let res = exec_sql(
        tx,
        r#"SELECT subject_id,
                  CASE
                    WHEN hold_kind = ?1 AND target_container_id <> ''
                      THEN target_container_id
                    ELSE source_container_id
                  END AS origin_parent_id
           FROM "local_intents"
           WHERE lane = 'container.move'
             AND sync_status <> 'synced'
             AND (
               (source_container_id IS NOT NULL AND source_container_id <> '')
               OR (hold_kind = ?1 AND target_container_id <> '')
             )
           ORDER BY created_at ASC, id ASC"#,
        vec![SqlValue::Text(CANCELLED_HOLD_KIND.to_owned())],
    )?;
    let mut origins = StringMap::new();
    for row in &res.rows {
        let subject_id = req_text(row, "local_intents", "subject_id")?;
        if origins.contains_key(&subject_id) {
            continue;
        }
        if let Some(origin) =
            opt_text(row, "local_intents", "origin_parent_id")?.filter(|s| !s.is_empty())
        {
            let _ = origins.insert(subject_id, origin);
        }
    }
    Ok(origins)
}

/// Whether the folder is removed now, or was before and has not come back since.
fn is_gone<S: StoragePort + ?Sized>(
    tx: &mut S,
    quarantined: &StringSet,
    id: &str,
) -> Result<bool, RepoError> {
    Ok(quarantined.contains(id) || get_container_tombstone(tx, id)?.is_some_and(|t| !t.cleared))
}

/// Every folder that goes with the removed ones, and the removed ones themselves, each with
/// the time of its removal.
pub(super) fn collect_quarantine_entries<'a, S: StoragePort + ?Sized>(
    tx: &mut S,
    removals: &[(&'a str, &'a str)],
    preserved_ids: &StringSet,
) -> Result<Vec<(String, &'a str)>, RepoError> {
    let move_origins = load_unsynced_move_origin_parents(tx)?;
    let listed_places = list_listed_places(tx)?;
    let mut edges: Vec<(String, String, &'a str)> = Vec::new();
    let mut quarantined = StringSet::new();
    let mut entries: Vec<(String, &'a str)> = Vec::new();

    for &(root_id, updated_at) in removals {
        if !quarantined.insert(root_id.to_owned()) {
            continue;
        }
        entries.push((root_id.to_owned(), updated_at));
        // A folder that has outlived its signed place is in the listed one.
        let res = exec_sql(
            tx,
            r#"WITH RECURSIVE subtree(id, fenced_by) AS (
                 SELECT ?1, NULL
                 UNION
                 SELECT c.id, s.id FROM "containers" c JOIN subtree s ON c.parent_id = s.id
                 UNION
                 SELECT c.id, s.id FROM subtree s
                   JOIN "container_listed_places" l ON l.parent_id = s.id
                   JOIN "containers" c ON c.id = l.id
                   JOIN "container_hydration_tombstones" t
                     ON t.container_id = c.parent_id AND t.cleared = 0
               )
               SELECT id, fenced_by FROM subtree"#,
            vec![SqlValue::Text(root_id.to_owned())],
        )?;
        for row in &res.rows {
            if let Some(parent) = opt_text(row, "containers", "fenced_by")? {
                edges.push((parent, req_text(row, "containers", "id")?, updated_at));
            }
        }
    }

    // Prune preserved containers, folders only placed under a removed
    // destination by an unsynced move whose origin parent survives, and folders
    // that a listing has shown since in a parent that survives. Iterates to a
    // fixpoint so moves entirely inside the quarantined subtree (origin also
    // quarantined) still cascade cleanly.
    loop {
        let mut changed = false;
        for (parent, child, updated_at) in &edges {
            if !quarantined.contains(parent)
                || quarantined.contains(child)
                || preserved_ids.contains(child)
            {
                continue;
            }
            if let Some(origin) = move_origins.get(child)
                && !is_gone(tx, &quarantined, origin)?
            {
                continue;
            }
            // It is still shown in its last signed place, and nothing lists it again.
            let is_listed_elsewhere = match listed_places.get(child) {
                Some(Some(listed)) => !is_gone(tx, &quarantined, listed)?,
                Some(None) => true,
                None => false,
            };
            if is_listed_elsewhere {
                continue;
            }
            let _ = quarantined.insert(child.clone());
            entries.push((child.clone(), *updated_at));
            changed = true;
        }
        if !changed {
            break;
        }
    }
    Ok(entries)
}
