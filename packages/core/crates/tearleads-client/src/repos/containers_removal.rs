//! Explicit deletion cascade vs unsigned discovery quarantine for containers.
//!
//! Aligned with `formal/tla/container-keying/ContainerTombstoneRecovery.tla`:
//! - [`quarantine_containers_discovery`] handles unsigned listing tombstones
//!   and unsigned `404 container_not_found` responses: it fences every removed
//!   container and every cached descendant with [`TombstoneReason::AccessRevoked`]
//!   (`LateProofNeverRestores`) while retaining `local_intents` and
//!   `documents` metadata rows (`LocalWorkSurvives`). Each of them comes back
//!   by its own verified read (`container_restorations`).
//! - [`delete_containers_cascade`] handles explicit user-authorized container
//!   deletions, removing `container.create` / `container.move` intents too.

use crate::ports::{SqlValue, StoragePort};
use tearleads_core::canonical::{StringMap, StringSet};

use super::container_access::{
    list_document_ids_linked_to_containers, recompute_documents_effective_access_for_server_ids,
};
use super::container_organization::remember_container_organizations;
use super::containers::{TombstoneReason, record_container_tombstone};
use super::intents::CANCELLED_HOLD_KIND;
use super::listed_places::list_listed_places;
use super::{RepoError, exec_sql, opt_text, req_text, run_in_savepoint};

/// Result of a discovery-quarantine savepoint (`quarantine_containers_discovery_preserving`).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct DiscoveryQuarantineOutcome {
    /// All quarantined container IDs (explicit removal roots + fenced descendants).
    pub quarantined_ids: Vec<String>,
    /// Number of ordinary linked `documents` rows whose `effective_access_level`
    /// was recomputed after unlinking the quarantined containers.
    pub updated_document_count: usize,
}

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

fn collect_quarantine_entries<'a, S: StoragePort + ?Sized>(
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
                   JOIN "container_hydration_tombstones" t ON t.container_id = c.parent_id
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
    // destination by an unsynced move whose origin parent survives outside the
    // quarantined set, and folders that a listing has shown outside that set
    // since. Iterates to a fixpoint so moves entirely inside the quarantined
    // subtree (origin also quarantined) still cascade cleanly.
    loop {
        let mut changed = false;
        for (parent, child, updated_at) in &edges {
            if !quarantined.contains(parent)
                || quarantined.contains(child)
                || preserved_ids.contains(child)
            {
                continue;
            }
            if move_origins
                .get(child)
                .is_some_and(|origin| !quarantined.contains(origin))
            {
                continue;
            }
            // It is still shown in its last signed place, and nothing lists it again.
            if listed_places.get(child).is_some_and(|listed| {
                listed
                    .as_ref()
                    .is_none_or(|parent| !quarantined.contains(parent))
            }) {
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

/// Quarantines containers named by an unsigned discovery hint (parent-lane
/// tombstone or unsigned `404 container_not_found`) alongside all cached
/// descendants inside one savepoint (`ContainerTombstoneRecovery.tla`).
///
/// Enforces:
/// - `LateProofNeverRestores`: every removed container AND every cached
///   descendant receives a [`TombstoneReason::AccessRevoked`] hydration fence
///   (preserving any pre-existing explicit [`TombstoneReason::Deleted`] fence).
/// - `LocalWorkSurvives`: `local_intents` and `documents` metadata rows are
///   strictly preserved.
///
/// Returns every quarantined container ID (roots + fenced descendants).
///
/// # Errors
/// Returns [`RepoError::Storage`], [`RepoError::Schema`], or [`RepoError::CorruptRow`].
pub fn quarantine_containers_discovery<S: StoragePort + ?Sized>(
    storage: &mut S,
    removals: &[(&str, &str)],
) -> Result<Vec<String>, RepoError> {
    quarantine_containers_discovery_preserving(storage, removals, &StringSet::new())
        .map(|out| out.quarantined_ids)
}

/// Variant of [`quarantine_containers_discovery`] that stops descendant
/// cascades at any container ID present in `preserved_ids` (such as live
/// containers returned alongside an ancestor's tombstone on the same discovery
/// page or paired sweep) unless that container is also explicitly named in
/// `removals`. Also stops cascading across optimistic local move edges whose
/// origin parent is not quarantined, and at folders that a listing has shown in
/// another one that is not.
///
/// # Errors
/// Returns [`RepoError::Storage`], [`RepoError::Schema`], or [`RepoError::CorruptRow`].
pub fn quarantine_containers_discovery_preserving<S: StoragePort + ?Sized>(
    storage: &mut S,
    removals: &[(&str, &str)],
    preserved_ids: &StringSet,
) -> Result<DiscoveryQuarantineOutcome, RepoError> {
    if removals.is_empty() {
        return Ok(DiscoveryQuarantineOutcome::default());
    }
    run_in_savepoint(storage, "quarantine_containers_discovery", |tx| {
        let mut quarantined: Vec<String> = Vec::new();
        for (cid, updated_at) in collect_quarantine_entries(tx, removals, preserved_ids)? {
            let _ =
                record_container_tombstone(tx, &cid, TombstoneReason::AccessRevoked, updated_at)?;
            quarantined.push(cid);
        }
        let quarantined_refs: Vec<&str> = quarantined.iter().map(String::as_str).collect();
        let affected_doc_ids = list_document_ids_linked_to_containers(tx, &quarantined_refs)?;
        let id_rows: Vec<Vec<SqlValue>> = quarantined
            .iter()
            .map(|id| vec![SqlValue::Text(id.clone())])
            .collect();
        let parent_rows: Vec<Vec<SqlValue>> = quarantined
            .iter()
            .map(|id| vec![SqlValue::Text(format!("parent:{id}"))])
            .collect();
        delete_container_rows_and_roles(tx, &id_rows, false)?;
        let _ = tx.exec_many(
            r#"DELETE FROM "container_sync_watermarks"
               WHERE lane_kind = 'container_parent' AND lane_id = ?1"#,
            &parent_rows,
        )?;
        let _ = tx.exec_many(
            r#"DELETE FROM "container_sync_watermarks"
               WHERE lane_kind = 'container_documents' AND lane_id = ?1"#,
            &id_rows,
        )?;
        let _ = tx.exec_many(
            r#"DELETE FROM "document_lane_revalidations" WHERE container_id = ?1"#,
            &id_rows,
        )?;
        let _ = tx.exec_many(
            r#"DELETE FROM "document_container_projection" WHERE container_id = ?1"#,
            &id_rows,
        )?;
        let affected_doc_refs: Vec<&str> = affected_doc_ids.iter().map(String::as_str).collect();
        let updated_document_count =
            recompute_documents_effective_access_for_server_ids(tx, &affected_doc_refs)?;
        Ok(DiscoveryQuarantineOutcome {
            quarantined_ids: quarantined,
            updated_document_count,
        })
    })
}

fn delete_container_rows_and_roles<S: StoragePort + ?Sized>(
    tx: &mut S,
    id_rows: &[Vec<SqlValue>],
    clear_refuted_roles: bool,
) -> Result<(), RepoError> {
    remember_container_organizations(tx, id_rows)?;
    let _ = tx.exec_many(r#"DELETE FROM "containers" WHERE id = ?1"#, id_rows)?;
    // What listings said of them. The next listing is compared with the signed place anew.
    for sql in [
        r#"DELETE FROM "container_role_claims" WHERE container_id = ?1"#,
        r#"DELETE FROM "container_listed_places" WHERE id = ?1"#,
    ] {
        let _ = tx.exec_many(sql, id_rows)?;
    }
    if clear_refuted_roles {
        for sql in [
            r#"DELETE FROM "container_signed_places" WHERE id = ?1"#,
            r#"DELETE FROM "refuted_container_roles" WHERE container_id = ?1"#,
        ] {
            let _ = tx.exec_many(sql, id_rows)?;
        }
    }
    Ok(())
}

/// Atomically deletes containers alongside their container-lane `local_intents`
/// (`container.create` and `container.move`), sync watermarks, owed lane
/// revalidations, and document-container projection links inside one savepoint.
///
/// Reserved for explicit user-authorized container deletions. Unsigned
/// discovery removals MUST call [`quarantine_containers_discovery`] instead.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::Schema`].
pub fn delete_containers_cascade<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_ids: &[&str],
) -> Result<(), RepoError> {
    if container_ids.is_empty() {
        return Ok(());
    }
    run_in_savepoint(storage, "delete_containers_cascade", |tx| {
        let affected_doc_ids = list_document_ids_linked_to_containers(tx, container_ids)?;
        let id_rows: Vec<Vec<SqlValue>> = container_ids
            .iter()
            .map(|id| vec![SqlValue::Text((*id).to_owned())])
            .collect();
        let parent_rows: Vec<Vec<SqlValue>> = container_ids
            .iter()
            .map(|id| vec![SqlValue::Text(format!("parent:{id}"))])
            .collect();
        let _ = tx.exec_many(
            r#"DELETE FROM "local_intents"
               WHERE lane IN ('container.create', 'container.move') AND subject_id = ?1"#,
            &id_rows,
        )?;
        delete_container_rows_and_roles(tx, &id_rows, true)?;
        let _ = tx.exec_many(
            r#"DELETE FROM "container_sync_watermarks"
               WHERE lane_kind = 'container_parent' AND lane_id = ?1"#,
            &parent_rows,
        )?;
        let _ = tx.exec_many(
            r#"DELETE FROM "container_sync_watermarks"
               WHERE lane_kind IN (
                 'container_documents', 'container_restoration', 'container_quarantine_parent'
               ) AND lane_id = ?1"#,
            &id_rows,
        )?;
        let _ = tx.exec_many(
            r#"DELETE FROM "container_restorations" WHERE container_id = ?1"#,
            &id_rows,
        )?;
        let _ = tx.exec_many(
            r#"DELETE FROM "document_lane_revalidations" WHERE container_id = ?1"#,
            &id_rows,
        )?;
        let _ = tx.exec_many(
            r#"DELETE FROM "document_container_projection" WHERE container_id = ?1"#,
            &id_rows,
        )?;
        let _ = tx.exec_many(
            r#"UPDATE "document_projection"
               SET container_id = (
                 SELECT container_id FROM "document_container_projection"
                 WHERE document_id = "document_projection".local_id
                 ORDER BY container_id ASC LIMIT 1
               )
               WHERE container_id = ?1"#,
            &id_rows,
        )?;
        let _ = tx.exec_many(
            r#"UPDATE "contact_projection"
               SET container_id = (
                 SELECT container_id FROM "document_container_projection"
                 WHERE document_id = "contact_projection".local_id
                 ORDER BY container_id ASC LIMIT 1
               )
               WHERE container_id = ?1"#,
            &id_rows,
        )?;
        let affected_doc_refs: Vec<&str> = affected_doc_ids.iter().map(String::as_str).collect();
        let _ = recompute_documents_effective_access_for_server_ids(tx, &affected_doc_refs)?;
        Ok(())
    })
}

/// Counts pending `local_intents` rows targeting or moving `container_id`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn count_pending_container_intents<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
) -> Result<u64, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT COUNT(*) AS cnt FROM "local_intents"
           WHERE sync_status = 'pending'
             AND (subject_id = ?1 OR target_container_id = ?1 OR (lane <> 'container.create' AND source_container_id = ?1))"#,
        vec![SqlValue::Text(container_id.to_owned())],
    )?;
    let count = res
        .rows
        .first()
        .map_or(Ok(0_i64), |row| super::req_i64(row, "local_intents", "cnt"))?;
    Ok(u64::try_from(count).unwrap_or(0))
}

/// Returns `true` when `container_id` owns an unsynced local `container.create`
/// or `container.move` intent (`sync_status <> 'synced'`, including `pending`,
/// `blocked`, `denied`, and `unavailable`) whose optimistic local `parent_id`
/// and `local_updated_at` must not be reverted by inbound remote discovery
/// hydration.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::Schema`].
pub fn has_unsynced_container_structural_intent<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
) -> Result<bool, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT 1 FROM "local_intents"
           WHERE subject_id = ?1
             AND lane IN ('container.create', 'container.move')
             AND sync_status <> 'synced'
           LIMIT 1"#,
        vec![SqlValue::Text(container_id.to_owned())],
    )?;
    Ok(!res.rows.is_empty())
}

/// Returns `Some(source_container_id)` when `container_id` owns an unsynced
/// `container.move` intent (`sync_status <> 'synced'`), or `None` otherwise.
///
/// # Errors
/// Returns [`RepoError::Storage`], [`RepoError::Schema`], or [`RepoError::CorruptRow`].
pub fn get_unsynced_container_move_source<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
) -> Result<Option<Option<String>>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT source_container_id FROM "local_intents"
           WHERE lane = 'container.move'
             AND subject_id = ?1
             AND sync_status <> 'synced'
           LIMIT 1"#,
        vec![SqlValue::Text(container_id.to_owned())],
    )?;
    let Some(row) = res.rows.first() else {
        return Ok(None);
    };
    Ok(Some(super::opt_text(
        row,
        "local_intents",
        "source_container_id",
    )?))
}

/// Updates `source_container_id` on an unsynced `container.move` intent for
/// `container_id` when remote discovery reports a newer server-accepted parent,
/// returning `true` when a row was modified.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::Schema`].
pub fn update_unsynced_container_move_source<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
    server_parent_id: Option<&str>,
) -> Result<bool, RepoError> {
    let res = exec_sql(
        storage,
        r#"UPDATE "local_intents"
           SET source_container_id = ?2
           WHERE lane = 'container.move'
             AND subject_id = ?1
             AND sync_status NOT IN ('synced', 'denied')
             AND NOT (sync_status = 'unavailable' AND COALESCE(failure_code, '') = 'missing_local_container')
             AND COALESCE(hold_kind, '') <> ?3
             AND source_container_id IS NOT ?2"#,
        vec![
            SqlValue::Text(container_id.to_owned()),
            super::opt_text_bind(server_parent_id),
            SqlValue::Text(super::intents::WOKEN_REFUSED_MOVE_HOLD_KIND.to_owned()),
        ],
    )?;
    Ok(res.rows_affected > 0)
}

/// Lists `(subject_id, source_container_id)` for every unsynced `container.move`
/// intent (`sync_status <> 'synced'`, including `pending`, `blocked`, `denied`,
/// and `unavailable`) in `local_intents`, taking the earliest move per subject
/// so local effective-access derivation uses the server-accepted parent instead
/// of an optimistic local move target.
///
/// # Errors
/// Returns [`RepoError::Storage`], [`RepoError::Schema`], or [`RepoError::CorruptRow`].
pub fn list_unsynced_container_move_sources<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<Vec<(String, Option<String>)>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT subject_id, source_container_id FROM "local_intents"
           WHERE lane = 'container.move' AND sync_status <> 'synced'
           ORDER BY created_at ASC, id ASC"#,
        Vec::new(),
    )?;
    let mut out: Vec<(String, Option<String>)> = Vec::new();
    for row in &res.rows {
        let Some(subject_id) = super::opt_text(row, "local_intents", "subject_id")? else {
            continue;
        };
        if out.iter().any(|(existing, _)| existing == &subject_id) {
            continue;
        }
        let source = super::opt_text(row, "local_intents", "source_container_id")?;
        out.push((subject_id, source));
    }
    Ok(out)
}
