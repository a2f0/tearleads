//! Records of permanent deletions that contradict what this device verified.
//!
//! A document never changes its organization. If a deletion record names another
//! one than a head of the document that this device verified, one of the two is
//! false. The rows alone do not tell which, since a server can have planted either.

use super::watermarks::FULL_RESCAN_REVALIDATION_PREFIX;
use super::{RepoError, exec_sql, req_text};
use crate::ports::{SqlValue, StoragePort};

/// A document that was recorded as deleted in another organization than the one
/// this device knows it in.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContradictedDeletion {
    /// The document.
    pub document_id: String,
    /// Where this device verified a head of it.
    pub known_organization_id: String,
    /// Where the deletion was signed.
    pub named_organization_id: String,
    /// The hash of the signed deletion.
    pub purge_event_hash: String,
}

impl ContradictedDeletion {
    /// The row of `local_repairs` that says that this one was looked into.
    fn marker(&self) -> String {
        format!(
            "false-deletion:{}:{}",
            self.known_organization_id, self.purge_event_hash
        )
    }
}

/// Lists the contradictions that nobody has looked into yet, by organization.
///
/// # Errors
/// Returns [`RepoError`] if storage fails.
pub fn list_contradicted_deletions<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<Vec<ContradictedDeletion>, RepoError> {
    // One index lookup per record and organization, of which there are few.
    let found = exec_sql(
        storage,
        r#"WITH RECURSIVE orgs(id) AS (
             SELECT min(organization_id) FROM "access_manifest_checkpoints"
             WHERE object_kind = 'document'
               AND EXISTS (SELECT 1 FROM "document_purge_checkpoints")
             UNION ALL
             SELECT (SELECT min(next.organization_id) FROM "access_manifest_checkpoints" next
                     WHERE next.object_kind = 'document' AND next.organization_id > orgs.id)
             FROM orgs WHERE orgs.id IS NOT NULL
           )
           SELECT p.document_id, orgs.id AS known, p.organization_id AS named, p.purge_event_hash
           FROM orgs CROSS JOIN "document_purge_checkpoints" p
           CROSS JOIN "access_manifest_checkpoints" c
             ON c.object_kind = 'document' AND c.organization_id = orgs.id
            AND c.object_id = p.document_id
           WHERE p.organization_id <> orgs.id
             AND NOT EXISTS (SELECT 1 FROM "local_repairs" r
                   WHERE r.name = 'false-deletion:' || orgs.id || ':' || p.purge_event_hash)
           ORDER BY orgs.id, p.document_id"#,
        Vec::new(),
    )?;
    let table = "document_purge_checkpoints";
    let read = |row| {
        Ok(ContradictedDeletion {
            document_id: req_text(row, table, "document_id")?,
            known_organization_id: req_text(row, table, "known")?,
            named_organization_id: req_text(row, table, "named")?,
            purge_event_hash: req_text(row, table, "purge_event_hash")?,
        })
    };
    found.rows.iter().map(read).collect()
}

/// Notes that every contradiction in `known_organization_id` was looked into, and
/// returns them. If `is_false`, the records are taken back too, and each folder of
/// that organization is listed anew: a deletion leaves no trace of the folder that
/// held the document, and often no document either.
///
/// What this device verified in `known_organization_id` stays, so that nobody can
/// serve an older state of the document afterwards. The caller's savepoint makes
/// this one step.
///
/// # Errors
/// Returns [`RepoError`] if storage fails.
pub fn settle_contradicted_deletions<S: StoragePort + ?Sized>(
    storage: &mut S,
    known_organization_id: &str,
    is_false: bool,
    now_iso: &str,
) -> Result<Vec<ContradictedDeletion>, RepoError> {
    let mut found = list_contradicted_deletions(storage)?;
    found.retain(|it| it.known_organization_id == known_organization_id);
    let now = || SqlValue::Text(now_iso.to_owned());
    for it in &found {
        let document = || vec![SqlValue::Text(it.document_id.clone())];
        if is_false {
            for sql in [
                r#"DELETE FROM "document_purge_checkpoints" WHERE document_id = ?1"#,
                r#"UPDATE "documents" SET sync_failure_code = NULL,
                     sync_failure_message = NULL, sync_failure_attempted_at = NULL
                   WHERE document_id = ?1 AND sync_failure_code = 'remotely_purged'"#,
            ] {
                let _ = exec_sql(storage, sql, document())?;
            }
            // Drop every foreign document checkpoint (named or third-party planted)
            // while keeping the verified checkpoint in `known_organization_id`.
            let _ = exec_sql(
                storage,
                r#"DELETE FROM "access_manifest_checkpoints"
                   WHERE object_kind = 'document'
                     AND object_id = ?1
                     AND organization_id <> ?2"#,
                vec![
                    SqlValue::Text(it.document_id.clone()),
                    SqlValue::Text(known_organization_id.to_owned()),
                ],
            )?;
        }
        let _ = exec_sql(
            storage,
            r#"INSERT OR IGNORE INTO "local_repairs" (name, repaired_at)
               VALUES (?1, unixepoch(?2) * 1000)"#,
            vec![SqlValue::Text(it.marker()), now()],
        )?;
    }
    if let Some(last) = found.last().filter(|_| is_false) {
        let revision = format!("{FULL_RESCAN_REVALIDATION_PREFIX}{}", last.marker());
        let _ = exec_sql(
            storage,
            r#"INSERT INTO "document_lane_revalidations" (container_id, revision, requested_at)
               SELECT f.id, ?2, ?3 FROM "containers" f
               WHERE f.organization_id = ?1 AND f.server_created_at <> ''
                 AND NOT EXISTS (SELECT 1 FROM "container_hydration_tombstones" t
                                 WHERE t.container_id = f.id AND t.cleared = 0)
               ON CONFLICT (container_id) DO UPDATE SET
                 revision = excluded.revision, requested_at = excluded.requested_at"#,
            vec![
                SqlValue::Text(known_organization_id.to_owned()),
                SqlValue::Text(revision),
                now(),
            ],
        )?;
    }
    Ok(found)
}
