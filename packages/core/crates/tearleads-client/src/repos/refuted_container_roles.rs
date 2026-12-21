//! Repository for `refuted_container_roles`: folders that this device took for
//! a system folder until their signed head said otherwise, and the unsent
//! documents that were put there because of it.

use super::container_access::CONTAINER_METADATA_APP_KIND;
use super::documents::{
    DocumentSyncFailure, FOREIGN_DOCUMENT_CREATE_REFUSAL_CODE, REFUTED_FOLDER_ROLE_REFUSAL_CODE,
    REMOTELY_PURGED_REFUSAL_CODE, set_document_sync_failure,
};
use super::intents::{CANCELLED_HOLD_KIND, LocalIntentLane, PLACEMENT_RECONCILED_HOLD_KIND};
use super::{RepoError, exec_sql, req_text};
use crate::ports::{SqlValue, StoragePort};

/// Why a document or move that was aimed at the folder does not go out.
pub const REFUTED_FOLDER_ROLE_MESSAGE: &str =
    "The folder turned out not to be the system folder it was listed as";

fn text_binds(vals: &[&str]) -> Vec<SqlValue> {
    vals.iter()
        .map(|s| SqlValue::Text((*s).to_owned()))
        .collect()
}

fn query_ids<S: StoragePort + ?Sized>(
    storage: &mut S,
    sql: &str,
    binds: &[&str],
    table: &'static str,
    column: &'static str,
) -> Result<Vec<String>, RepoError> {
    let res = exec_sql(storage, sql, text_binds(binds))?;
    res.rows
        .iter()
        .map(|row| req_text(row, table, column))
        .collect()
}

fn write_refuted_role<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
    system_slot: &str,
    sql: &str,
) -> Result<(), RepoError> {
    let _ = exec_sql(storage, sql, text_binds(&[container_id, system_slot]))?;
    Ok(())
}

/// Remembers the role that a folder lost, for the documents held because of it.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn save_refuted_container_role<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
    system_slot: &str,
) -> Result<(), RepoError> {
    write_refuted_role(
        storage,
        container_id,
        system_slot,
        r#"INSERT INTO "refuted_container_roles" (container_id, system_slot, is_believed)
           VALUES (?1, ?2, 1)
           ON CONFLICT (container_id, system_slot) DO UPDATE SET is_believed = 1"#,
    )
}

/// Remembers that `container_id` was listed as `system_slot` and refuted by its
/// signed head without overwriting any believed role held on `container_id`.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn record_refuted_listed_role<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
    system_slot: &str,
) -> Result<(), RepoError> {
    write_refuted_role(
        storage,
        container_id,
        system_slot,
        r#"INSERT INTO "refuted_container_roles" (container_id, system_slot, is_believed)
           VALUES (?1, ?2, 0)
           ON CONFLICT (container_id, system_slot) DO NOTHING"#,
    )
}

/// Lists the documents of the moves into `container_id` that were not sent yet.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_unsent_moves_into_container<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
) -> Result<Vec<String>, RepoError> {
    query_ids(
        storage,
        r#"SELECT li.subject_id FROM "local_intents" li
           WHERE li.lane = 'document.placement' AND li.sync_status <> 'synced'
             AND COALESCE(li.hold_kind, '') NOT IN (?2, ?3)
             AND (EXISTS (SELECT 1 FROM "document_intent_link_targets" t
                          WHERE t.intent_id = li.id AND t.container_id = ?1
                            AND t.operation IN ('link', 'keep'))
               OR (li.target_container_id = ?1
                   AND NOT EXISTS (SELECT 1 FROM "document_intent_link_targets" t
                                   WHERE t.intent_id = li.id)))
           ORDER BY li.subject_id ASC"#,
        &[
            container_id,
            PLACEMENT_RECONCILED_HOLD_KIND,
            CANCELLED_HOLD_KIND,
        ],
        "local_intents",
        "subject_id",
    )
}

/// Lists subjects of unsent container intents (`container.move` or
/// `container.create`) aimed at `container_id`, skipping already-cancelled moves.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_unsent_container_intents_into_container<S: StoragePort + ?Sized>(
    storage: &mut S,
    lane: LocalIntentLane,
    container_id: &str,
) -> Result<Vec<String>, RepoError> {
    query_ids(
        storage,
        r#"SELECT subject_id FROM "local_intents"
           WHERE lane = ?1 AND sync_status <> 'synced'
             AND target_container_id = ?2
             AND COALESCE(hold_kind, '') <> ?3
           ORDER BY subject_id ASC"#,
        &[lane.as_str(), container_id, CANCELLED_HOLD_KIND],
        "local_intents",
        "subject_id",
    )
}

/// Holds every document in `container_id` that the server has not seen yet. It
/// stays visible where it is, and is not sent until it is in another folder.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn hold_unsent_documents_in_container<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    container_id: &str,
    now_iso: &str,
) -> Result<(), RepoError> {
    let local_ids = query_ids(
        storage,
        r#"SELECT d.local_id FROM "documents" d
           LEFT JOIN "document_projection" p ON p.local_id = d.local_id
           WHERE d.app_kind = ?1 AND d.document_id IS NULL
             AND COALESCE(d.sync_failure_code, '') NOT IN (?3, ?4)
             AND COALESCE(NULLIF(p.container_id, ''), (
               SELECT l.container_id FROM "document_container_projection" l
               WHERE l.document_id = d.local_id
               ORDER BY l.updated_at ASC, l.container_id ASC LIMIT 1)) = ?2
           ORDER BY d.local_id ASC"#,
        &[
            app_kind,
            container_id,
            FOREIGN_DOCUMENT_CREATE_REFUSAL_CODE,
            REMOTELY_PURGED_REFUSAL_CODE,
        ],
        "documents",
        "local_id",
    )?;
    let held = DocumentSyncFailure::Failed {
        code: Some(REFUTED_FOLDER_ROLE_REFUSAL_CODE.to_owned()),
        message: REFUTED_FOLDER_ROLE_MESSAGE.to_owned(),
        attempted_at: now_iso.to_owned(),
    };
    for local_id in local_ids {
        let _ = set_document_sync_failure(storage, app_kind, &local_id, &held, now_iso)?;
    }
    Ok(())
}

/// Lists the held documents that were made for the role `system_slot` in
/// `organization_id`, each with the folder it waits in.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_documents_held_for_role<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    organization_id: &str,
    system_slot: &str,
) -> Result<Vec<(String, String)>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT d.local_id, r.container_id FROM "refuted_container_roles" r
           LEFT JOIN "containers" c ON c.id = r.container_id
           LEFT JOIN "container_sync_watermarks" co
             ON co.lane_kind = 'container_organization' AND co.lane_id = r.container_id
           INNER JOIN "documents" d ON d.app_kind = ?1
           LEFT JOIN "document_projection" p ON p.local_id = d.local_id
           WHERE r.is_believed = 1 AND r.system_slot = ?3
             AND COALESCE(NULLIF(c.organization_id, ''), co.watermark_id) = ?2
             AND d.document_id IS NULL AND d.sync_failure_code = ?4
             AND COALESCE(NULLIF(p.container_id, ''), (
               SELECT l.container_id FROM "document_container_projection" l
               WHERE l.document_id = d.local_id
               ORDER BY l.updated_at ASC, l.container_id ASC LIMIT 1)) = r.container_id
           ORDER BY d.local_id ASC"#,
        text_binds(&[
            app_kind,
            organization_id,
            system_slot,
            REFUTED_FOLDER_ROLE_REFUSAL_CODE,
        ]),
    )?;
    res.rows
        .iter()
        .map(|row| {
            Ok((
                req_text(row, "documents", "local_id")?,
                req_text(row, "refuted_container_roles", "container_id")?,
            ))
        })
        .collect()
}

/// Whether some folder in `organization_id` lost `system_slot`, no folder in
/// that organization currently holds `system_slot`, and `candidate_id` has not
/// already been refuted for `system_slot`.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn is_slot_seeking_signed_owner<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    candidate_id: &str,
    system_slot: &str,
) -> Result<bool, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT 1 FROM "refuted_container_roles" r
           LEFT JOIN "containers" c ON c.id = r.container_id
           LEFT JOIN "container_sync_watermarks" co
             ON co.lane_kind = 'container_organization' AND co.lane_id = r.container_id
           WHERE r.is_believed = 1
             AND COALESCE(NULLIF(c.organization_id, ''), co.watermark_id) = ?1
             AND r.system_slot = ?3
             AND NOT EXISTS (
               SELECT 1 FROM "refuted_container_roles" self_ref
               WHERE self_ref.container_id = ?2 AND self_ref.system_slot = ?3
             )
             AND NOT EXISTS (
               SELECT 1 FROM "containers" owner
               WHERE owner.organization_id = ?1 AND owner.system_slot = ?3
                 AND owner.server_created_at IS NOT NULL
             )
           LIMIT 1"#,
        text_binds(&[organization_id, candidate_id, system_slot]),
    )?;
    Ok(!res.rows.is_empty())
}

/// Lists confirmed system folders (`container_id`, `organization_id`, `system_slot`)
/// that currently have held unsent documents waiting in a refuted folder of the
/// same organization and role. Remote folders must have a proven signed identity.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_confirmed_system_folders_with_held_documents<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
) -> Result<Vec<(String, String, String)>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT DISTINCT owner.id, owner.organization_id, owner.system_slot
           FROM "refuted_container_roles" r
           LEFT JOIN "containers" c ON c.id = r.container_id
           LEFT JOIN "container_sync_watermarks" co
             ON co.lane_kind = 'container_organization' AND co.lane_id = r.container_id
           INNER JOIN "containers" owner
             ON owner.organization_id = COALESCE(NULLIF(c.organization_id, ''), co.watermark_id)
            AND owner.system_slot = r.system_slot
            AND owner.id <> r.container_id
           WHERE r.is_believed = 1
             AND (
               owner.server_created_at IS NULL
               OR (
                 owner.metadata_document_id IS NOT NULL
                 AND NOT EXISTS (
                   SELECT 1 FROM "container_role_claims" rc
                   WHERE rc.container_id = owner.id
                 )
                 AND EXISTS (
                   SELECT 1 FROM "documents" md
                   WHERE md.app_kind = ?3
                     AND md.local_id = owner.id
                     AND md.document_id = owner.metadata_document_id
                     AND md.access_state_hash IS NOT NULL
                     AND md.snapshot_end_version <> ''
                 )
               )
             )
             AND EXISTS (
               SELECT 1 FROM "documents" d
               LEFT JOIN "document_projection" p ON p.local_id = d.local_id
               WHERE d.app_kind = ?1
                 AND d.document_id IS NULL
                 AND d.sync_failure_code = ?2
                 AND COALESCE(NULLIF(p.container_id, ''), (
                   SELECT l.container_id FROM "document_container_projection" l
                   WHERE l.document_id = d.local_id
                   ORDER BY l.updated_at ASC, l.container_id ASC LIMIT 1)) = r.container_id
             )
           ORDER BY (owner.server_created_at IS NULL) ASC, owner.id ASC"#,
        text_binds(&[
            app_kind,
            REFUTED_FOLDER_ROLE_REFUSAL_CODE,
            CONTAINER_METADATA_APP_KIND,
        ]),
    )?;
    res.rows
        .iter()
        .map(|row| {
            Ok((
                req_text(row, "containers", "id")?,
                req_text(row, "containers", "organization_id")?,
                req_text(row, "containers", "system_slot")?,
            ))
        })
        .collect()
}

/// Whether any folder has a lost believed role recorded in `refuted_container_roles`.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn has_believed_refuted_roles<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<bool, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT 1 FROM "refuted_container_roles" WHERE is_believed = 1 LIMIT 1"#,
        Vec::new(),
    )?;
    Ok(!res.rows.is_empty())
}

/// Lists parent folders (and organization roots) of refuted folders whose lost
/// role still has no signed owner in the same organization and whose
/// parent-lane watermark was cleared for a full re-listing.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_parents_seeking_refuted_roles<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<Vec<String>, RepoError> {
    query_ids(
        storage,
        r#"SELECT DISTINCT p.id FROM "refuted_container_roles" r
           LEFT JOIN "containers" c ON c.id = r.container_id
           LEFT JOIN "container_sync_watermarks" co
             ON co.lane_kind = 'container_organization' AND co.lane_id = r.container_id
           INNER JOIN "containers" p
             ON p.id = c.parent_id
             OR (p.parent_id IS NULL
                 AND p.organization_id = COALESCE(NULLIF(c.organization_id, ''), co.watermark_id))
           WHERE r.is_believed = 1
             AND p.server_created_at IS NOT NULL
             AND NOT EXISTS (
               SELECT 1 FROM "containers" owner
               WHERE owner.organization_id = p.organization_id
                 AND owner.system_slot = r.system_slot
                 AND owner.server_created_at IS NOT NULL
             )
             AND NOT EXISTS (
               SELECT 1 FROM "container_sync_watermarks" w
               WHERE w.lane_kind = 'container_parent'
                 AND w.lane_id = ('parent:' || p.id)
             )
           ORDER BY p.id ASC"#,
        &[],
        "containers",
        "id",
    )
}
