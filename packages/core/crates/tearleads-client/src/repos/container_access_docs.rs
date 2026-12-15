//! Document effective-access recomputation, container-metadata access sync,
//! and `Roster Profiles` admin-promotion helpers for [`super::container_access`].

use std::collections::BTreeSet;

use tearleads_core::keying::container::derive_organization_roster_profile_container_system_slot;

use crate::ports::{SqlValue, StoragePort};

use super::watermarks::{
    ContainerSyncLane, DocumentLaneRevalidation, delete_container_sync_watermark,
    request_document_lane_revalidations,
};
use super::{RepoError, SQLITE_IN_BATCH_SIZE, exec_sql, in_placeholders, req_i64, req_text};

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

/// Lists all distinct server `document_id`s currently linked in
/// `document_container_projection` to any container in `container_ids`.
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
    let mut doc_ids = BTreeSet::new();
    for chunk in container_ids.chunks(SQLITE_IN_BATCH_SIZE) {
        let placeholders = in_placeholders(1, chunk.len());
        let bindings = chunk
            .iter()
            .map(|cid| SqlValue::Text((*cid).to_owned()))
            .collect();
        let res = exec_sql(
            storage,
            &format!(
                r#"SELECT DISTINCT document_id
                   FROM "document_container_projection"
                   WHERE container_id IN ({placeholders})"#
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

/// Recomputes `documents.effective_access_level` for ordinary synced documents
/// (`app_kind <> 'container-metadata' AND document_id IS NOT NULL`) whose server
/// ID is in `server_document_ids`, taking the maximum `effective_access_level`
/// across surviving readable rows in `document_container_projection JOIN containers`.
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
    let unique: Vec<&str> = server_document_ids
        .iter()
        .copied()
        .filter(|id| !id.is_empty())
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();
    if unique.is_empty() {
        return Ok(0);
    }
    let mut total_updated = 0_usize;
    for chunk in unique.chunks(SQLITE_IN_BATCH_SIZE) {
        let placeholders = in_placeholders(1, chunk.len());
        let bindings = chunk
            .iter()
            .map(|id| SqlValue::Text((*id).to_owned()))
            .collect();
        let res = exec_sql(
            storage,
            &format!(
                r#"SELECT dcp.document_id,
                          MAX(CASE c.effective_access_level
                                WHEN 'admin' THEN 3
                                WHEN 'write' THEN 2
                                ELSE 1
                              END) AS max_rank
                   FROM "document_container_projection" dcp
                   JOIN "containers" c ON c.id = dcp.container_id
                   WHERE dcp.document_id IN ({placeholders})
                     AND NOT EXISTS (
                       SELECT 1 FROM "local_intents" li
                       WHERE li.lane = 'document.placement'
                         AND li.sync_status <> 'synced'
                         AND li.subject_id = dcp.document_id
                     )
                   GROUP BY dcp.document_id"#
            ),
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
