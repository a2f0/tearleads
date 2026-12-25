//! The repair that gives a device with key epochs its manifest epochs back.

#![allow(clippy::unwrap_used, clippy::indexing_slicing)]

use tearleads_client::persistence::migrations::LocalSchemaState;
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::document_discovery::list_owed_document_listing_revalidations;
use tearleads_client::repos::documents::get_document;
use tearleads_client::repos::watermarks::{
    get_document_lane_revalidation, is_full_rescan_revalidation, list_owed_document_lane_containers,
};
use tearleads_client::schema::{
    ensure_full_database_schema, migrate_local_schema, run_local_repairs,
};

use crate::NativeSqliteConnection;

fn exec(conn: &mut NativeSqliteConnection, sql: &str) {
    let query = SqlQuery {
        sql: sql.to_owned(),
        bindings: Vec::new(),
    };
    let _ = conn.exec(&query).unwrap();
}

/// A database with three folders of `org` and no note, which has had no repair.
fn unrepaired() -> NativeSqliteConnection {
    let mut conn = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut conn, 1_000).unwrap();
    for folder in ["folder-a", "folder-b", "folder-c"] {
        exec(
            &mut conn,
            &format!(
                r#"INSERT INTO "containers" (id, organization_id, metadata_document_id,
                     local_created_at, local_updated_at, server_created_at)
                   VALUES ('{folder}', 'org', 'm-{folder}', 'then', 'then', 'then')"#
            ),
        );
    }
    conn
}

/// Stores a synced record `id` at `epoch` and `hash`, and the pin of its head.
fn store(
    conn: &mut NativeSqliteConnection,
    (kind, id): (&str, &str),
    (epoch, hash): (i64, &str),
    folder: Option<&str>,
    (pin_org, pin_epoch, pin_hash): (&str, i64, &str),
) {
    exec(
        conn,
        &format!(
            r#"INSERT INTO "documents"
                 (app_kind, local_id, document_id, access_epoch, access_state_hash, updated_at)
               VALUES ('{kind}', '{id}', 'd-{id}', {epoch}, '{hash}', 'then')"#
        ),
    );
    exec(
        conn,
        &format!(
            r#"INSERT INTO "access_manifest_checkpoints"
                 (object_kind, organization_id, object_id, epoch, manifest_hash, updated_at)
               VALUES ('document', '{pin_org}', 'd-{id}', {pin_epoch}, '{pin_hash}', 'then')"#
        ),
    );
    if let Some(folder) = folder {
        exec(
            conn,
            &format!(
                r#"INSERT INTO "document_container_projection" (document_id, container_id, updated_at)
                   VALUES ('d-{id}', '{folder}', 'then')"#
            ),
        );
    }
}

const NOTES: &str = "documents";
const EVERY_FOLDER: [&str; 3] = ["folder-a", "folder-b", "folder-c"];

/// Stores the note `id` of `org` with the epoch of its key, 3, where that of its manifest is 1.
fn store_renewed(conn: &mut NativeSqliteConnection, id: &str, folder: Option<&str>) {
    store(conn, (NOTES, id), (3, "h1"), folder, ("org", 1, "h1"));
}

fn head(conn: &mut NativeSqliteConnection, kind: &str, id: &str) -> (i64, String) {
    let row = get_document(conn, kind, id).unwrap().unwrap();
    (row.access_epoch, row.access_state_hash.unwrap())
}

/// When the repair was made and why it failed, or nothing if it was never tried.
fn noted(conn: &mut NativeSqliteConnection) -> Option<(SqlValue, SqlValue)> {
    let query = SqlQuery {
        sql: r#"SELECT repaired_at, last_error FROM "local_repairs"
                WHERE name = 'manifest_epochs_1'"#
            .to_owned(),
        bindings: Vec::new(),
    };
    let rows = conn.exec(&query).unwrap().rows;
    let value = |column: &str| rows[0].columns.get(column).cloned().unwrap();
    (!rows.is_empty()).then(|| (value("repaired_at"), value("last_error")))
}

/// Repairs, and returns the folders that are then listed from the beginning.
fn relisted_after_repair(conn: &mut NativeSqliteConnection) -> Vec<String> {
    run_local_repairs(conn, 2_000);
    let folders = list_owed_document_lane_containers(conn).unwrap();
    for folder in &folders {
        let lane = get_document_lane_revalidation(conn, folder)
            .unwrap()
            .unwrap();
        assert!(
            is_full_rescan_revalidation(Some(&lane.revision)),
            "{folder}"
        );
    }
    folders
}

/// A record out of a restored file can be newer than what this device has verified.
#[test]
fn the_repair_compares_with_the_higher_epoch_of_device_and_file() {
    // The epoch that the file has for the note, and what is stored after the repair.
    for (in_file, stored) in [(9, 9), (4, 4), (2, 3)] {
        let mut conn = unrepaired();
        let pin = ("org", 3, "h3");
        store(&mut conn, (NOTES, "note"), (9, "h9"), Some("folder-a"), pin);
        exec(
            &mut conn,
            &format!(
                r#"INSERT INTO "restored_checkpoints"
                     (object_kind, organization_id, object_id, position, hash)
                   VALUES ('document', 'org', 'd-note', {in_file}, 'h9')"#
            ),
        );
        let is_right = in_file == 9;
        let relisted = relisted_after_repair(&mut conn);
        assert_eq!(relisted.is_empty(), is_right, "{in_file}");
        assert_eq!(head(&mut conn, NOTES, "note").0, stored, "{in_file}");
    }
}

#[test]
fn the_repair_corrects_key_epochs_and_lists_every_folder_again() {
    let mut conn = unrepaired();
    store_renewed(&mut conn, "renewed", Some("folder-a"));
    store(
        &mut conn,
        (NOTES, "in-order"),
        (2, "h2"),
        Some("folder-b"),
        ("org", 2, "h2"),
    );
    store(
        &mut conn,
        ("container-metadata", "folder-c"),
        (5, "h1"),
        None,
        ("org", 1, "h1"),
    );

    assert_eq!(relisted_after_repair(&mut conn), EVERY_FOLDER);
    assert_eq!(head(&mut conn, NOTES, "renewed"), (1, "h1".to_owned()));
    assert_eq!(head(&mut conn, NOTES, "in-order"), (2, "h2".to_owned()));
    let metadata = head(&mut conn, "container-metadata", "folder-c");
    assert_eq!(metadata, (1, "h1".to_owned()));
}

#[test]
fn the_repair_lists_each_folder_of_the_server_once() {
    let mut conn = unrepaired();
    // The server does not list a folder that it never had or no longer has.
    for insert in [
        r#"INSERT INTO "containers" (id, organization_id, metadata_document_id,
             local_created_at, local_updated_at)
           VALUES ('unsent', 'org', 'm-unsent', 'then', 'then'), ('gone', 'org', 'm-gone', 'then', 'then')"#,
        r#"UPDATE "containers" SET server_created_at = 'then' WHERE id = 'gone'"#,
        r#"INSERT INTO "container_hydration_tombstones" (container_id, reason, updated_at)
           VALUES ('gone', 'deleted', 'then')"#,
    ] {
        exec(&mut conn, insert);
    }
    store_renewed(&mut conn, "nowhere", None);
    assert_eq!(relisted_after_repair(&mut conn), EVERY_FOLDER);
    assert_eq!(
        list_owed_document_listing_revalidations(&mut conn).unwrap(),
        []
    );

    exec(&mut conn, r#"DELETE FROM "document_lane_revalidations""#);
    assert_eq!(relisted_after_repair(&mut conn), Vec::<String>::new());
}

/// The listing leaves the folders of such a note alone, and stays owed until the move was sent.
#[test]
fn the_repair_lists_every_folder_also_if_a_move_is_still_to_be_sent() {
    let mut conn = unrepaired();
    store_renewed(&mut conn, "moving", None);
    exec(
        &mut conn,
        r#"INSERT INTO "local_intents" (id, lane, intent_type, subject_id, target_container_id,
             sync_status, created_at, updated_at)
           VALUES ('i', 'document.placement', 'document.placement', 'd-moving', 'folder-a',
             'pending', 'then', 'then')"#,
    );
    assert_eq!(relisted_after_repair(&mut conn), EVERY_FOLDER);
}

/// A peer moved the note from folder-a to folder-b, and only the listing of folder-b has come, which
/// an earlier build passed over. The next one of folder-a takes the note out of it.
#[test]
fn the_repair_finds_the_new_folder_of_a_note_that_the_old_one_still_holds() {
    let mut conn = unrepaired();
    store_renewed(&mut conn, "half-moved", Some("folder-a"));
    assert!(relisted_after_repair(&mut conn).contains(&"folder-b".to_owned()));
}

/// An older backup brings such a record to a device that has verified more since.
#[test]
fn the_repair_leaves_a_note_alone_that_is_behind_its_verified_manifest() {
    let mut conn = unrepaired();
    let verified = ("org", 5, "h5");
    store(
        &mut conn,
        (NOTES, "behind"),
        (1, "h1"),
        Some("folder-a"),
        verified,
    );
    assert_eq!(relisted_after_repair(&mut conn), Vec::<String>::new());
    assert_eq!(head(&mut conn, NOTES, "behind"), (1, "h1".to_owned()));
}

/// The device verified a newer manifest, but the read that came with it was not finished.
#[test]
fn the_repair_does_not_claim_a_state_that_the_note_has_not_read() {
    let mut conn = unrepaired();
    let verified = ("org", 2, "h2");
    store(
        &mut conn,
        (NOTES, "unfinished"),
        (5, "h1"),
        Some("folder-a"),
        verified,
    );
    assert_eq!(relisted_after_repair(&mut conn), EVERY_FOLDER);
    // A listing that names h2 then finds another state here, and owes the read.
    assert_eq!(head(&mut conn, NOTES, "unfinished"), (2, "h1".to_owned()));
}

#[test]
fn the_repair_lists_nothing_for_a_note_that_was_purged() {
    let mut conn = unrepaired();
    store_renewed(&mut conn, "purged", None);
    exec(
        &mut conn,
        r#"UPDATE "documents" SET sync_failure_code = 'remotely_purged'"#,
    );
    assert_eq!(relisted_after_repair(&mut conn), Vec::<String>::new());
}

#[test]
fn the_repair_keeps_the_read_owed_for_a_newer_manifest_that_a_listing_named() {
    let mut conn = unrepaired();
    store(
        &mut conn,
        (NOTES, "unread"),
        (4, "h4"),
        Some("folder-a"),
        ("org", 1, "h1"),
    );
    exec(
        &mut conn,
        r#"INSERT INTO "document_listing_revalidations" (local_id, document_id,
             advertised_update_count, advertised_access_epoch, revision, requested_at)
           VALUES ('unread', 'd-unread', 7, 4, '4:7', 'then')"#,
    );
    assert_eq!(relisted_after_repair(&mut conn), EVERY_FOLDER);
    assert_eq!(head(&mut conn, NOTES, "unread"), (1, "h4".to_owned()));
    let owed = list_owed_document_listing_revalidations(&mut conn).unwrap();
    assert_eq!(owed.len(), 1);
    assert_eq!(
        (
            owed[0].advertised_update_count,
            owed[0].advertised_access_epoch
        ),
        (7, 4)
    );
}

#[test]
fn the_repair_takes_no_epoch_from_another_organization() {
    let mut conn = unrepaired();
    store(
        &mut conn,
        (NOTES, "ours"),
        (2, "h2"),
        Some("folder-a"),
        ("other", 1, "h9"),
    );
    assert_eq!(relisted_after_repair(&mut conn), Vec::<String>::new());
    assert_eq!(head(&mut conn, NOTES, "ours"), (2, "h2".to_owned()));
}

#[test]
fn the_repair_relists_from_the_beginning_a_folder_that_was_already_asked_for() {
    let mut conn = unrepaired();
    store_renewed(&mut conn, "renewed", Some("folder-a"));
    exec(
        &mut conn,
        r#"INSERT INTO "document_lane_revalidations" (container_id, revision, requested_at)
           VALUES ('folder-a', 'hint', 'then')"#,
    );
    assert_eq!(relisted_after_repair(&mut conn), EVERY_FOLDER);
}

#[test]
fn the_repair_gets_along_with_incomplete_rows() {
    let mut conn = unrepaired();
    // Without a projection row, the folder tells the organization.
    store_renewed(&mut conn, "bare", Some("folder-a"));
    // The pin of another organization stands beside the note's own.
    store(
        &mut conn,
        (NOTES, "twice"),
        (4, "h2"),
        Some("folder-b"),
        ("org", 2, "h2"),
    );
    exec(
        &mut conn,
        r#"INSERT INTO "access_manifest_checkpoints"
             (object_kind, organization_id, object_id, epoch, manifest_hash, updated_at)
           VALUES ('document', 'other', 'd-twice', 1, 'h9', 'then')"#,
    );
    assert_eq!(relisted_after_repair(&mut conn), EVERY_FOLDER);
    assert_eq!(head(&mut conn, NOTES, "bare"), (1, "h1".to_owned()));
    assert_eq!(head(&mut conn, NOTES, "twice"), (2, "h2".to_owned()));
}

#[test]
fn the_repair_asks_the_listings_about_a_note_that_it_cannot_place() {
    for (organization, corrected) in [("", (3, "h1")), ("org", (1, "h1"))] {
        let mut conn = unrepaired();
        store_renewed(&mut conn, "lost", Some("gone"));
        exec(
            &mut conn,
            &format!(
                r#"INSERT INTO "document_projection"
                     (local_id, document_id, organization_id, title, updated_at)
                   VALUES ('lost', 'd-lost', '{organization}', 'Lost', 'then')"#
            ),
        );
        assert_eq!(relisted_after_repair(&mut conn), EVERY_FOLDER);
        let (epoch, hash) = corrected;
        assert_eq!(head(&mut conn, NOTES, "lost"), (epoch, hash.to_owned()));
    }
}

/// A database whose repair SQLite ended with `how`: nothing changed, no mark was written.
fn refused(how: &str) -> NativeSqliteConnection {
    let mut conn = unrepaired();
    store_renewed(&mut conn, "renewed", Some("folder-a"));
    let trigger = format!(
        r#"CREATE TRIGGER "refuse" BEFORE UPDATE ON "documents"
           BEGIN SELECT RAISE({how}, 'refused'); END"#
    );
    exec(&mut conn, &trigger);
    assert_eq!(relisted_after_repair(&mut conn), Vec::<String>::new());
    assert_eq!(head(&mut conn, NOTES, "renewed"), (3, "h1".to_owned()));
    let (repaired_at, last_error) = noted(&mut conn).unwrap();
    assert_eq!(repaired_at, SqlValue::Null);
    assert!(matches!(last_error, SqlValue::Text(text) if text.contains("refused")));
    conn
}

#[test]
fn a_failing_repair_changes_nothing_and_is_made_at_the_next_start() {
    let mut conn = refused("ABORT");
    exec(&mut conn, r#"DROP TRIGGER "refuse""#);
    assert_eq!(relisted_after_repair(&mut conn), EVERY_FOLDER);
    assert_eq!(head(&mut conn, NOTES, "renewed"), (1, "h1".to_owned()));
    let made = (SqlValue::Integer(2_000), SqlValue::Null);
    assert_eq!(noted(&mut conn), Some(made));
}

/// SQLite ends the whole transaction when the disk is full, not only the statement.
#[test]
fn a_dropped_transaction_leaves_no_mark() {
    let _ = refused("ROLLBACK");
}

#[test]
fn a_repaired_database_still_opens_in_a_build_that_knows_latest_schema() {
    let mut conn = unrepaired();
    store_renewed(&mut conn, "renewed", Some("folder-a"));
    assert_eq!(relisted_after_repair(&mut conn), EVERY_FOLDER);
    // A build refuses what its ledger does not know, and looks at nothing else.
    assert_eq!(
        migrate_local_schema(&mut conn, 3_000).unwrap(),
        LocalSchemaState::Current {
            version: tearleads_client::schema::LOCAL_SCHEMA_LATEST_VERSION
        }
    );
}

#[test]
fn the_repair_corrects_five_thousand_notes() {
    const COUNT: &str =
        "WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 4999)";
    let mut conn = unrepaired();
    for insert in [
        r#"INSERT INTO "documents"
             (app_kind, local_id, document_id, access_epoch, access_state_hash, updated_at)
           SELECT 'documents', 'l' || i, 'd' || i, 2, 'h' || i, 'then' FROM n"#,
        r#"INSERT INTO "access_manifest_checkpoints"
             (object_kind, organization_id, object_id, epoch, manifest_hash, updated_at)
           SELECT 'document', 'org', 'd' || i, 1, 'h' || i, 'then' FROM n"#,
        r#"INSERT INTO "document_container_projection" (document_id, container_id, updated_at)
           SELECT 'd' || i, 'folder-a', 'then' FROM n"#,
    ] {
        exec(&mut conn, &format!("{COUNT} {insert}"));
    }
    assert_eq!(relisted_after_repair(&mut conn), EVERY_FOLDER);
    for id in ["l0", "l4999"] {
        assert_eq!(head(&mut conn, NOTES, id).0, 1);
    }
}
