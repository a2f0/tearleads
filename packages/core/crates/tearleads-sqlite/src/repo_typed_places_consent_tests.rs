//! SQLite repository tests for Recovery sentinel recording (`RecordRecoveryPlace`, #4314)
//! and consent narrowing across queued edits (`NarrowOnLaterEdit`).

use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, append_history_updates,
    append_reemitted_history_updates,
};
use tearleads_client::repos::tombstone_holds::{
    ContainerDocumentTombstoneHold, delete_tombstone_hold, save_tombstone_hold,
};
use tearleads_client::repos::typed_places::recheck_places_in;

use super::*;

fn push_edit(conn: &mut NativeSqliteConnection, local_id: &str, update_id: &str, reemit: bool) {
    let (prefix, state) = if reemit {
        (
            "outbox",
            HistoryUpdateState::Outbox {
                update_id: update_id.to_owned(),
                partial: None,
                rekey_count: 0,
            },
        )
    } else {
        (
            "local",
            HistoryUpdateState::QueuedLocal {
                update_id: update_id.to_owned(),
                partial: None,
                rekey_count: 0,
            },
        )
    };
    let row = DocumentHistoryUpdate {
        id: format!("{prefix}:{update_id}"),
        app_kind: DOCS.to_owned(),
        local_id: local_id.to_owned(),
        update_data: "AQ==".to_owned(),
        created_at: NOW.to_owned(),
        state,
    };
    if reemit {
        append_reemitted_history_updates(conn, &[row]).unwrap();
    } else {
        append_history_updates(conn, &[row]).unwrap();
    }
}

fn queue_edit(conn: &mut NativeSqliteConnection, local_id: &str, update_id: &str) {
    push_edit(conn, local_id, update_id, false);
}

fn set_hidden(conn: &mut NativeSqliteConnection, doc_id: &str, container_id: &str, hidden: bool) {
    if hidden {
        save_tombstone_hold(
            conn,
            &ContainerDocumentTombstoneHold {
                document_id: doc_id.to_owned(),
                container_id: container_id.to_owned(),
                tombstoned_at: NOW.to_owned(),
                attempts: 0,
                hidden: true,
                updated_at: NOW.to_owned(),
            },
        )
        .unwrap();
    } else {
        delete_tombstone_hold(conn, doc_id, container_id).unwrap();
    }
}

fn typed_paths(conn: &mut NativeSqliteConnection, local_id: &str) -> Vec<(String, String)> {
    let res = conn
        .exec(&SqlQuery {
            sql: "SELECT container_id, path FROM document_typed_places WHERE app_kind='documents' AND local_id=?1 ORDER BY container_id".to_owned(),
            bindings: vec![SqlValue::Text(local_id.to_owned())],
        })
        .unwrap();
    res.rows
        .iter()
        .map(|row| {
            let cid = match row.columns.get("container_id") {
                Some(SqlValue::Text(s)) => Some(s.clone()),
                _ => None,
            }
            .expect("container_id text");
            let path = match row.columns.get("path") {
                Some(SqlValue::Text(s)) => Some(s.clone()),
                _ => None,
            }
            .expect("path text");
            (cid, path)
        })
        .collect()
}

/// #4314 (`RecordRecoveryPlace` + `KeepRecoverySentinelOnRecheck` + `AuthorOnlyNeverHeld`):
/// Typing `e1` while hidden in Recovery must persist the author-only sentinel `('', '/')`
/// so that rechecks preserve it and a later lying listing into `shared` + edit `e2` never
/// consents to `shared` for `e1`.
#[test]
fn recovery_edit_records_sentinel_survives_recheck_and_blocks_later_shared_edit() {
    let mut conn = open_with_folders(&[("private", None), ("shared", None)]);
    insert_doc_in(&mut conn, "note-rec", &["shared"]);
    set_hidden(&mut conn, "note-rec", "shared", true);

    // Edit `e1` typed while hidden in Recovery.
    queue_edit(&mut conn, "note-rec", "u1");
    assert_eq!(
        typed_paths(&mut conn, "note-rec"),
        vec![(String::new(), "/".to_owned())]
    );

    // Author-only sends never wait; non-author reader holds.
    let solo = signed_entry("private", "private//", &["user:alice"]);
    let shared = signed_entry("shared", "shared//", &["user:alice", "user:bob"]);
    assert!(!would_wait_for_place(&mut conn, DOCS, "note-rec", &solo, "alice").unwrap());
    assert!(waits_for_place(&mut conn, DOCS, "note-rec", &shared, "alice").unwrap());
    assert!(has_held_place(&mut conn, DOCS, "note-rec", "").unwrap());

    // Listing recheck clears the synthetic held row while keeping the `('', '/')` sentinel.
    assert!(recheck_places_in(&mut conn, "shared").unwrap());
    assert!(!has_held_place(&mut conn, DOCS, "note-rec", "").unwrap());
    assert_eq!(
        typed_paths(&mut conn, "note-rec"),
        vec![(String::new(), "/".to_owned())]
    );

    // Lying listing unhides `shared` and user types `e2` while `e1` is still unsent.
    set_hidden(&mut conn, "note-rec", "shared", false);
    queue_edit(&mut conn, "note-rec", "u2");

    // `e1 + e2` MUST still hold for Bob (fails without `RecordRecoveryPlace`!) while still
    // passing for author-only.
    assert!(!would_wait_for_place(&mut conn, DOCS, "note-rec", &solo, "alice").unwrap());
    assert!(waits_for_place(&mut conn, DOCS, "note-rec", &shared, "alice").unwrap());

    // Explicit confirmation promotes `shared//` and drops the Recovery sentinel.
    assert!(confirm_held_place(&mut conn, DOCS, "note-rec", "shared//").unwrap());
    assert_eq!(
        typed_paths(&mut conn, "note-rec"),
        vec![("shared".to_owned(), "shared//".to_owned())]
    );
    assert!(!waits_for_place(&mut conn, DOCS, "note-rec", &shared, "alice").unwrap());
}

/// `keep_places_of_all_unsent_work` also records the Recovery sentinel for unsent work
/// currently shown nowhere, preventing later shared edits from bypassing consent.
#[test]
fn keep_places_of_all_unsent_work_records_recovery_sentinel_for_orphaned_unsent_note() {
    let mut conn = open_with_folders(&[("shared", None)]);
    insert_doc_in(&mut conn, "note-orphan", &[]);
    // Insert a queued update directly (simulating pre-upgrade / restored unsent work).
    conn.exec(&SqlQuery {
        sql: r#"INSERT INTO "document_history_updates"
                (id, app_kind, local_id, update_data, origin, created_at, update_id, rekey_count)
                VALUES ('local:u0', 'documents', 'note-orphan', 'AQ==', 'local', ?1, 'u0', 0)"#
            .to_owned(),
        bindings: vec![SqlValue::Text(NOW.to_owned())],
    })
    .unwrap();

    keep_places_of_all_unsent_work(&mut conn).unwrap();
    assert_eq!(
        typed_paths(&mut conn, "note-orphan"),
        vec![(String::new(), "/".to_owned())]
    );

    // Lying listing now puts the note in `shared` and user types `e2`.
    replace_document_container_links(&mut conn, "note-orphan", &["shared"], NOW).unwrap();
    queue_edit(&mut conn, "note-orphan", "u1");
    let shared = signed_entry("shared", "shared//", &["user:alice", "user:bob"]);
    assert!(waits_for_place(&mut conn, DOCS, "note-orphan", &shared, "alice").unwrap());
}

/// `NarrowOnLaterEdit`: typing `e2` after a lying listing hides the note into Recovery or
/// moves its listing to a narrower or disjoint folder narrows consent so neither edit leaks.
#[test]
fn later_edit_narrows_consent_for_recovery_private_and_disjoint_folders() {
    let shared_a = signed_entry("sharedA", "sharedA//", &["user:alice", "user:bob"]);
    let shared_b = signed_entry("sharedB", "sharedB//", &["user:alice", "user:carol"]);
    let private_solo = signed_entry("private", "private//", &["user:alice"]);

    // Case 1: `e1` in `sharedA`, hidden into Recovery, then `e2` -> holds for `sharedA`.
    {
        let mut conn = open_with_folders(&[("sharedA", None)]);
        insert_doc_in(&mut conn, "n-rec", &["sharedA"]);
        queue_edit(&mut conn, "n-rec", "u1");
        assert!(!would_wait_for_place(&mut conn, DOCS, "n-rec", &shared_a, "alice").unwrap());

        set_hidden(&mut conn, "n-rec", "sharedA", true);
        queue_edit(&mut conn, "n-rec", "u2");
        assert!(waits_for_place(&mut conn, DOCS, "n-rec", &shared_a, "alice").unwrap());
        assert!(!would_wait_for_place(&mut conn, DOCS, "n-rec", &private_solo, "alice").unwrap());
    }

    // Case 2: `e1` in `sharedA`, lying listing shows `private`, then `e2` -> holds for `sharedA`,
    // passes for author-only `private`.
    {
        let mut conn = open_with_folders(&[("sharedA", None), ("private", None)]);
        insert_doc_in(&mut conn, "n-priv", &["sharedA"]);
        queue_edit(&mut conn, "n-priv", "u1");

        replace_document_container_links(&mut conn, "n-priv", &["private"], NOW).unwrap();
        queue_edit(&mut conn, "n-priv", "u2");
        assert!(waits_for_place(&mut conn, DOCS, "n-priv", &shared_a, "alice").unwrap());
        assert!(!would_wait_for_place(&mut conn, DOCS, "n-priv", &private_solo, "alice").unwrap());
    }

    // Case 3: `e1` in `sharedA`, lying listing shows disjoint `sharedB`, then `e2` -> holds for
    // BOTH `sharedA` and `sharedB`!
    {
        let mut conn = open_with_folders(&[("sharedA", None), ("sharedB", None)]);
        insert_doc_in(&mut conn, "n-disjoint", &["sharedA"]);
        queue_edit(&mut conn, "n-disjoint", "u1");

        replace_document_container_links(&mut conn, "n-disjoint", &["sharedB"], NOW).unwrap();
        queue_edit(&mut conn, "n-disjoint", "u2");
        assert!(waits_for_place(&mut conn, DOCS, "n-disjoint", &shared_a, "alice").unwrap());
        assert!(waits_for_place(&mut conn, DOCS, "n-disjoint", &shared_b, "alice").unwrap());
        assert!(
            !would_wait_for_place(&mut conn, DOCS, "n-disjoint", &private_solo, "alice").unwrap()
        );
    }

    // Case 4 (`PreserveFirstTypedPlace`): `e1` in `private`, lying listing shows `sharedA`,
    // then `e2` -> still holds for `sharedA`, passes for author-only `private`.
    {
        let mut conn = open_with_folders(&[("sharedA", None), ("private", None)]);
        insert_doc_in(&mut conn, "n-widen", &["private"]);
        queue_edit(&mut conn, "n-widen", "u1");

        replace_document_container_links(&mut conn, "n-widen", &["sharedA"], NOW).unwrap();
        queue_edit(&mut conn, "n-widen", "u2");
        assert!(waits_for_place(&mut conn, DOCS, "n-widen", &shared_a, "alice").unwrap());
        assert!(!would_wait_for_place(&mut conn, DOCS, "n-widen", &private_solo, "alice").unwrap());
    }
}

/// Multi-folder partial narrowing drops only the hidden folder while preserving still-shown
/// folders, and narrowing an already-held row keeps its `held_path` prompt intact.
#[test]
fn multi_folder_narrowing_and_open_hold_prompt_preservation() {
    let mut conn = open_with_folders(&[
        ("root", None),
        ("shared", None),
        ("teamA", None),
        ("teamB", None),
        ("plans", Some("root")),
    ]);

    // Multi-folder: `e1` typed in both `teamA` and `teamB`; hiding `teamB` before `e2` keeps
    // `teamA` (no false hold for Dave) while holding `teamB` (for Bob).
    insert_doc_in(&mut conn, "n-multi", &["teamA", "teamB"]);
    queue_edit(&mut conn, "n-multi", "u1");
    set_hidden(&mut conn, "n-multi", "teamB", true);
    queue_edit(&mut conn, "n-multi", "u2");

    let team_a = signed_entry("teamA", "teamA//", &["user:alice", "user:dave"]);
    let team_b = signed_entry("teamB", "teamB//", &["user:alice", "user:bob"]);
    assert!(!would_wait_for_place(&mut conn, DOCS, "n-multi", &team_a, "alice").unwrap());
    assert!(waits_for_place(&mut conn, DOCS, "n-multi", &team_b, "alice").unwrap());

    // Open hold prompt preservation: `e1` typed in `plans/root//`, held on `plans/shared//`,
    // then hidden into Recovery and `e2` typed. The hold prompt must stay intact and survive
    // confirm, while a recheck leaves the Recovery sentinel behind.
    insert_doc_in(&mut conn, "n-prompt", &["plans"]);
    queue_edit(&mut conn, "n-prompt", "p1");
    let plans_shared = signed_entry("plans", "plans/shared//", &["user:alice", "user:bob"]);
    assert!(waits_for_place(&mut conn, DOCS, "n-prompt", &plans_shared, "alice").unwrap());

    set_hidden(&mut conn, "n-prompt", "plans", true);
    queue_edit(&mut conn, "n-prompt", "p2");
    assert!(has_held_place(&mut conn, DOCS, "n-prompt", "").unwrap());
    assert!(recheck_places_in(&mut conn, "shared").unwrap());
    assert_eq!(
        typed_paths(&mut conn, "n-prompt"),
        vec![(String::new(), "/".to_owned())]
    );
    assert!(waits_for_place(&mut conn, DOCS, "n-prompt", &plans_shared, "alice").unwrap());
    assert!(confirm_held_place(&mut conn, DOCS, "n-prompt", "plans/shared//").unwrap());

    // Confirming while still shown in a lying folder (`private` / Recovery) then typing `e3`
    // before `e1` sends must narrow again and re-hold `plans/shared//` for `e3`.
    queue_edit(&mut conn, "n-prompt", "p3");
    assert!(waits_for_place(&mut conn, DOCS, "n-prompt", &plans_shared, "alice").unwrap());
}

/// Unlinking a note from all folders via `choose_folders(..., &[])` records the Recovery
/// sentinel, and `choose_folder_place` clears a container-metadata Recovery sentinel when the
/// user explicitly moves the folder into a valid parent.
#[test]
fn choose_folders_empty_and_choose_folder_place_from_sentinel() {
    let mut conn = open_with_folders(&[("root", None), ("shared", None), ("sub", Some("root"))]);
    insert_doc_in(&mut conn, "n-unlink", &["shared"]);
    queue_edit(&mut conn, "n-unlink", "u1");
    choose_folders(&mut conn, "n-unlink", &[]).unwrap();
    assert_eq!(
        typed_paths(&mut conn, "n-unlink"),
        vec![(String::new(), "/".to_owned())]
    );
    replace_document_container_links(&mut conn, "n-unlink", &["shared"], NOW).unwrap();
    queue_edit(&mut conn, "n-unlink", "u2");
    let shared = signed_entry("shared", "shared//", &["user:alice", "user:bob"]);
    assert!(waits_for_place(&mut conn, DOCS, "n-unlink", &shared, "alice").unwrap());

    // Container metadata starting in a cycle gets Recovery sentinel `('', '/')`, then recovers
    // once the user moves `sub` under `root` via `choose_folder_place`.
    upsert_container(
        &mut conn,
        &sample_container("sub", Some("sub"), "admin", false),
    )
    .unwrap();
    keep_typed_places(&mut conn, "container-metadata", "sub").unwrap();
    let sub_root = signed_entry("sub", "sub/root//", &["user:alice", "user:bob"]);
    assert!(waits_for_place(&mut conn, "container-metadata", "sub", &sub_root, "alice").unwrap());

    upsert_container(
        &mut conn,
        &sample_container("sub", Some("root"), "admin", false),
    )
    .unwrap();
    choose_folder_place(&mut conn, "sub").unwrap();
    assert!(!waits_for_place(&mut conn, "container-metadata", "sub", &sub_root, "alice").unwrap());
}

/// An open kept prefix (`plans/decoy/`) recorded while `decoy` was unlisted must refine to
/// `plans/decoy//` (or `plans/decoy/root//`) when `decoy`'s verified ancestry is saved in
/// `container_signed_places`, without false holds on later edits — while an unsigned lying
/// listing adding `decoy -> shared` into `containers` must NOT refine or poison `known(r)`.
#[test]
fn open_prefix_refines_on_verified_ancestors_and_rejects_unsigned_listing_extension() {
    let mut conn = open_with_folders(&[
        ("plans", Some("decoy")),
        ("plans2", Some("mid")),
        ("plans3", Some("decoy3")),
    ]);

    // 1. Single-hop unlisted root: `plans -> decoy` verified via `save_signed_place`.
    insert_doc_in(&mut conn, "n-open", &["plans"]);
    queue_edit(&mut conn, "n-open", "o1");
    assert_eq!(
        typed_paths(&mut conn, "n-open"),
        vec![("plans".to_owned(), "plans/decoy/".to_owned())]
    );
    add_signed_places(
        &mut conn,
        &[
            ("decoy", None, r#"["user:alice","user:bob"]"#),
            ("plans", Some("decoy"), "[]"),
        ],
    );
    queue_edit(&mut conn, "n-open", "o2");
    assert_eq!(
        typed_paths(&mut conn, "n-open"),
        vec![("plans".to_owned(), "plans/decoy//".to_owned())]
    );
    let verified = signed_entry("plans", "plans/decoy//", &["user:alice", "user:bob"]);
    let moved_shared = signed_entry("plans", "plans/shared//", &["user:alice", "user:eve"]);
    assert!(!waits_for_place(&mut conn, DOCS, "n-open", &verified, "alice").unwrap());
    assert!(waits_for_place(&mut conn, DOCS, "n-open", &moved_shared, "alice").unwrap());

    // 2. Multi-hop verified unlisted ancestors: `plans2 -> mid -> root`.
    insert_doc_in(&mut conn, "n-open2", &["plans2"]);
    queue_edit(&mut conn, "n-open2", "m1");
    add_signed_places(
        &mut conn,
        &[
            ("root", None, r#"["user:alice","user:bob"]"#),
            ("mid", Some("root"), "[]"),
            ("plans2", Some("mid"), "[]"),
        ],
    );
    queue_edit(&mut conn, "n-open2", "m2");
    assert_eq!(
        typed_paths(&mut conn, "n-open2"),
        vec![("plans2".to_owned(), "plans2/mid/root//".to_owned())]
    );
    let nested_ok = signed_entry("plans2", "plans2/mid/root//", &["user:alice", "user:bob"]);
    let nested_spoof = signed_entry(
        "plans2",
        "plans2/mid/shared//",
        &["user:alice", "user:bob", "user:eve"],
    );
    assert!(!waits_for_place(&mut conn, DOCS, "n-open2", &nested_ok, "alice").unwrap());
    assert!(waits_for_place(&mut conn, DOCS, "n-open2", &nested_spoof, "alice").unwrap());

    // 3. Unsigned lying listing inserting `decoy3 -> shared` into `containers` (with `shared`
    // verified with Eve) must NOT refine `plans3/decoy3/` or poison `known(r)`.
    add_signed_places(
        &mut conn,
        &[("shared", None, r#"["user:alice","user:eve"]"#)],
    );
    insert_doc_in(&mut conn, "n-open3", &["plans3"]);
    queue_edit(&mut conn, "n-open3", "x1");
    add_folders(&mut conn, &[("decoy3", Some("shared"))]);
    queue_edit(&mut conn, "n-open3", "x2");
    assert_eq!(
        typed_paths(&mut conn, "n-open3"),
        vec![(String::new(), "/".to_owned())]
    );
    let evil_other = signed_entry("plans3", "plans3/evil//", &["user:alice", "user:eve"]);
    assert!(waits_for_place(&mut conn, DOCS, "n-open3", &evil_other, "alice").unwrap());
}

/// Sync recovery re-emission (`append_reemitted_history_updates` -> `preserve_typed_places`)
/// must preserve existing typed places without narrowing or widening, whereas a subsequent
/// real user edit (`append_history_updates`) still narrows consent against what is shown now.
#[test]
fn reemitted_history_updates_preserve_existing_place_without_narrowing_or_widening() {
    let mut conn = open_with_folders(&[("sharedA", None)]);
    let shared_a = signed_entry("sharedA", "sharedA//", &["user:alice", "user:bob"]);

    // 1. Edit in `sharedA`, then hide `sharedA` and re-emit via sync recovery: `sharedA//` stays.
    insert_doc_in(&mut conn, "n-reemit", &["sharedA"]);
    queue_edit(&mut conn, "n-reemit", "r1");
    set_hidden(&mut conn, "n-reemit", "sharedA", true);
    push_edit(&mut conn, "n-reemit", "r2", true);
    assert_eq!(
        typed_paths(&mut conn, "n-reemit"),
        vec![("sharedA".to_owned(), "sharedA//".to_owned())]
    );
    assert!(!would_wait_for_place(&mut conn, DOCS, "n-reemit", &shared_a, "alice").unwrap());

    // A subsequent real user edit while still hidden narrows to the Recovery sentinel.
    queue_edit(&mut conn, "n-reemit", "r3");
    assert_eq!(
        typed_paths(&mut conn, "n-reemit"),
        vec![(String::new(), "/".to_owned())]
    );
    assert!(waits_for_place(&mut conn, DOCS, "n-reemit", &shared_a, "alice").unwrap());

    // 2. Re-emitting a Recovery edit after `sharedA` is unhidden must never widen past `('', '/')`.
    set_hidden(&mut conn, "n-reemit", "sharedA", false);
    push_edit(&mut conn, "n-reemit", "r4", true);
    assert!(waits_for_place(&mut conn, DOCS, "n-reemit", &shared_a, "alice").unwrap());
}
