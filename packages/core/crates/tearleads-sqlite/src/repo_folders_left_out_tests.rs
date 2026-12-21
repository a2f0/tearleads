//! The notice on folders that a group's key change left out.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::ports::{SqlQuery, SqlRow, SqlValue, StoragePort};
use tearleads_client::repos::containers::{
    TombstoneReason, quarantine_containers_discovery, record_container_tombstone, upsert_container,
};
use tearleads_client::repos::local_sync_notices::{
    LocalSyncNoticeRecord, delete_local_sync_notice, forget_folder_left_out,
    forget_kept_folder_names, keep_names_of_deleted_folders, list_local_sync_notices,
    record_folders_left_out,
};
use tearleads_client::schema::ensure_full_database_schema;

use crate::NativeSqliteConnection;
use crate::repo_containers_tests::{open_migrated_db, sample_container};

const NOW: &str = "2026-12-19T12:00:00.000Z";

fn record(conn: &mut NativeSqliteConnection, ids: &[&str]) {
    record_folders_left_out(conn, "org-1", ids, NOW).unwrap();
}

/// The only notice there is.
fn notice(conn: &mut NativeSqliteConnection) -> Option<LocalSyncNoticeRecord> {
    let mut notices = list_local_sync_notices(conn).unwrap();
    assert!(notices.len() <= 1, "{notices:?}");
    notices.pop()
}

#[test]
fn the_notice_names_the_folders_and_is_shown_until_it_is_dismissed() {
    let mut conn = open_migrated_db();
    for id in ["Taxes", "Photos"] {
        upsert_container(&mut conn, &sample_container(id, None, "admin", false)).unwrap();
    }
    record(&mut conn, &["Taxes", "Photos", "unknown"]);
    // The app opens the database again.
    ensure_full_database_schema(&mut conn, 1_765_000_000_000).unwrap();

    let shown = notice(&mut conn).unwrap();
    assert_eq!(shown.kind, "folders_left_out");
    assert_eq!(shown.organization_id.as_deref(), Some("org-1"));
    assert_eq!(shown.created_at, NOW);
    for part in ["\u{201c}Taxes\u{201d}", "\u{201c}Photos\u{201d}", "1 more"] {
        assert!(shown.message.contains(part), "{part}: {}", shown.message);
    }

    assert!(delete_local_sync_notice(&mut conn, &shown.id).unwrap());
    assert!(!delete_local_sync_notice(&mut conn, &shown.id).unwrap());
    // The next key change leaves the same folders out, and one more.
    record(&mut conn, &["Taxes", "Photos", "unknown"]);
    assert_eq!(notice(&mut conn), None);
    upsert_container(&mut conn, &sample_container("Notes", None, "admin", false)).unwrap();
    record(&mut conn, &["Taxes", "Notes"]);
    let message = notice(&mut conn).unwrap().message;
    assert!(message.contains("\u{201c}Notes\u{201d}"), "{message}");
    assert!(!message.contains("Taxes"), "{message}");
}

/// The server lists a folder as deleted, and this device removes its row.
fn delete_on_the_server(conn: &mut NativeSqliteConnection, id: &str) {
    upsert_container(conn, &sample_container(id, None, "admin", false)).unwrap();
    keep_names_of_deleted_folders(conn, &[id], NOW).unwrap();
    let _ = quarantine_containers_discovery(conn, &[(id, NOW)]).unwrap();
}

/// The folders whose name is only kept.
fn kept(conn: &mut NativeSqliteConnection) -> Vec<SqlValue> {
    let sql = r#"SELECT name FROM "folders_left_out" WHERE state = 'name_kept' ORDER BY name"#;
    let found = conn.exec(&SqlQuery {
        sql: sql.to_owned(),
        bindings: Vec::new(),
    });
    let rows = found.unwrap().rows;
    let name = |row: &SqlRow| row.columns.get("name").unwrap().clone();
    rows.iter().map(name).collect()
}

fn names(names: &[&str]) -> Vec<SqlValue> {
    let text = |name: &&str| SqlValue::Text((*name).to_owned());
    names.iter().map(text).collect()
}

/// A group of this device has a grant to `folder`.
fn grant(conn: &mut NativeSqliteConnection, group: &str, folder: &str) {
    let _ = conn
        .exec(&SqlQuery {
            sql: r#"INSERT INTO "principal_policy_bundles"
                      (principal_type, principal_id, state_hash, is_current, current_state_json,
                       current_payload_json, current_projection_json, current_grants_json,
                       current_member_envelopes_json, previous_states_json, updated_at)
                    VALUES ('group', ?1, ?1, 1, '{}', '{}', '[]', ?2, '[]', '[]', ?3)"#
                .to_owned(),
            bindings: vec![
                SqlValue::Text(group.to_owned()),
                SqlValue::Text(format!(
                    r#"[{{"containerId":"{folder}","accessLevel":"read"}}]"#
                )),
                SqlValue::Text(NOW.to_owned()),
            ],
        })
        .unwrap();
}

/// The device hears that a folder is gone, and only later does a key change leave it out.
#[test]
fn a_folder_that_was_deleted_is_named_once_a_key_change_leaves_it_out() {
    let mut conn = open_migrated_db();
    delete_on_the_server(&mut conn, "Taxes");
    delete_on_the_server(&mut conn, "Photos");
    grant(&mut conn, "group-2", "Photos");
    // A name that is only kept is in no notice, and there is none to dismiss.
    assert_eq!(notice(&mut conn), None);
    assert!(!delete_local_sync_notice(&mut conn, "folders_left_out:org-1").unwrap());
    assert_eq!(kept(&mut conn), names(&["Photos", "Taxes"]));

    record(&mut conn, &["Taxes"]);
    let shown = notice(&mut conn).unwrap();
    assert!(shown.message.contains("\u{201c}Taxes\u{201d}"), "{shown:?}");
    assert!(!shown.message.contains("Photos"), "{shown:?}");
    // Dismissing it does not hide the other folder, which is left out later.
    assert!(delete_local_sync_notice(&mut conn, &shown.id).unwrap());
    record(&mut conn, &["Taxes", "Photos"]);
    let message = notice(&mut conn).unwrap().message;
    assert!(message.contains("\u{201c}Photos\u{201d}"), "{message}");
    assert!(!message.contains("Taxes"), "{message}");
}

/// A rotation changes one group after the other, so the name of a folder stays until no
/// group is left that could leave it out.
#[test]
fn a_kept_name_goes_with_a_key_change_once_no_group_has_the_folder() {
    let mut conn = open_migrated_db();
    for id in ["not shared", "shared"] {
        delete_on_the_server(&mut conn, id);
    }
    grant(&mut conn, "group-2", "shared");
    record_folders_left_out(&mut conn, "org-2", &[], NOW).unwrap();
    assert_eq!(kept(&mut conn), names(&["not shared", "shared"]));
    record(&mut conn, &[]);
    assert_eq!(kept(&mut conn), names(&["shared"]));
    assert_eq!(notice(&mut conn), None);
}

/// The server lists folders under an organization that nobody signed.
#[test]
fn the_notice_belongs_to_the_organization_that_changed_the_key() {
    let mut conn = open_migrated_db();
    let mut listed = sample_container("Taxes", None, "admin", false);
    listed.organization_id = "org-2".to_owned();
    upsert_container(&mut conn, &listed).unwrap();
    keep_names_of_deleted_folders(&mut conn, &["Taxes"], NOW).unwrap();
    record(&mut conn, &["Taxes"]);
    let shown = notice(&mut conn).unwrap();
    assert_eq!(shown.organization_id.as_deref(), Some("org-1"));
    assert!(shown.message.contains("Taxes"), "{shown:?}");
}

#[test]
fn logging_out_ends_the_kept_names_and_no_notice() {
    let mut conn = open_migrated_db();
    record(&mut conn, &["left out"]);
    let before = notice(&mut conn).unwrap();
    delete_on_the_server(&mut conn, "Taxes");
    forget_kept_folder_names(&mut conn).unwrap();
    assert_eq!(kept(&mut conn), names(&[]));
    assert_eq!(notice(&mut conn), Some(before));
}

#[test]
fn a_folder_that_was_deleted_here_is_not_reported() {
    let mut conn = open_migrated_db();
    for (id, reason, reported) in [
        ("mine", TombstoneReason::Deleted, false),
        ("no-access", TombstoneReason::AccessRevoked, true),
    ] {
        record_container_tombstone(&mut conn, id, reason, NOW).unwrap();
        record(&mut conn, &[id]);
        assert_eq!(notice(&mut conn).is_some(), reported, "{id}");
    }
}

#[test]
fn a_folder_with_a_new_key_is_reported_once_more_if_it_is_left_out_again() {
    let mut conn = open_migrated_db();
    record(&mut conn, &["folder"]);
    let id = notice(&mut conn).unwrap().id;
    assert!(delete_local_sync_notice(&mut conn, &id).unwrap());
    forget_folder_left_out(&mut conn, "folder").unwrap();
    record(&mut conn, &["folder"]);
    assert!(notice(&mut conn).is_some());
    forget_folder_left_out(&mut conn, "folder").unwrap();
    assert_eq!(notice(&mut conn), None);
}

#[test]
fn a_long_list_of_folders_is_cut_short() {
    let mut conn = open_migrated_db();
    let names = ["A", "B", "C", "D", "E", "F", "G"].map(|name| name.repeat(80));
    for name in &names {
        upsert_container(&mut conn, &sample_container(name, None, "admin", false)).unwrap();
    }
    record(&mut conn, &names.each_ref().map(String::as_str));
    let message = notice(&mut conn).unwrap().message;
    let cut = format!("\u{201c}{}\u{2026}\u{201d}", "E".repeat(60));
    assert!(message.contains(&cut), "{message}");
    assert!(message.contains("2 more"), "{message}");
    assert!(!message.contains("FF"), "{message}");
}
