//! Corrections of rows that an earlier build stored wrongly, each made once.
//!
//! A correction is not a numbered migration: a build refuses a database with a
//! higher schema number than its own, so a number would lock every device out
//! as soon as an earlier build is served again.

use crate::ports::{SqlQuery, SqlValue, StoragePort};
use crate::repos::watermarks::FULL_RESCAN_REVALIDATION_PREFIX;

use super::migrations::{SchemaError, with_savepoint};
use super::migrations_registry::exec_plain;
use super::tables::LOCAL_REPAIRS;

/// The repair that puts the epoch of the access manifest back into
/// `documents.access_epoch`.
///
/// Earlier builds stored the epoch of the content key there after every sync.
/// A key renewal raises only that one, so each later listing of the note looked
/// old: its edits and moves were passed over while the listing's position
/// moved on. If such a build is served again, it writes wrong numbers again, and
/// the build after it has to repeat this repair under a new name.
const MANIFEST_EPOCHS: &str = "manifest_epochs_1";

/// Records that disagree with the manifest this device verified last, which are
/// the only ones that can have had a listing passed over.
///
/// A record is in the organization of the folders that hold it, or else in the
/// one its projection names. Only a pin of that organization is its `own`: a
/// server can have made the device pin a head of another one. `unplaced` is a
/// record whose organization is unknown, and `moving` one whose own move is
/// still to be sent. `CROSS JOIN` and `MATERIALIZED` keep the work at one index
/// lookup per pin: without them the update below walks every record per pin.
const WRONG: &str = r#"WITH placed AS MATERIALIZED (
  SELECT d.app_kind, d.local_id, d.document_id, c.epoch, c.manifest_hash, c.organization_id AS pinned,
         coalesce(
           (SELECT min(f.organization_id) FROM "document_container_projection" AS l
              JOIN "containers" AS f ON f.id = l.container_id
             WHERE l.document_id = d.document_id AND f.organization_id <> ''),
           (SELECT f.organization_id FROM "containers" AS f
             WHERE d.app_kind = 'container-metadata' AND f.id = d.local_id
               AND f.organization_id <> ''),
           (SELECT p.organization_id FROM "document_projection" AS p
             WHERE d.app_kind = 'documents' AND p.local_id = d.local_id
               AND p.organization_id <> '')
         ) AS placed_in
    FROM "access_manifest_checkpoints" AS c
    CROSS JOIN "documents" AS d
      ON d.document_id = c.object_id
     AND d.app_kind IN ('documents', 'container-metadata')
   WHERE c.object_kind = 'document'
     AND d.access_state_hash IS NOT NULL
     AND (d.access_epoch <> c.epoch OR d.access_state_hash <> c.manifest_hash)
), wrong AS MATERIALIZED (
  SELECT app_kind, local_id, document_id, epoch, manifest_hash,
         placed_in IS pinned AS own,
         placed_in IS NULL AS unplaced,
         EXISTS (
           SELECT 1 FROM "local_intents" AS i
            WHERE i.lane = 'document.placement' AND i.subject_id = placed.document_id
              AND (i.sync_status = 'pending' OR (i.sync_status = 'blocked'
                   AND i.failure_code IS NULL AND i.last_error IS NULL))
         ) AS moving
    FROM placed
)"#;

/// Makes the corrections that this database has not had yet: after opening it,
/// and after a backup has replaced its rows.
///
/// The app must open without them, so a failure is undone, noted in
/// `local_repairs`, and tried again the next time.
pub fn run_local_repairs<S: StoragePort + ?Sized>(storage: &mut S, now_ms: i64) {
    if let Err(err) = repair_manifest_epochs(storage, now_ms) {
        let _ = note_outcome(storage, None, Some(&err.to_string()));
    }
}

fn repair_manifest_epochs<S: StoragePort + ?Sized>(
    storage: &mut S,
    now_ms: i64,
) -> Result<(), SchemaError> {
    // A restored backup has just dropped the table.
    exec_plain(storage, LOCAL_REPAIRS.create_sql)?;
    let done = storage.exec(&SqlQuery {
        sql: r#"SELECT 1 FROM "local_repairs" WHERE name = ?1 AND repaired_at IS NOT NULL"#
            .to_owned(),
        bindings: vec![SqlValue::Text(MANIFEST_EPOCHS.to_owned())],
    })?;
    if !done.rows.is_empty() {
        return Ok(());
    }
    with_savepoint(storage, MANIFEST_EPOCHS, |tx| {
        correct_manifest_epochs(tx)?;
        note_outcome(tx, Some(now_ms), None)
    })
}

fn note_outcome<S: StoragePort + ?Sized>(
    storage: &mut S,
    repaired_at: Option<i64>,
    last_error: Option<&str>,
) -> Result<(), SchemaError> {
    let _ = storage.exec(&SqlQuery {
        sql: r#"INSERT INTO "local_repairs" (name, repaired_at, last_error) VALUES (?1, ?2, ?3)
                ON CONFLICT (name) DO UPDATE SET
                  repaired_at = excluded.repaired_at, last_error = excluded.last_error"#
            .to_owned(),
        bindings: vec![
            SqlValue::Text(MANIFEST_EPOCHS.to_owned()),
            repaired_at.map_or(SqlValue::Null, SqlValue::Integer),
            last_error.map_or(SqlValue::Null, |text| SqlValue::Text(text.to_owned())),
        ],
    })?;
    Ok(())
}

/// Corrects the records from the verified pins on this device, and asks once
/// for new listings, from the beginning, of the folders that hold such a note.
///
/// A note in no folder may have been moved to one whose listing was passed
/// over, or its reader may have lost access. Only a listing can tell, so one
/// such note asks for every folder. Nothing is read that no folder lists.
fn correct_manifest_epochs<S: StoragePort + ?Sized>(storage: &mut S) -> Result<(), SchemaError> {
    exec_plain(
        storage,
        &format!(
            r#"{WRONG}
INSERT INTO "document_lane_revalidations" (container_id, revision, requested_at)
SELECT f.id, '{FULL_RESCAN_REVALIDATION_PREFIX}manifest-epochs', f.local_updated_at
  FROM "containers" AS f
 WHERE f.id IS NOT NULL AND f.server_created_at <> ''
   AND NOT EXISTS (SELECT 1 FROM "container_hydration_tombstones" AS t
                    WHERE t.container_id = f.id AND t.cleared = 0)
   AND (f.id IN (SELECT l.container_id FROM wrong
                   JOIN "document_container_projection" AS l ON l.document_id = wrong.document_id
                  WHERE wrong.app_kind = 'documents' AND wrong.own AND NOT wrong.moving)
        OR EXISTS (SELECT 1 FROM wrong
                    WHERE wrong.app_kind = 'documents' AND (wrong.own OR wrong.unplaced)
                      AND NOT wrong.moving
                      AND NOT EXISTS (SELECT 1 FROM "document_container_projection" AS l
                                        JOIN "containers" AS held ON held.id = l.container_id
                                       WHERE l.document_id = wrong.document_id)))
    ON CONFLICT (container_id) DO UPDATE SET
       revision = excluded.revision, requested_at = excluded.requested_at"#
        ),
    )?;
    exec_plain(
        storage,
        &format!(
            r#"{WRONG}
UPDATE "documents"
   SET access_epoch = wrong.epoch, access_state_hash = wrong.manifest_hash
  FROM wrong
 WHERE wrong.own AND "documents".app_kind = wrong.app_kind AND "documents".local_id = wrong.local_id"#
        ),
    )
}
