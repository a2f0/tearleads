//! The rights in a folder that a listing shows outside its signed place.

use tearleads_client::persistence::migrations::LocalSchemaState;
use tearleads_client::ports::{SqlQuery, StoragePort};
use tearleads_client::repos::container_access::confirm_container_signed_access;
use tearleads_client::repos::intent_ops::new_container_move_intent;
use tearleads_client::repos::intents::upsert_local_intent;
use tearleads_client::repos::listed_places::{
    SignedDirectAccess, compare_listed_access, compare_listed_place, find_listed_access,
    find_signed_access, is_listed_access_known, record_signed_access_level,
};
use tearleads_client::repos::typed_places::save_signed_place;
use tearleads_client::repos::watermarks::get_document_lane_revalidation;
use tearleads_client::schema::{
    LOCAL_SCHEMA_LATEST_VERSION, ensure_all_client_tables, migrate_local_schema,
};

use super::*;

/// `sub-g` is shown in `root-f` until its signed head is read, but the server has it in
/// `orphan-shared` already.
fn list_sub_g_elsewhere(db: &mut NativeSqliteConnection) {
    seed_sample_hierarchy(db);
    save_signed_place(db, "sub-g", Some("root-f"), "[]").unwrap();
    let signed = compare_listed_place(db, "sub-g", Some("orphan-shared")).unwrap();
    assert_eq!(signed, Some(Some("root-f".to_owned())));
}

fn assert_levels(db: &mut NativeSqliteConnection, sub_g: &str, root_f: &str) {
    assert_eq!(ctr_lvl(db, "root-f"), root_f);
    assert_eq!(ctr_lvl(db, "sub-g"), sub_g);
    assert_eq!(ctr_lvl(db, "grand-h"), sub_g);
    assert_eq!(doc_lvl(db, "container-metadata", "sub-g"), sub_g);
    assert_eq!(doc_lvl(db, "documents", "loc-n"), sub_g);
}

#[test]
fn a_sweep_takes_the_rights_of_a_folder_from_where_it_was_listed() {
    let mut db = open_db();
    list_sub_g_elsewhere(&mut db);
    let none = StringSet::new();

    let levels = [("root-f", "read"), ("orphan-shared", "admin")];
    let _ = reconcile(&mut db, &levels, &none, "rev-1", T1);
    assert_levels(&mut db, "admin", "read");

    let levels = [("root-f", "admin"), ("orphan-shared", "read")];
    let _ = reconcile(&mut db, &levels, &none, "rev-2", T2);
    assert_levels(&mut db, "read", "admin");
}

#[test]
fn a_changed_folder_passes_its_rights_on_to_what_was_listed_in_it() {
    let mut db = open_db();
    list_sub_g_elsewhere(&mut db);
    for (changed, level, sub_g) in [
        ("root-f", "admin", "read"),
        ("orphan-shared", "write", "write"),
    ] {
        let mut folder = get_container(&mut db, changed).unwrap().unwrap();
        level.clone_into(&mut folder.effective_access_level);
        upsert_ctr(&mut db, folder);
        let changed = [(changed, "read")];
        let _ = propagate_container_effective_access_change(
            &mut db,
            &changed,
            &StringSet::new(),
            "rev",
            T1,
        )
        .unwrap();
        assert_levels(&mut db, sub_g, "admin");
    }
}

/// Somebody else has moved the folder while the user is moving it from its old place.
#[test]
fn the_listed_place_counts_although_the_user_is_moving_the_folder() {
    let mut db = open_db();
    list_sub_g_elsewhere(&mut db);
    let (id, from, at) = ("mv-1".to_owned(), "root-f".to_owned(), T1.to_owned());
    let waiting = new_container_move_intent(id, "sub-g", "sub-direct", from, false, at, T1);
    upsert_local_intent(&mut db, &waiting).unwrap();

    let levels = [
        ("root-f", "read"),
        ("sub-direct", "write"),
        ("orphan-shared", "admin"),
    ];
    let _ = reconcile(&mut db, &levels, &StringSet::new(), "rev-1", T1);
    assert_levels(&mut db, "admin", "read");
}

#[test]
fn signed_access_pins_against_unsigned_sweeps_and_propagates_verified_upgrades() {
    let mut db = open_db();
    seed_sample_hierarchy(&mut db);
    save_signed_place(&mut db, "root-f", None, "[]").unwrap();
    save_signed_place(&mut db, "sub-g", Some("root-f"), "[]").unwrap();

    // Verifying signed path for sub-g (direct "write") updates sub-g, unverified child grand-h,
    // container-metadata, and linked document loc-n to "write".
    let none = StringSet::new();
    let out = confirm_container_signed_access(
        &mut db,
        &[("sub-g", "write", SignedDirectAccess::Direct("write"))],
        &none,
        "rev-s1",
        T1,
    )
    .unwrap();
    assert!(out.any_changed());
    assert_eq!(find_signed_access(&mut db, "sub-g").unwrap(), Some("write"));
    assert_levels(&mut db, "write", "read");

    // Unsigned root sweep trying to downgrade sub-g to "read" or inflate to "admin"
    // leaves verified sub-g pinned at "write".
    let _ = reconcile(
        &mut db,
        &[("root-f", "read"), ("sub-g", "read")],
        &none,
        "rev-u1",
        T2,
    );
    assert_eq!(ctr_lvl(&mut db, "sub-g"), "write");
    let _ = reconcile(
        &mut db,
        &[("root-f", "admin"), ("sub-g", "admin")],
        &none,
        "rev-u2",
        T2,
    );
    assert_eq!(ctr_lvl(&mut db, "sub-g"), "write");

    // Unsigned parent propagation changing unverified root-f must not move verified sub-g.
    let mut root = get_container(&mut db, "root-f").unwrap().unwrap();
    "admin".clone_into(&mut root.effective_access_level);
    upsert_ctr(&mut db, root);
    let _ = propagate_container_effective_access_change(
        &mut db,
        &[("root-f", "read")],
        &none,
        "rev-u3",
        T2,
    )
    .unwrap();
    assert_eq!(ctr_lvl(&mut db, "sub-g"), "write");

    // Verified parent upgrade on root-f ("admin") raises signed child sub-g (and keeps
    // container_signed_places in sync), unverified grand-h, and linked doc loc-n; verified
    // parent downgrade to "read" restores sub-g's own verified direct "write" grant.
    let _ = confirm_container_signed_access(
        &mut db,
        &[("root-f", "read", SignedDirectAccess::Direct("read"))],
        &none,
        "rev-s2",
        T2,
    )
    .unwrap();
    let _ = confirm_container_signed_access(
        &mut db,
        &[("root-f", "admin", SignedDirectAccess::Direct("admin"))],
        &none,
        "rev-s3",
        T2,
    )
    .unwrap();
    assert_levels(&mut db, "admin", "admin");
    assert_eq!(find_signed_access(&mut db, "sub-g").unwrap(), Some("admin"));
    let _ = confirm_container_signed_access(
        &mut db,
        &[("root-f", "read", SignedDirectAccess::Direct("read"))],
        &none,
        "rev-s4",
        T2,
    )
    .unwrap();
    assert_levels(&mut db, "write", "read");
    assert_eq!(find_signed_access(&mut db, "sub-g").unwrap(), Some("write"));
}

#[test]
fn signed_access_propagates_inherited_descendants_and_roster_promotion() {
    let mut db = open_db();
    seed_sample_hierarchy(&mut db);
    let none = StringSet::new();
    save_signed_place(&mut db, "root-f", None, "[]").unwrap();
    save_signed_place(&mut db, "sub-g", Some("root-f"), "[]").unwrap();
    save_signed_place(&mut db, "grand-h", Some("sub-g"), "[]").unwrap();

    // Verified inherited children track verified parent upgrades and downgrades.
    let _ = confirm_container_signed_access(
        &mut db,
        &[
            ("root-f", "admin", SignedDirectAccess::Direct("admin")),
            ("sub-g", "admin", SignedDirectAccess::Inherited),
            ("grand-h", "admin", SignedDirectAccess::Inherited),
        ],
        &none,
        "rev-s5",
        T2,
    )
    .unwrap();
    assert_levels(&mut db, "admin", "admin");
    let _ = confirm_container_signed_access(
        &mut db,
        &[("root-f", "read", SignedDirectAccess::Direct("read"))],
        &none,
        "rev-s6",
        T2,
    )
    .unwrap();
    assert_levels(&mut db, "read", "read");
    assert_eq!(find_signed_access(&mut db, "sub-g").unwrap(), Some("read"));
    assert_eq!(
        find_signed_access(&mut db, "grand-h").unwrap(),
        Some("read")
    );

    // Roster Profiles admin promotion triggers via confirm_container_signed_access.
    let mut roster = base_ctr("roster-ctr", None, "read", false);
    "00000000-0000-4000-8000-000000000001".clone_into(&mut roster.organization_id);
    roster.system_slot = Some("sys_v1_JD38_d_o8HZoET2G7K6ga0Xop6qjTqT0h1w4fb2RK4c".to_owned());
    upsert_ctr(&mut db, roster);
    save_signed_place(&mut db, "roster-ctr", None, "[]").unwrap();
    let promo = confirm_container_signed_access(
        &mut db,
        &[("roster-ctr", "admin", SignedDirectAccess::Direct("admin"))],
        &none,
        "rev-rp",
        T2,
    )
    .unwrap();
    assert_eq!(promo.roster_profile_admin_promoted_ids, vec!["roster-ctr"]);
    assert!(
        get_document_lane_revalidation(&mut db, "roster-ctr")
            .unwrap()
            .is_some()
    );
}

#[test]
fn listed_access_claim_and_v35_migration_preserve_existing_signed_places() {
    let mut db = NativeSqliteConnection::open_memory().unwrap();
    ensure_all_client_tables(&mut db, 1_775_520_000_000).unwrap();
    // Simulate a pre-v35 table without effective_access_level / listed_access_level.
    let _ = db
        .exec(&SqlQuery {
            sql: r#"DROP TABLE "container_signed_places""#.to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    let _ = db
        .exec(&SqlQuery {
            sql: r#"CREATE TABLE "container_signed_places" (
                "id" TEXT NOT NULL PRIMARY KEY,
                "parent_id" TEXT,
                "readers" TEXT NOT NULL
            )"#
            .to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    let _ = db
        .exec(&SqlQuery {
            sql: r#"INSERT INTO "container_signed_places" (id, parent_id, readers)
                    VALUES ('legacy-f', NULL, '["user:alice"]')"#
                .to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    let _ = db
        .exec(&SqlQuery {
            sql: r#"DELETE FROM "local_schema_migrations" WHERE version >= 35"#.to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();

    let before = migrate_local_schema(&mut db, 1_775_520_000_100).unwrap();
    assert_eq!(
        before,
        LocalSchemaState::Behind {
            version: LOCAL_SCHEMA_LATEST_VERSION - 1,
            pending_versions: vec![LOCAL_SCHEMA_LATEST_VERSION],
        }
    );
    let after = migrate_local_schema(&mut db, 1_775_520_000_200).unwrap();
    assert_eq!(
        after,
        LocalSchemaState::Current {
            version: LOCAL_SCHEMA_LATEST_VERSION,
        }
    );
    assert_eq!(find_signed_access(&mut db, "legacy-f").unwrap(), None);
    assert_eq!(find_listed_access(&mut db, "legacy-f").unwrap(), None);
    assert!(is_listed_access_known(&mut db, "legacy-f", "read").unwrap());

    // Record signed "write", then verify compare_listed_access / is_listed_access_known.
    record_signed_access_level(&mut db, "legacy-f", "write", SignedDirectAccess::Unknown).unwrap();
    assert!(is_listed_access_known(&mut db, "legacy-f", "write").unwrap());
    assert!(!is_listed_access_known(&mut db, "legacy-f", "read").unwrap());
    assert_eq!(
        compare_listed_access(&mut db, "legacy-f", "read").unwrap(),
        Some("write")
    );
    assert_eq!(
        find_listed_access(&mut db, "legacy-f").unwrap(),
        Some("read")
    );
    assert!(is_listed_access_known(&mut db, "legacy-f", "read").unwrap());
    assert!(!is_listed_access_known(&mut db, "legacy-f", "write").unwrap());
    // Signed head confirming "write" leaves lying "read" claim open; agreeing listing clears it.
    record_signed_access_level(&mut db, "legacy-f", "write", SignedDirectAccess::Unknown).unwrap();
    assert_eq!(
        find_listed_access(&mut db, "legacy-f").unwrap(),
        Some("read")
    );
    assert_eq!(
        compare_listed_access(&mut db, "legacy-f", "write").unwrap(),
        None
    );
    assert_eq!(find_listed_access(&mut db, "legacy-f").unwrap(), None);
    // Signed head confirming a listed downgrade settles listed_access_level immediately.
    assert_eq!(
        compare_listed_access(&mut db, "legacy-f", "read").unwrap(),
        Some("write")
    );
    record_signed_access_level(&mut db, "legacy-f", "read", SignedDirectAccess::Unknown).unwrap();
    assert_eq!(
        find_signed_access(&mut db, "legacy-f").unwrap(),
        Some("read")
    );
    assert_eq!(find_listed_access(&mut db, "legacy-f").unwrap(), None);
}

fn direct_access_col(
    db: &mut NativeSqliteConnection,
    id: &str,
) -> Option<tearleads_client::ports::SqlValue> {
    let out = db
        .exec(&SqlQuery {
            sql: r#"SELECT direct_access_level FROM "container_signed_places" WHERE id = ?1"#
                .to_owned(),
            bindings: vec![tearleads_client::ports::SqlValue::Text(id.to_owned())],
        })
        .unwrap();
    out.rows[0].columns.get("direct_access_level").cloned()
}

#[test]
fn save_signed_place_clears_verified_access_when_parent_changes() {
    let mut db = open_db();
    seed_sample_hierarchy(&mut db);

    save_signed_place(&mut db, "sub-g", Some("root-f"), "[]").unwrap();
    record_signed_access_level(
        &mut db,
        "sub-g",
        "admin",
        SignedDirectAccess::Direct("admin"),
    )
    .unwrap();
    assert_eq!(
        compare_listed_access(&mut db, "sub-g", "write").unwrap(),
        Some("admin")
    );
    assert_eq!(find_listed_access(&mut db, "sub-g").unwrap(), Some("write"));

    // Moving the folder under orphan-shared via save_signed_place must clear
    // effective_access_level, direct_access_level, and listed_access_level.
    save_signed_place(&mut db, "sub-g", Some("orphan-shared"), "[]").unwrap();
    assert_eq!(find_signed_access(&mut db, "sub-g").unwrap(), None);
    assert_eq!(find_listed_access(&mut db, "sub-g").unwrap(), None);
    assert_eq!(
        compare_listed_access(&mut db, "sub-g", "write").unwrap(),
        None
    );
    assert_eq!(
        direct_access_col(&mut db, "sub-g"),
        Some(tearleads_client::ports::SqlValue::Null)
    );
}

#[test]
fn unknown_direct_access_resets_stale_direct_grant_before_ancestor_change() {
    let mut db = open_db();
    seed_sample_hierarchy(&mut db);
    let none = StringSet::new();

    save_signed_place(&mut db, "root-f", None, "[]").unwrap();
    save_signed_place(&mut db, "sub-g", Some("root-f"), "[]").unwrap();
    record_signed_access_level(
        &mut db,
        "root-f",
        "read",
        SignedDirectAccess::Direct("read"),
    )
    .unwrap();
    // Stale direct grant recorded before group removal (e.g. cached policy during restore fetch).
    record_signed_access_level(
        &mut db,
        "sub-g",
        "admin",
        SignedDirectAccess::Direct("admin"),
    )
    .unwrap();
    let _ = confirm_container_signed_access(
        &mut db,
        &[("root-f", "read", SignedDirectAccess::Direct("read"))],
        &none,
        "rev-1",
        T1,
    )
    .unwrap();

    // Restore resolves verified "read" with SignedDirectAccess::Unknown after group removal.
    record_signed_access_level(&mut db, "sub-g", "read", SignedDirectAccess::Unknown).unwrap();
    let _ = db
        .exec(&SqlQuery {
            sql: r#"UPDATE "containers" SET effective_access_level = 'read' WHERE id = 'sub-g'"#
                .to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    assert_eq!(
        direct_access_col(&mut db, "sub-g"),
        Some(tearleads_client::ports::SqlValue::Null)
    );

    // Subsequent ancestor upgrade to "write" must raise sub-g to "write", NEVER back to stale "admin".
    let _ = confirm_container_signed_access(
        &mut db,
        &[("root-f", "write", SignedDirectAccess::Direct("write"))],
        &none,
        "rev-2",
        T2,
    )
    .unwrap();
    assert_eq!(ctr_lvl(&mut db, "sub-g"), "write");
    assert_eq!(find_signed_access(&mut db, "sub-g").unwrap(), Some("write"));
}

#[test]
fn move_then_listing_then_signed_confirmation_propagates_to_grandchild() {
    let mut db = open_db();
    seed_sample_hierarchy(&mut db);
    let none = StringSet::new();

    save_signed_place(&mut db, "sub-g", Some("root-f"), "[]").unwrap();
    save_signed_place(&mut db, "grand-h", Some("sub-g"), "[]").unwrap();
    record_signed_access_level(&mut db, "sub-g", "admin", SignedDirectAccess::Inherited).unwrap();
    record_signed_access_level(&mut db, "grand-h", "admin", SignedDirectAccess::Inherited).unwrap();

    // 1. Move sub-g under orphan-shared: clears sub-g's stored signed level.
    save_signed_place(&mut db, "sub-g", Some("orphan-shared"), "[]").unwrap();
    assert_eq!(find_signed_access(&mut db, "sub-g").unwrap(), None);

    // 2. An unsigned listing sets sub-g to "read" while leaving verified grand-h at "admin".
    let _ = reconcile(&mut db, &[("sub-g", "read")], &none, "rev-list", T1);
    assert_eq!(ctr_lvl(&mut db, "sub-g"), "read");
    assert_eq!(ctr_lvl(&mut db, "grand-h"), "admin");
    assert_eq!(
        find_signed_access(&mut db, "grand-h").unwrap(),
        Some("admin")
    );

    // 3. Signed confirmation confirms sub-g as "read" (same as containers row,
    //    but container_signed_places went NULL -> "read"); must propagate down
    //    to verified inherited grand-h in BOTH tables.
    let outcome = confirm_container_signed_access(
        &mut db,
        &[("sub-g", "read", SignedDirectAccess::Inherited)],
        &none,
        "rev-signed",
        T2,
    )
    .unwrap();
    assert!(
        outcome
            .updated_container_ids
            .contains(&"grand-h".to_owned())
    );
    assert_eq!(ctr_lvl(&mut db, "grand-h"), "read");
    assert_eq!(
        find_signed_access(&mut db, "grand-h").unwrap(),
        Some("read")
    );
}
