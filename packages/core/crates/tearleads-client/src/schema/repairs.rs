//! Corrections of rows that an earlier build stored wrongly, each made once.
//!
//! A correction is not a numbered migration: a build refuses a database with a
//! higher schema number than its own, so a number would lock every device out
//! as soon as an earlier build is served again.

use crate::ports::{SqlQuery, SqlValue, StoragePort};
use crate::repos::typed_places::keep_places_of_all_unsent_work;
use crate::repos::watermarks::FULL_RESCAN_REVALIDATION_PREFIX;

use super::ensure_all_client_tables;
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

/// The repair that has the listings read again whose position moved past a folder
/// that is still hidden although its user can reach it.
///
/// Earlier builds showed a removed folder again only for a mark that the server
/// leaves out when access comes back. The listing that named the folder moved its
/// position on all the same, so no later one names it. If such a build is served
/// again, it passes over folders again, and the build after it has to repeat this
/// repair under a new name.
const HIDDEN_FOLDERS: &str = "hidden_folders_1";

/// The repair that gives the unsent work of earlier builds a place. They kept none, and work
/// without one would wait wherever somebody else reads. The first start of this build is the
/// earliest time to note where the device shows it.
const TYPED_PLACES: &str = "typed_places_1";

/// Records above the manifest epoch that this device verified last, which are the
/// only ones that can have had a listing passed over. No listing looks older than
/// a record below it, such as one from an older backup. A record out of a file can be
/// as new as the file says, so the higher of the two epochs counts.
///
/// A record is in the organization of the folders that hold it, or else in the
/// one its projection names. Only a pin of that organization is its `own`: a
/// server can have made the device pin a head of another one. `unplaced` is a
/// record whose organization is unknown. `CROSS JOIN` and `MATERIALIZED` keep the
/// work at one index lookup per pin: without them the update below walks every
/// record per pin.
const WRONG: &str = r#"WITH placed AS MATERIALIZED (
  SELECT d.app_kind, d.local_id, c.epoch, c.organization_id AS pinned,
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
    FROM (SELECT object_kind, organization_id, object_id, max(epoch) AS epoch
            FROM (SELECT object_kind, organization_id, object_id, epoch
                    FROM "access_manifest_checkpoints"
                  UNION ALL
                  SELECT object_kind, organization_id, object_id, position
                    FROM "restored_checkpoints")
           GROUP BY object_kind, organization_id, object_id) AS c
    CROSS JOIN "documents" AS d
      ON d.document_id = c.object_id
     AND d.app_kind IN ('documents', 'container-metadata')
   WHERE c.object_kind = 'document'
     AND d.sync_failure_code IS NOT 'remotely_purged'
     AND d.access_epoch > c.epoch
), wrong AS MATERIALIZED (
  SELECT app_kind, local_id, epoch,
         placed_in IS pinned AS own,
         placed_in IS NULL AS unplaced
    FROM placed
)"#;

type Repair<S> = fn(&mut S) -> Result<(), SchemaError>;

/// Makes the corrections that this database has not had yet: after opening it,
/// and after a backup has replaced its rows.
///
/// The app must open without them, so a failure is undone, noted in
/// `local_repairs`, and tried again the next time.
pub fn run_local_repairs<S: StoragePort + ?Sized>(storage: &mut S, now_ms: i64) {
    let repairs: [(&str, Repair<S>); 3] = [
        (MANIFEST_EPOCHS, correct_manifest_epochs),
        (HIDDEN_FOLDERS, list_hidden_folders_again),
        (TYPED_PLACES, |tx| {
            keep_places_of_all_unsent_work(tx).map_err(|err| SchemaError::Refused(err.to_string()))
        }),
    ];
    for (name, correct) in repairs {
        if let Err(err) = repair_once(storage, name, now_ms, correct) {
            let _ = note_outcome(storage, name, None, Some(&err.to_string()));
        }
    }
}

fn repair_once<S: StoragePort + ?Sized>(
    storage: &mut S,
    name: &str,
    now_ms: i64,
    correct: Repair<S>,
) -> Result<(), SchemaError> {
    // A restored backup has just dropped the table.
    exec_plain(storage, LOCAL_REPAIRS.create_sql)?;
    let done = storage.exec(&SqlQuery {
        sql: r#"SELECT 1 FROM "local_repairs" WHERE name = ?1 AND repaired_at IS NOT NULL"#
            .to_owned(),
        bindings: vec![SqlValue::Text(name.to_owned())],
    })?;
    if !done.rows.is_empty() {
        return Ok(());
    }
    // A backup from an older build brings only the tables that build knew.
    ensure_all_client_tables(storage, now_ms)?;
    with_savepoint(storage, name, |tx| {
        correct(tx)?;
        note_outcome(tx, name, Some(now_ms), None)
    })
}

fn note_outcome<S: StoragePort + ?Sized>(
    storage: &mut S,
    name: &str,
    repaired_at: Option<i64>,
    last_error: Option<&str>,
) -> Result<(), SchemaError> {
    let _ = storage.exec(&SqlQuery {
        sql: r#"INSERT INTO "local_repairs" (name, repaired_at, last_error) VALUES (?1, ?2, ?3)
                ON CONFLICT (name) DO UPDATE SET
                  repaired_at = excluded.repaired_at, last_error = excluded.last_error
                WHERE "local_repairs".repaired_at IS NULL"#
            .to_owned(),
        bindings: vec![
            SqlValue::Text(name.to_owned()),
            repaired_at.map_or(SqlValue::Null, SqlValue::Integer),
            last_error.map_or(SqlValue::Null, |text| SqlValue::Text(text.to_owned())),
        ],
    })?;
    Ok(())
}

/// Corrects the records from the verified pins on this device, and asks once
/// for new listings of every folder, from the beginning.
///
/// The record cannot tell which listing was passed over. A note may have been
/// moved to a folder whose listing is past, while the folder it left still has
/// to say so: listing only the folders that hold it would then leave it in none.
///
/// Only the number is corrected. The hash still names the state that the record
/// holds: taking the verified one, or none, would hide from the next listing that
/// a read is due.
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
   AND EXISTS (SELECT 1 FROM wrong
                WHERE wrong.app_kind = 'documents' AND (wrong.own OR wrong.unplaced))
    ON CONFLICT (container_id) DO UPDATE SET
       revision = excluded.revision, requested_at = excluded.requested_at"#
        ),
    )?;
    exec_plain(
        storage,
        &format!(
            r#"{WRONG}
UPDATE "documents"
   SET access_epoch = wrong.epoch
  FROM wrong
 WHERE wrong.own AND "documents".app_kind = wrong.app_kind AND "documents".local_id = wrong.local_id"#
        ),
    )
}

/// Forgets the positions of all folder listings if a folder is hidden. Nothing on
/// this device says for sure where it lies, as it may have been moved since.
fn list_hidden_folders_again<S: StoragePort + ?Sized>(storage: &mut S) -> Result<(), SchemaError> {
    exec_plain(
        storage,
        r#"DELETE FROM "container_sync_watermarks"
 WHERE lane_kind = 'container_parent'
   AND EXISTS (SELECT 1 FROM "container_hydration_tombstones"
                WHERE reason = 'access_revoked' AND cleared = 0)"#,
    )
}
