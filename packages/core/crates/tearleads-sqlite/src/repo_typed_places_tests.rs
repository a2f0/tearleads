//! SQLite repository unit tests for `document_typed_places` and `container_signed_places`.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort as _};
use tearleads_client::repos::containers::{
    quarantine_containers_discovery_preserving, upsert_container,
};
use tearleads_client::repos::documents::replace_document_container_links;
use tearleads_client::repos::intent_ops::{
    AbandonContainerMoveInput, abandon_container_move_intent_cas,
    discard_blocked_local_container_create, new_container_move_intent,
};
use tearleads_client::repos::intents::{LocalIntentLane, LocalIntentRecord, upsert_local_intent};
use tearleads_client::repos::typed_places::{
    choose_folder_place, choose_folders, clear_held_place, confirm_held_place, forget_typed_places,
    has_held_place, keep_places_of_all_unsent_work, keep_typed_places, save_signed_place,
    waits_for_place, would_wait_for_place,
};

use crate::NativeSqliteConnection;
use crate::repo_containers_tests::{open_migrated_db, sample_container};

const NOW: &str = "2026-04-08T00:00:00.000Z";
const DOCS: &str = "documents";

fn insert_doc_in(conn: &mut NativeSqliteConnection, local_id: &str, folders: &[&str]) {
    conn.exec(&SqlQuery {
        sql: r#"INSERT INTO "documents" (app_kind, local_id, document_id, access_epoch, effective_access_level, snapshot_end_version, restored_from_backup, updated_at)
                VALUES ('documents', ?1, ?1, 1, 'admin', '', 0, ?2)"#
            .to_owned(),
        bindings: vec![
            SqlValue::Text(local_id.to_owned()),
            SqlValue::Text(NOW.to_owned()),
        ],
    })
    .unwrap();
    replace_document_container_links(conn, local_id, folders, NOW).unwrap();
}

fn signed_entry(folder_id: &str, path: &str, readers: &[&str]) -> String {
    json!([[folder_id, path, readers]]).to_string()
}

fn add_signed_places(conn: &mut NativeSqliteConnection, rows: &[(&str, Option<&str>, &str)]) {
    for &(id, parent, readers) in rows {
        save_signed_place(conn, id, parent, readers).unwrap();
    }
}

fn add_folders(conn: &mut NativeSqliteConnection, entries: &[(&str, Option<&str>)]) {
    for &(id, parent) in entries {
        upsert_container(conn, &sample_container(id, parent, "admin", false)).unwrap();
    }
}

#[test]
fn empty_kept_fails_closed_for_other_readers_and_passes_for_author_only() {
    let mut conn = open_migrated_db();
    let shared = signed_entry("plans", "plans/shared//", &["user:alice", "user:bob"]);
    assert!(waits_for_place(&mut conn, DOCS, "note-1", &shared, "alice").unwrap());
    assert!(has_held_place(&mut conn, DOCS, "note-1", "").unwrap());
    // Read-only `would_wait_for_place` must never clear or overwrite a persisted `held_path`.
    let solo = signed_entry("plans", "plans/root//", &["user:alice"]);
    assert!(!would_wait_for_place(&mut conn, DOCS, "note-1", &solo, "alice").unwrap());
    assert!(would_wait_for_place(&mut conn, DOCS, "note-1", &shared, "alice").unwrap());
    assert!(has_held_place(&mut conn, DOCS, "note-1", "").unwrap());

    clear_held_place(&mut conn, DOCS, "note-1").unwrap();
    assert!(!has_held_place(&mut conn, DOCS, "note-1", "").unwrap());
    let leftover = conn
        .exec(&SqlQuery {
            sql: "SELECT 1 FROM document_typed_places WHERE local_id='note-1'".to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    assert!(
        leftover.rows.is_empty(),
        "synthetic path='' row must be deleted"
    );

    assert!(!waits_for_place(&mut conn, DOCS, "note-1", &solo, "alice").unwrap());
}

#[test]
fn parent_cycle_and_depth_limit_fail_closed() {
    let mut conn = open_migrated_db();
    add_folders(
        &mut conn,
        &[("cyc-a", Some("cyc-b")), ("cyc-b", Some("cyc-a"))],
    );
    insert_doc_in(&mut conn, "note-cyc", &["cyc-a"]);
    keep_typed_places(&mut conn, DOCS, "note-cyc").unwrap();

    let signed = signed_entry("cyc-a", "cyc-a/shared//", &["user:alice", "user:eve"]);
    assert!(waits_for_place(&mut conn, DOCS, "note-cyc", &signed, "alice").unwrap());

    // Chain of depth 65 exceeds the 64-step limit and must also fail closed.
    add_folders(&mut conn, &[("d0", None)]);
    for depth in 1..=65 {
        let id = format!("d{depth}");
        let parent = format!("d{}", depth - 1);
        upsert_container(
            &mut conn,
            &sample_container(&id, Some(&parent), "admin", false),
        )
        .unwrap();
    }
    insert_doc_in(&mut conn, "note-deep", &["d65"]);
    keep_typed_places(&mut conn, DOCS, "note-deep").unwrap();
    let deep_signed = signed_entry("d65", "d65/shared//", &["user:alice", "user:eve"]);
    assert!(waits_for_place(&mut conn, DOCS, "note-deep", &deep_signed, "alice").unwrap());
}

#[test]
fn special_characters_in_stored_ids_never_break_waits_for_place() {
    let mut conn = open_migrated_db();
    let weird = r#"bad"id\with\quote"#;
    add_folders(&mut conn, &[(weird, None), ("leaf", Some(weird))]);
    save_signed_place(&mut conn, weird, None, r#"["user:alice","user:bob"]"#).unwrap();
    insert_doc_in(&mut conn, "note-special", &["leaf"]);
    keep_typed_places(&mut conn, DOCS, "note-special").unwrap();

    let other = signed_entry("leaf", "leaf/shared//", &["user:alice", "user:bob"]);
    // Bob was already a signed reader on `weird`, so moving to a subset of known readers passes
    // without JSON parse errors.
    assert!(!waits_for_place(&mut conn, DOCS, "note-special", &other, "alice").unwrap());

    let new_reader = signed_entry("leaf", "leaf/shared//", &["user:alice", "user:eve"]);
    assert!(waits_for_place(&mut conn, DOCS, "note-special", &new_reader, "alice").unwrap());
}

#[test]
fn unlisted_ancestor_and_missing_folder_behave_safely() {
    let mut conn = open_migrated_db();
    // Folder `missing` not in `containers` at all must fail closed (`a.i == a.o` is rejected).
    insert_doc_in(&mut conn, "note-missing", &["missing"]);
    keep_typed_places(&mut conn, DOCS, "note-missing").unwrap();
    let missing_shared = signed_entry("missing", "missing/shared//", &["user:alice", "user:eve"]);
    assert!(waits_for_place(&mut conn, DOCS, "note-missing", &missing_shared, "alice").unwrap());

    // Directly shared folder `plans` listed with unlisted `parent_id = decoy`, but signed under
    // `shared`: prefix does not match, so it holds!
    add_folders(&mut conn, &[("plans", Some("decoy"))]);
    insert_doc_in(&mut conn, "note-unlisted", &["plans"]);
    keep_typed_places(&mut conn, DOCS, "note-unlisted").unwrap();
    let under_shared = signed_entry("plans", "plans/shared//", &["user:alice", "user:eve"]);
    assert!(waits_for_place(&mut conn, DOCS, "note-unlisted", &under_shared, "alice").unwrap());
    // When honestly signed under its listed unlisted parent `decoy` (first-time direct share),
    // it sends without stalling.
    let under_decoy = signed_entry("plans", "plans/decoy//", &["user:alice", "user:owner"]);
    assert!(!waits_for_place(&mut conn, DOCS, "note-unlisted", &under_decoy, "alice").unwrap());

    // Honest directly-granted nested folder: `d -> c -> [unlisted b]`, previously verified.
    add_folders(&mut conn, &[("c", Some("b")), ("d", Some("c"))]);
    add_signed_places(
        &mut conn,
        &[
            ("root", None, r#"["user:owner"]"#),
            ("a", Some("root"), r#"["group:team"]"#),
            ("b", Some("a"), "[]"),
            ("c", Some("b"), r#"["user:dave"]"#),
            ("d", Some("c"), "[]"),
        ],
    );
    insert_doc_in(&mut conn, "note-nested", &["d"]);
    keep_typed_places(&mut conn, DOCS, "note-nested").unwrap();

    let same_nested = signed_entry(
        "d",
        "d/c/b/a/root//",
        &["user:owner", "group:team", "user:dave"],
    );
    assert!(!waits_for_place(&mut conn, DOCS, "note-nested", &same_nested, "dave").unwrap());

    // Moving unlisted ancestor `a` under `corp` adds `user:eve` and MUST hold (the verified
    // `container_signed_places` chain prevented single-`/` prefix bypass!).
    let moved_nested = signed_entry(
        "d",
        "d/c/b/a/corp//",
        &["user:owner", "group:team", "user:dave", "user:eve"],
    );
    assert!(waits_for_place(&mut conn, DOCS, "note-nested", &moved_nested, "dave").unwrap());

    // Moving `c` to another unlisted parent under the same `owner` root adds no new reader, so
    // it passes via `known(r)`.
    let moved_same_owner = signed_entry("d", "d/c/elsewhere/root//", &["user:owner", "user:dave"]);
    assert!(!waits_for_place(&mut conn, DOCS, "note-nested", &moved_same_owner, "dave").unwrap());
}

#[test]
fn known_reader_subset_passes_and_new_reader_holds() {
    let mut conn = open_migrated_db();
    add_folders(&mut conn, &[("root", None), ("plans", Some("root"))]);
    add_signed_places(
        &mut conn,
        &[
            ("root", None, r#"["user:alice","user:bob"]"#),
            ("plans", Some("root"), r#"["group:team"]"#),
        ],
    );
    insert_doc_in(&mut conn, "note-known", &["plans"]);
    keep_typed_places(&mut conn, DOCS, "note-known").unwrap();

    let subset = signed_entry(
        "plans",
        "plans/other//",
        &["user:alice", "user:bob", "group:team"],
    );
    assert!(!waits_for_place(&mut conn, DOCS, "note-known", &subset, "alice").unwrap());

    let extra = signed_entry("plans", "plans/other//", &["user:alice", "user:carol"]);
    assert!(waits_for_place(&mut conn, DOCS, "note-known", &extra, "alice").unwrap());
}

#[test]
fn choose_folders_choose_folder_place_and_partial_confirm_behave_accurately() {
    let mut conn = open_migrated_db();
    add_folders(
        &mut conn,
        &[
            ("root", None),
            ("shared", None),
            ("f1", Some("root")),
            ("f2", Some("root")),
            ("sub", Some("f1")),
        ],
    );
    insert_doc_in(&mut conn, "note-multi", &["sub"]);
    keep_typed_places(&mut conn, DOCS, "note-multi").unwrap();

    // User links note into `f2` too while keeping `sub`.
    choose_folders(&mut conn, "note-multi", &["sub", "f2"]).unwrap();

    // Both `sub` and `f2` are actually signed under `shared` with `user:bob`.
    let both_shared = json!([
        ["sub", "sub/f1/shared//", ["user:alice", "user:bob"]],
        ["f2", "f2/shared//", ["user:alice", "user:bob"]]
    ])
    .to_string();
    assert!(waits_for_place(&mut conn, DOCS, "note-multi", &both_shared, "alice").unwrap());

    // Wrong path must not confirm.
    assert!(!confirm_held_place(&mut conn, DOCS, "note-multi", "sub/f1/wrong//").unwrap());
    // Confirming only `sub` leaves `f2` still held!
    assert!(confirm_held_place(&mut conn, DOCS, "note-multi", "sub/f1/shared//").unwrap());
    assert!(has_held_place(&mut conn, DOCS, "note-multi", "").unwrap());
    // Confirming `f2` clears the remaining hold and allows sending.
    assert!(confirm_held_place(&mut conn, DOCS, "note-multi", "f2/shared//").unwrap());
    assert!(!has_held_place(&mut conn, DOCS, "note-multi", "").unwrap());
    assert!(!waits_for_place(&mut conn, DOCS, "note-multi", &both_shared, "alice").unwrap());

    // `choose_folder_place` updates paths below a user-moved folder; cycle fails closed.
    forget_typed_places(&mut conn, DOCS, "note-multi").unwrap();
    replace_document_container_links(&mut conn, "note-multi", &["sub"], NOW).unwrap();
    keep_typed_places(&mut conn, DOCS, "note-multi").unwrap();
    upsert_container(
        &mut conn,
        &sample_container("f1", Some("shared"), "admin", false),
    )
    .unwrap();
    choose_folder_place(&mut conn, "f1").unwrap();
    let moved_sub = signed_entry("sub", "sub/f1/shared//", &["user:alice", "user:bob"]);
    assert!(!waits_for_place(&mut conn, DOCS, "note-multi", &moved_sub, "alice").unwrap());

    // If `f1` is placed in a cycle, `choose_folder_place` clears `path` so it fails closed.
    upsert_container(
        &mut conn,
        &sample_container("f1", Some("sub"), "admin", false),
    )
    .unwrap();
    choose_folder_place(&mut conn, "f1").unwrap();
    assert!(waits_for_place(&mut conn, DOCS, "note-multi", &moved_sub, "alice").unwrap());
}

#[test]
fn abandon_container_move_advances_typed_places_only_when_user_chose_place() {
    for user_chose_place in [false, true] {
        let mut conn = open_migrated_db();
        add_folders(
            &mut conn,
            &[("root", None), ("shared", None), ("plans", Some("root"))],
        );
        insert_doc_in(&mut conn, "note-abandon", &["plans"]);
        keep_typed_places(&mut conn, DOCS, "note-abandon").unwrap();

        let mv = new_container_move_intent(
            "mv-1".to_owned(),
            "plans",
            "shared",
            "root".to_owned(),
            false,
            NOW.to_owned(),
            NOW,
        );
        upsert_local_intent(&mut conn, &mv).unwrap();

        let abandoned = abandon_container_move_intent_cas(
            &mut conn,
            &AbandonContainerMoveInput {
                container_id: "plans",
                expected_id: Some("mv-1"),
                expected_updated_at: Some(NOW),
                previous_parent_id: "shared",
                notice: None,
                user_chose_place,
                now_iso: NOW,
            },
        )
        .unwrap();
        assert!(abandoned);

        let signed_shared = signed_entry("plans", "plans/shared//", &["user:alice", "user:bob"]);
        assert_eq!(
            waits_for_place(&mut conn, DOCS, "note-abandon", &signed_shared, "alice").unwrap(),
            !user_chose_place,
            "user_chose_place={user_chose_place}"
        );
    }
}

#[test]
fn legacy_placement_intent_without_local_id_is_tracked_as_unsent_work() {
    let mut conn = open_migrated_db();
    add_folders(
        &mut conn,
        &[("root", None), ("shared", None), ("plans", Some("root"))],
    );
    insert_doc_in(&mut conn, "note-legacy", &["plans"]);
    conn.exec(&SqlQuery {
        sql: r#"UPDATE "documents" SET document_id = 'srv-note-legacy' WHERE local_id = 'note-legacy'"#.to_owned(),
        bindings: Vec::new(),
    })
    .unwrap();
    upsert_local_intent(
        &mut conn,
        &LocalIntentRecord {
            lane: LocalIntentLane::DocumentPlacement,
            intent_type: "document.move".to_owned(),
            local_id: None,
            ..new_container_move_intent(
                "intent-legacy".to_owned(),
                "srv-note-legacy",
                "plans",
                "root".to_owned(),
                false,
                NOW.to_owned(),
                NOW,
            )
        },
    )
    .unwrap();

    // `keep_places_of_all_unsent_work` must capture the legacy intent via `subject_id` -> `local_id`.
    keep_places_of_all_unsent_work(&mut conn).unwrap();
    let signed_priv = signed_entry("plans", "plans/root//", &["user:alice", "user:bob"]);
    assert!(!waits_for_place(&mut conn, DOCS, "note-legacy", &signed_priv, "alice").unwrap());

    // Even if `plans` is now listed under `shared`, `keep_typed_places` (`DEL_TYPED_PARTS`)
    // must preserve the original `plans/root//` because the legacy placement intent is still unsent!
    upsert_container(
        &mut conn,
        &sample_container("plans", Some("shared"), "admin", false),
    )
    .unwrap();
    keep_typed_places(&mut conn, DOCS, "note-legacy").unwrap();
    let signed_shared = signed_entry("plans", "plans/shared//", &["user:alice", "user:bob"]);
    assert!(waits_for_place(&mut conn, DOCS, "note-legacy", &signed_shared, "alice").unwrap());
}

fn open_with_folders(entries: &[(&str, Option<&str>)]) -> NativeSqliteConnection {
    let mut conn = open_migrated_db();
    add_folders(&mut conn, entries);
    conn
}

#[test]
fn unsigned_discovery_quarantine_preserves_signed_places_for_remaining_children() {
    let mut conn = open_with_folders(&[
        ("priv", None),
        ("mid", Some("priv")),
        ("child", Some("mid")),
    ]);
    add_signed_places(
        &mut conn,
        &[
            ("priv", None, r#"["user:alice"]"#),
            ("mid", Some("priv"), "[]"),
            ("child", Some("mid"), "[]"),
        ],
    );
    insert_doc_in(&mut conn, "note-q", &["child"]);

    // Unsigned tombstone quarantines `mid` while preserving `child`. `mid` must stay in
    // `container_signed_places` so `child` records `child/mid/priv//` rather than an open
    // `child/mid/` prefix that would match `child/mid/shared//`.
    let preserved = tearleads_client::ports::StringSet::from(["child".to_owned()]);
    let _ =
        quarantine_containers_discovery_preserving(&mut conn, &[("mid", NOW)], &preserved).unwrap();
    keep_typed_places(&mut conn, DOCS, "note-q").unwrap();
    let moved_shared = signed_entry("child", "child/mid/shared//", &["user:alice", "user:bob"]);
    assert!(waits_for_place(&mut conn, DOCS, "note-q", &moved_shared, "alice").unwrap());
}

#[test]
fn held_local_folder_create_can_be_discarded_and_moved_out_of_empty_path() {
    let mut conn = open_with_folders(&[("root", None), ("sub", Some("root"))]);
    // Put a synthetic empty-path held row on `sub`'s container-metadata entry (e.g. after cycle).
    let held_shared = signed_entry("sub", "sub/plans/shared//", &["user:alice", "user:bob"]);
    assert!(
        waits_for_place(
            &mut conn,
            "container-metadata",
            "sub",
            &held_shared,
            "alice"
        )
        .unwrap()
    );
    assert!(has_held_place(&mut conn, "container-metadata", "sub", "").unwrap());

    // Major #2: moving `sub` under `root` must clear its stale `held_path` and rebuild `path`.
    choose_folder_place(&mut conn, "sub").unwrap();
    assert!(!has_held_place(&mut conn, "container-metadata", "sub", "").unwrap());
    let under_root = signed_entry("sub", "sub/root//", &["user:alice", "user:bob"]);
    assert!(
        !waits_for_place(&mut conn, "container-metadata", "sub", &under_root, "alice").unwrap()
    );

    // Major #1: a local-only folder held ONLY via `document_typed_places.held_path` must be
    // discardable via `discard_blocked_local_container_create`, cleaning up `document_typed_places`.
    let mut local_ctr = sample_container("new-dir", Some("root"), "admin", false);
    local_ctr.server_created_at = None;
    local_ctr.metadata_document_id = None;
    upsert_container(&mut conn, &local_ctr).unwrap();
    upsert_local_intent(
        &mut conn,
        &LocalIntentRecord {
            lane: LocalIntentLane::ContainerCreate,
            intent_type: "container.create".to_owned(),
            local_id: None,
            source_container_id: None,
            ..new_container_move_intent(
                "create-1".to_owned(),
                "new-dir",
                "root",
                String::new(),
                false,
                NOW.to_owned(),
                NOW,
            )
        },
    )
    .unwrap();
    let held_create = signed_entry(
        "new-dir",
        "new-dir/plans/shared//",
        &["user:alice", "user:bob"],
    );
    assert!(
        waits_for_place(
            &mut conn,
            "container-metadata",
            "new-dir",
            &held_create,
            "alice"
        )
        .unwrap()
    );
    assert!(discard_blocked_local_container_create(&mut conn, "new-dir").unwrap());
    assert!(!has_held_place(&mut conn, "container-metadata", "new-dir", "").unwrap());
}
