//! The repair that has folders listed again which an earlier build passed over.

#![allow(clippy::unwrap_used, clippy::indexing_slicing, clippy::panic)]

use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::schema::{ensure_full_database_schema, run_local_repairs};

use crate::NativeSqliteConnection;

fn exec(conn: &mut NativeSqliteConnection, sql: &str) {
    let query = SqlQuery {
        sql: sql.to_owned(),
        bindings: Vec::new(),
    };
    let _ = conn.exec(&query).unwrap();
}

/// A database whose lanes have read every listing of `folders` and of the root.
fn crawled(folders: &[&str]) -> NativeSqliteConnection {
    let mut conn = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut conn, 1_000).unwrap();
    let mut lanes = vec![("container_parent", "root".to_owned())];
    for folder in folders {
        lanes.push(("container_parent", format!("parent:{folder}")));
        lanes.push(("container_documents", (*folder).to_owned()));
    }
    for (kind, id) in lanes {
        exec(
            &mut conn,
            &format!(
                r#"INSERT INTO "container_sync_watermarks" (lane_kind, lane_id,
                     watermark_updated_at, watermark_id, cursor_format, updated_at)
                   VALUES ('{kind}', '{id}', 'then', 'last', 2, 'then')"#
            ),
        );
    }
    conn
}

/// Records a removal of `folder`, which lay in `hidden_with` if it was hidden
/// along with that one.
fn hide(conn: &mut NativeSqliteConnection, folder: &str, hidden_with: Option<&str>) {
    exec(
        conn,
        &format!(
            r#"INSERT INTO "container_hydration_tombstones"
                 (container_id, generation, cleared, reason, updated_at)
               VALUES ('{folder}', 1, 0, 'access_revoked', 'then')"#
        ),
    );
    if let Some(parent) = hidden_with {
        exec(
            conn,
            &format!(
                r#"INSERT INTO "container_sync_watermarks" (lane_kind, lane_id,
                     watermark_updated_at, watermark_id, cursor_format, updated_at)
                   VALUES ('container_quarantine_parent', '{folder}', '1:1', '{parent}', 2, 'then')"#
            ),
        );
    }
}

/// The folder listings whose position is still known after the repair.
fn kept_after_repair(conn: &mut NativeSqliteConnection) -> Vec<String> {
    run_local_repairs(conn, 2_000);
    texts(
        conn,
        r#"SELECT lane_id AS found FROM "container_sync_watermarks"
           WHERE lane_kind = 'container_parent' ORDER BY lane_id"#,
    )
}

fn texts(conn: &mut NativeSqliteConnection, sql: &str) -> Vec<String> {
    let query = SqlQuery {
        sql: sql.to_owned(),
        bindings: Vec::new(),
    };
    let rows = conn.exec(&query).unwrap().rows;
    rows.iter()
        .map(|row| match row.columns.get("found") {
            Some(SqlValue::Text(found)) => found.clone(),
            other => panic!("{other:?}"),
        })
        .collect()
}

const FOLDERS: [&str; 3] = ["a", "b", "c"];
const EVERY_LISTING: [&str; 4] = ["parent:a", "parent:b", "parent:c", "root"];

#[test]
fn a_device_without_a_hidden_folder_reads_no_listing_again() {
    let mut conn = crawled(&FOLDERS);
    // One came back, and a deleted one stays away.
    hide(&mut conn, "back", None);
    exec(
        &mut conn,
        r#"UPDATE "container_hydration_tombstones" SET cleared = 1"#,
    );
    exec(
        &mut conn,
        r#"INSERT INTO "container_hydration_tombstones" (container_id, reason, updated_at)
           VALUES ('gone', 'deleted', 'then')"#,
    );
    assert_eq!(kept_after_repair(&mut conn), EVERY_LISTING);
}

#[test]
fn a_folder_hidden_along_with_its_parent_has_only_that_listing_read_again() {
    let mut conn = crawled(&FOLDERS);
    hide(&mut conn, "child", Some("b"));
    assert_eq!(
        kept_after_repair(&mut conn),
        ["parent:a", "parent:c", "root"]
    );
}

/// Nothing on the device says in which folder it lay.
#[test]
fn a_folder_that_was_removed_itself_has_every_listing_read_again() {
    let mut conn = crawled(&FOLDERS);
    hide(&mut conn, "child", Some("b"));
    hide(&mut conn, "shared", None);
    assert_eq!(kept_after_repair(&mut conn), Vec::<String>::new());
    // The positions in the folders' notes are no part of it.
    let documents = texts(
        &mut conn,
        r#"SELECT lane_id AS found FROM "container_sync_watermarks"
           WHERE lane_kind = 'container_documents' ORDER BY lane_id"#,
    );
    assert_eq!(documents, FOLDERS);
}

#[test]
fn the_repair_is_made_once() {
    let mut conn = crawled(&FOLDERS);
    hide(&mut conn, "shared", None);
    let _ = kept_after_repair(&mut conn);
    exec(
        &mut conn,
        r#"INSERT INTO "container_sync_watermarks" (lane_kind, lane_id,
             watermark_updated_at, watermark_id, cursor_format, updated_at)
           VALUES ('container_parent', 'root', 'now', 'last', 2, 'now')"#,
    );
    assert_eq!(kept_after_repair(&mut conn), ["root"]);
}

/// The positions and the note that they were forgotten are one change.
#[test]
fn a_repair_that_is_cut_short_changes_nothing_and_is_made_the_next_time() {
    let mut conn = crawled(&FOLDERS);
    hide(&mut conn, "shared", None);
    exec(
        &mut conn,
        r#"CREATE TABLE IF NOT EXISTS "local_repairs" (
             name TEXT PRIMARY KEY NOT NULL, repaired_at INTEGER, last_error TEXT)"#,
    );
    exec(
        &mut conn,
        r#"CREATE TRIGGER "full" BEFORE INSERT ON "local_repairs"
           WHEN NEW.name = 'hidden_folders_1' AND NEW.repaired_at IS NOT NULL
           BEGIN SELECT RAISE(ABORT, 'disk full'); END"#,
    );
    assert_eq!(kept_after_repair(&mut conn), EVERY_LISTING);
    let failed = texts(
        &mut conn,
        r#"SELECT last_error AS found FROM "local_repairs" WHERE name = 'hidden_folders_1'"#,
    );
    assert!(failed[0].contains("disk full"), "{failed:?}");

    exec(&mut conn, r#"DROP TRIGGER "full""#);
    assert_eq!(kept_after_repair(&mut conn), Vec::<String>::new());
}
