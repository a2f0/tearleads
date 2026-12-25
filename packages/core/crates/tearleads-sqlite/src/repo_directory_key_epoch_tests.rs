//! The key epoch that the server names for each member in an organization's directory.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::ports::{SqlQuery, StoragePort};
use tearleads_client::repos::org_read_model::{
    ApplyOrgReadModelInput, OrgReadModelMode, apply_org_read_model_response,
    load_directory_key_epochs, load_org_directory_users,
};
use tearleads_client::schema::ensure_full_database_schema;

use crate::NativeSqliteConnection;
use crate::repo_org_read_model_tests::sample_read_model_snapshot;

/// The directory of `org-1` as the server gives it, with a key epoch for Bob.
fn naming_a_key(cursor: &str, user_key_epoch: Option<i64>) -> ApplyOrgReadModelInput {
    let mut page = sample_read_model_snapshot("org-1");
    cursor.clone_into(&mut page.state.cursor);
    page.directory_users.as_mut().unwrap()[1].user_key_epoch = user_key_epoch;
    page
}

#[test]
fn the_directory_keeps_the_key_epoch_that_the_server_named_last() {
    let mut db = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut db, 1_000).unwrap();
    let everybody = ["alice", "bob", "nobody"];
    let mut before = None;
    // The server sends the whole directory first, and only what has changed after that.
    let (whole, changed) = (OrgReadModelMode::Snapshot, OrgReadModelMode::Delta);
    for (cursor, mode, named) in [
        ("cur-1", whole, Some(2)),
        ("cur-2", changed, Some(3)),
        ("cur-3", changed, None),
        ("cur-4", whole, Some(4)),
        ("cur-5", whole, None),
    ] {
        let mut page = naming_a_key(cursor, named);
        page.mode = mode;
        page.requested_cursor = before.replace(cursor.to_owned());
        apply_org_read_model_response(&mut db, &page).unwrap();
        let users = load_org_directory_users(&mut db, "org-1").unwrap();
        let epochs: Vec<_> = users.iter().map(|user| user.user_key_epoch).collect();
        assert_eq!(epochs, [None, named]);

        let epochs = load_directory_key_epochs(&mut db, "org-1", &everybody).unwrap();
        assert_eq!(epochs.get("bob").copied(), named);
        assert_eq!(epochs.len(), usize::from(named.is_some()));
        for (organization_id, users) in [("org-1", &["alice"][..]), ("org-2", &everybody)] {
            let epochs = load_directory_key_epochs(&mut db, organization_id, users).unwrap();
            assert!(epochs.is_empty());
        }
    }
}

/// An older version of the app stored the directory without the number. Everything that it
/// stored stays, and the number comes with the next answer that has the directory.
#[test]
fn after_the_update_a_stored_directory_names_no_key_until_the_server_does() {
    let mut db = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut db, 1_000).unwrap();
    apply_org_read_model_response(&mut db, &naming_a_key("cur-1", Some(2))).unwrap();
    let mut before = load_org_directory_users(&mut db, "org-1").unwrap();
    before[1].user_key_epoch = None;
    for sql in [
        r#"ALTER TABLE "organization_read_model_directory_users" DROP COLUMN "user_key_epoch""#,
        r#"DELETE FROM "local_schema_migrations" WHERE version >= 29"#,
    ] {
        let query = SqlQuery {
            sql: sql.to_owned(),
            bindings: Vec::new(),
        };
        db.exec(&query).unwrap();
    }
    ensure_full_database_schema(&mut db, 2_000).unwrap();
    let users = load_org_directory_users(&mut db, "org-1").unwrap();
    assert_eq!(users, before);

    let mut next = naming_a_key("cur-2", Some(3));
    next.requested_cursor = Some("cur-1".to_owned());
    apply_org_read_model_response(&mut db, &next).unwrap();
    let epochs = load_directory_key_epochs(&mut db, "org-1", &["bob"]).unwrap();
    assert_eq!(epochs.get("bob").copied(), Some(3));
}
