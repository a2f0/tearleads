//! Document effective-access recomputation, container-metadata access sync,
//! and `Roster Profiles` admin-promotion helpers for [`super::container_access`].

use tearleads_core::canonical::{StringMap, StringSet};
use tearleads_core::keying::container::derive_organization_roster_profile_container_system_slot;

use crate::ports::{SqlValue, StoragePort};

use super::container_access::{RootAccessReconcileOutcome, propagate_access_change_in_tx};
use super::containers::{ContainerRecord, get_container};
use super::intents::PLACEMENT_RECONCILED_HOLD_KIND;
use super::listed_places::{
    SignedAccessInfo, SignedDirectAccess, find_signed_access, record_signed_access_level,
};
use super::watermarks::{
    ContainerSyncLane, DocumentLaneRevalidation, delete_container_sync_watermark,
    request_document_lane_revalidations,
};
use super::{
    RepoError, SQLITE_IN_BATCH_SIZE, exec_sql, in_placeholders, req_i64, req_text, run_in_savepoint,
};

/// Local `documents.app_kind` for per-container metadata CRDT documents.
///
/// Invariant across SQLite, `tearleads-engine`, and `tearleads-engine-wasm`:
/// every container's metadata row in `"documents"` is keyed by
/// `(app_kind = CONTAINER_METADATA_APP_KIND, local_id = container.id)`.
pub const CONTAINER_METADATA_APP_KIND: &str = "container-metadata";

/// Normalizes a wire or stored access level string into the closed canonical
/// set `{"read", "write", "admin"}` (fail-closed to `"read"` on unknown values).
#[must_use]
pub fn normalize_effective_access_level(raw: &str) -> &'static str {
    match raw {
        "admin" => "admin",
        "write" => "write",
        _ => "read",
    }
}

/// Numeric precedence rank for an access level (`admin = 3 > write = 2 > read = 1`).
#[must_use]
pub fn access_level_rank(raw: &str) -> u8 {
    match raw {
        "admin" => 3,
        "write" => 2,
        _ => 1,
    }
}

pub(super) const fn level_from_rank(rank: u8) -> &'static str {
    match rank {
        3 => "admin",
        2 => "write",
        _ => "read",
    }
}

pub(super) fn is_roster_profiles_container(
    organization_id: &str,
    system_slot: Option<&str>,
) -> bool {
    let Some(slot) = system_slot else {
        return false;
    };
    if organization_id.is_empty() {
        return false;
    }
    derive_organization_roster_profile_container_system_slot(organization_id)
        .ok()
        .as_deref()
        == Some(slot)
}

pub(super) fn record_roster_admin_promotion(
    ctr: &ContainerRecord,
    prev_level: &str,
    new_level: &str,
    promoted: &mut Vec<String>,
) {
    if normalize_effective_access_level(prev_level) != "admin"
        && new_level == "admin"
        && is_roster_profiles_container(&ctr.organization_id, ctr.system_slot.as_deref())
        && !promoted.contains(&ctr.id)
    {
        promoted.push(ctr.id.clone());
    }
}

pub(super) fn build_index(containers: &[ContainerRecord]) -> Vec<(&str, usize)> {
    let mut index: Vec<(&str, usize)> = containers
        .iter()
        .enumerate()
        .map(|(i, c)| (c.id.as_str(), i))
        .collect();
    tearleads_core::canonical::sort_stable_by(&mut index, |a, b| a.0.cmp(b.0));
    index
}

pub(super) fn find_index(index: &[(&str, usize)], id: &str) -> Option<usize> {
    index
        .binary_search_by(|(k, _)| (*k).cmp(id))
        .ok()
        .and_then(|pos| index.get(pos).map(|&(_, idx)| idx))
}

pub(super) fn child_propagated_level(
    child: &ContainerRecord,
    parent_id: &str,
    old_level: &'static str,
    parent_level: &'static str,
    signed_access: &StringMap<SignedAccessInfo>,
    listed_places: &StringMap<Option<String>>,
    verified_ancestors: bool,
) -> &'static str {
    if let Some(info) = signed_access.get(child.id.as_str()) {
        if verified_ancestors
            && !listed_places.contains_key(child.id.as_str())
            && info.parent_id.as_deref() == Some(parent_id)
        {
            return match info.direct {
                SignedDirectAccess::Inherited => parent_level,
                SignedDirectAccess::Direct(direct) => {
                    if access_level_rank(parent_level) >= access_level_rank(direct) {
                        parent_level
                    } else {
                        direct
                    }
                }
                SignedDirectAccess::Unknown => {
                    if access_level_rank(parent_level) > access_level_rank(info.effective) {
                        parent_level
                    } else {
                        info.effective
                    }
                }
            };
        }
        return info.effective;
    }
    if child.root_lane_member && access_level_rank(old_level) >= access_level_rank(parent_level) {
        old_level
    } else {
        parent_level
    }
}

pub(super) fn apply_propagated_access_updates<S: StoragePort + ?Sized>(
    tx: &mut S,
    descendant_updates: &[Vec<SqlValue>],
    signed_updates: &[Vec<SqlValue>],
) -> Result<(), RepoError> {
    if !descendant_updates.is_empty() {
        let _ = tx.exec_many(
            r#"UPDATE "containers"
               SET effective_access_level = ?1, local_updated_at = ?2
               WHERE id = ?3"#,
            descendant_updates,
        )?;
    }
    if !signed_updates.is_empty() {
        let _ = tx.exec_many(
            r#"UPDATE "container_signed_places"
               SET effective_access_level = ?2,
                   listed_access_level = CASE
                       WHEN listed_access_level = ?2 THEN NULL
                       ELSE listed_access_level
                   END
               WHERE id = ?1"#,
            signed_updates,
        )?;
    }
    Ok(())
}

fn server_placement_baseline_links_sql(
    target_filter_col: &str,
    legacy_filter_col: &str,
    placeholders: &str,
) -> String {
    format!(
        r#"SELECT li.subject_id AS document_id, t.container_id AS container_id
           FROM "local_intents" li
           JOIN "document_intent_link_targets" t ON t.intent_id = li.id
           WHERE li.lane = 'document.placement'
             AND li.sync_status <> 'synced'
             AND COALESCE(li.hold_kind, '') <> '{PLACEMENT_RECONCILED_HOLD_KIND}'
             AND t.operation IN ('unlink', 'keep')
             AND {target_filter_col} IN ({placeholders})
           UNION ALL
           SELECT li.subject_id AS document_id, li.source_container_id AS container_id
           FROM "local_intents" li
           WHERE li.lane = 'document.placement'
             AND li.sync_status <> 'synced'
             AND COALESCE(li.hold_kind, '') <> '{PLACEMENT_RECONCILED_HOLD_KIND}'
             AND li.source_container_id IS NOT NULL
             AND {legacy_filter_col} IN ({placeholders})
             AND NOT EXISTS (
                 SELECT 1 FROM "document_intent_link_targets" t2 WHERE t2.intent_id = li.id
             )"#
    )
}

/// Lists all distinct server `document_id`s linked to any container in
/// `container_ids` via `document_container_projection` or via an unsynced
/// `document.placement` intent (`operation IN ('unlink', 'keep')` or legacy
/// `local_intents.source_container_id`).
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub(crate) fn list_document_ids_linked_to_containers<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_ids: &[&str],
) -> Result<Vec<String>, RepoError> {
    if container_ids.is_empty() {
        return Ok(Vec::new());
    }
    let mut doc_ids = StringSet::new();
    for chunk in container_ids.chunks(SQLITE_IN_BATCH_SIZE) {
        let placeholders = in_placeholders(1, chunk.len());
        let bindings = chunk
            .iter()
            .map(|cid| SqlValue::Text((*cid).to_owned()))
            .collect();
        let baseline = server_placement_baseline_links_sql(
            "t.container_id",
            "li.source_container_id",
            &placeholders,
        );
        let res = exec_sql(
            storage,
            &format!(
                r#"SELECT DISTINCT document_id
                   FROM (
                       SELECT document_id, container_id
                       FROM "document_container_projection"
                       WHERE container_id IN ({placeholders})
                       UNION ALL
                       {baseline}
                   )"#
            ),
            bindings,
        )?;
        for row in &res.rows {
            let _ = doc_ids.insert(req_text(
                row,
                "document_container_projection",
                "document_id",
            )?);
        }
    }
    Ok(doc_ids.into_iter().collect())
}

fn build_server_doc_access_query(placeholders: &str) -> String {
    let baseline =
        server_placement_baseline_links_sql("li.subject_id", "li.subject_id", placeholders);
    format!(
        r#"SELECT links.document_id AS document_id,
                  MAX(CASE c.effective_access_level
                        WHEN 'admin' THEN 3
                        WHEN 'write' THEN 2
                        ELSE 1
                      END) AS max_rank
           FROM (
               SELECT dcp.document_id AS document_id, dcp.container_id AS container_id
               FROM "document_container_projection" dcp
               WHERE dcp.document_id IN ({placeholders})
                 AND NOT EXISTS (
                     SELECT 1
                     FROM "local_intents" li
                     WHERE li.lane = 'document.placement'
                       AND li.subject_id = dcp.document_id
                       AND li.sync_status <> 'synced'
                       AND COALESCE(li.hold_kind, '') <> '{PLACEMENT_RECONCILED_HOLD_KIND}'
                       AND (
                           EXISTS (
                               SELECT 1
                               FROM "document_intent_link_targets" t
                               WHERE t.intent_id = li.id
                                 AND t.operation IN ('link', 'undo')
                                 AND t.container_id = dcp.container_id
                           )
                           OR (
                               li.target_container_id = dcp.container_id
                               AND li.source_container_id IS NOT NULL
                               AND li.source_container_id <> li.target_container_id
                               AND NOT EXISTS (
                                   SELECT 1
                                   FROM "document_intent_link_targets" t2
                                   WHERE t2.intent_id = li.id
                               )
                           )
                       )
                 )
               UNION ALL
               {baseline}
           ) links
           JOIN "containers" c ON c.id = links.container_id
           GROUP BY links.document_id"#
    )
}

/// Recomputes `documents.effective_access_level` for ordinary synced documents
/// (`app_kind <> 'container-metadata' AND document_id IS NOT NULL`) whose server
/// ID is in `server_document_ids`, taking the maximum `effective_access_level`
/// across surviving readable server-accepted container links.
///
/// For any document with an unsynced `document.placement` intent, optimistic
/// or taken-back `document_intent_link_targets` (`operation IN ('link', 'undo')`)
/// are excluded and server-known containers (`operation IN ('unlink', 'keep')`, or
/// `source_container_id` for replace/legacy rows) are restored so pending
/// local moves neither lock out editing nor over-promote access.
///
/// Documents with no remaining readable container row are left unchanged.
/// Returns the number of modified `documents` rows.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn recompute_documents_effective_access_for_server_ids<S: StoragePort + ?Sized>(
    storage: &mut S,
    server_document_ids: &[&str],
) -> Result<usize, RepoError> {
    if server_document_ids.is_empty() {
        return Ok(0);
    }
    let unique: Vec<String> = server_document_ids
        .iter()
        .copied()
        .filter(|id| !id.is_empty())
        .collect::<tearleads_core::canonical::StringSet>()
        .into_vec();
    if unique.is_empty() {
        return Ok(0);
    }
    let mut total_updated = 0_usize;
    for chunk in unique.chunks(SQLITE_IN_BATCH_SIZE) {
        let placeholders = in_placeholders(1, chunk.len());
        let bindings = chunk.iter().cloned().map(SqlValue::Text).collect();
        let res = exec_sql(
            storage,
            &build_server_doc_access_query(&placeholders),
            bindings,
        )?;
        let mut updates: Vec<Vec<SqlValue>> = Vec::with_capacity(res.rows.len());
        for row in &res.rows {
            let doc_id = req_text(row, "document_container_projection", "document_id")?;
            let max_rank = req_i64(row, "containers", "max_rank")?;
            let level = level_from_rank(u8::try_from(max_rank).unwrap_or(1));
            updates.push(vec![
                SqlValue::Text(level.to_owned()),
                SqlValue::Text(doc_id),
            ]);
        }
        if !updates.is_empty() {
            let affected = storage.exec_many(
                r#"UPDATE "documents"
                   SET effective_access_level = ?1
                   WHERE app_kind <> 'container-metadata'
                     AND document_id = ?2
                     AND effective_access_level <> ?1"#,
                &updates,
            )?;
            total_updated =
                total_updated.saturating_add(usize::try_from(affected).unwrap_or(usize::MAX));
        }
    }
    Ok(total_updated)
}

pub(super) fn finalize_access_change_side_effects<S: StoragePort + ?Sized>(
    tx: &mut S,
    updated_levels: &[(&str, &'static str)],
    roster_profile_admin_promoted_ids: &[String],
    revalidation_revision: &str,
    now_iso: &str,
    updated_document_count: &mut usize,
) -> Result<(), RepoError> {
    if !updated_levels.is_empty() {
        let meta_updates: Vec<Vec<SqlValue>> = updated_levels
            .iter()
            .map(|&(cid, level)| {
                vec![
                    SqlValue::Text(level.to_owned()),
                    SqlValue::Text(CONTAINER_METADATA_APP_KIND.to_owned()),
                    SqlValue::Text(cid.to_owned()),
                ]
            })
            .collect();
        let meta_affected = tx.exec_many(
            r#"UPDATE "documents"
               SET effective_access_level = ?1
               WHERE app_kind = ?2
                 AND local_id = ?3
                 AND effective_access_level <> ?1"#,
            &meta_updates,
        )?;
        *updated_document_count = updated_document_count
            .saturating_add(usize::try_from(meta_affected).unwrap_or(usize::MAX));

        let container_ids: Vec<&str> = updated_levels.iter().map(|&(cid, _)| cid).collect();
        let linked_doc_ids = list_document_ids_linked_to_containers(tx, &container_ids)?;
        let doc_refs: Vec<&str> = linked_doc_ids.iter().map(String::as_str).collect();
        let docs_affected = recompute_documents_effective_access_for_server_ids(tx, &doc_refs)?;
        *updated_document_count = updated_document_count.saturating_add(docs_affected);
    }

    if !roster_profile_admin_promoted_ids.is_empty() {
        let mut owed = Vec::with_capacity(roster_profile_admin_promoted_ids.len());
        for cid in roster_profile_admin_promoted_ids {
            let _ =
                delete_container_sync_watermark(tx, &ContainerSyncLane::Documents(cid.clone()))?;
            owed.push(DocumentLaneRevalidation {
                container_id: cid.clone(),
                revision: revalidation_revision.to_owned(),
                requested_at: now_iso.to_owned(),
            });
        }
        request_document_lane_revalidations(tx, &owed)?;
    }
    Ok(())
}

/// Persists verified signed `effective_access_level` and direct-grant entries
/// from a signed container path, corrects any disagreeing synced `containers`
/// rows, and propagates verified access changes down unverified or eligible
/// signed descendants, linked documents, and `Roster Profiles` admin promotions.
///
/// # Errors
/// Returns [`RepoError`] on SQLite storage or row-decoding failure.
pub fn confirm_container_signed_access<S: StoragePort + ?Sized>(
    storage: &mut S,
    entries: &[(&str, &str, SignedDirectAccess)],
    paused_org_ids: &StringSet,
    revalidation_revision: &str,
    now_iso: &str,
) -> Result<RootAccessReconcileOutcome, RepoError> {
    if entries.is_empty() {
        return Ok(RootAccessReconcileOutcome::default());
    }
    run_in_savepoint(storage, "confirm_container_signed_access", |tx| {
        let mut seeds: Vec<(&str, &'static str)> = Vec::new();
        let mut updated_roots: Vec<String> = Vec::new();
        for &(container_id, raw_level, direct_access) in entries {
            let level = normalize_effective_access_level(raw_level);
            let prev_signed = find_signed_access(tx, container_id)?;
            record_signed_access_level(tx, container_id, level, direct_access)?;
            let Some(existing) = get_container(tx, container_id)? else {
                continue;
            };
            if existing.server_created_at.is_none()
                || paused_org_ids.contains(&existing.organization_id)
            {
                continue;
            }
            let prev = normalize_effective_access_level(&existing.effective_access_level);
            if prev != level {
                let _ = exec_sql(
                    tx,
                    r#"UPDATE "containers"
                       SET effective_access_level = ?1, local_updated_at = ?2
                       WHERE id = ?3"#,
                    vec![
                        SqlValue::Text(level.to_owned()),
                        SqlValue::Text(now_iso.to_owned()),
                        SqlValue::Text(container_id.to_owned()),
                    ],
                )?;
                updated_roots.push(container_id.to_owned());
                seeds.push((container_id, prev));
            } else if prev_signed != Some(level) {
                seeds.push((container_id, prev));
            }
        }
        if seeds.is_empty() {
            return Ok(RootAccessReconcileOutcome::default());
        }
        let mut outcome = propagate_access_change_in_tx(
            tx,
            &seeds,
            paused_org_ids,
            true,
            revalidation_revision,
            now_iso,
        )?;
        for cid in updated_roots {
            if !outcome.updated_container_ids.contains(&cid) {
                outcome.updated_container_ids.push(cid);
            }
        }
        Ok(outcome)
    })
}
