//! Edge-case SQLite tests for quarantine, folder-create discard, and slash rejection
//! in `document_typed_places` and `container_signed_places`.

use tearleads_client::ports::StringSet;
use tearleads_client::repos::RepoError;
use tearleads_client::repos::containers::quarantine_containers_discovery_preserving;
use tearleads_client::repos::intent_ops::discard_blocked_local_container_create;
use tearleads_client::repos::tombstone_holds::{
    ContainerDocumentTombstoneHold, save_tombstone_hold,
};
use tearleads_client::repos::typed_places::choose_shown_folders;

use super::*;

/// The note `note-h` with the server's id `doc-h`, linked under the id `linked_by` to the
/// folder `private` and to `shared`, where a listing hides it if `hidden`.
fn note_in_shared(linked_by: &str, hidden: bool) -> NativeSqliteConnection {
    let mut conn = open_with_folders(&[("private", None), ("shared", None)]);
    insert_doc_in(&mut conn, "note-h", &[]);
    let of_server = "UPDATE documents SET document_id='doc-h' WHERE local_id='note-h'";
    let _ = conn
        .exec(&SqlQuery {
            sql: of_server.to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    replace_document_container_links(&mut conn, linked_by, &["private", "shared"], NOW).unwrap();
    let hold = ContainerDocumentTombstoneHold {
        document_id: "doc-h".to_owned(),
        container_id: "shared".to_owned(),
        tombstoned_at: NOW.to_owned(),
        attempts: 0,
        hidden,
        updated_at: NOW.to_owned(),
    };
    save_tombstone_hold(&mut conn, &hold).unwrap();
    conn
}

/// Whether text in `note-h` has to wait before Eve can read it in `shared`.
fn waits_for_eve(conn: &mut NativeSqliteConnection) -> bool {
    let signed = signed_entry("shared", "shared//", &["user:alice", "user:eve"]);
    waits_for_place(conn, DOCS, "note-h", &signed, "alice").unwrap()
}

/// Neither what is typed nor what is dismissed there says that the user agrees with the
/// people of a folder that does not show the note.
#[test]
fn a_folder_that_hides_a_note_is_no_place_that_the_user_saw() {
    type Record = fn(&mut NativeSqliteConnection);
    let records: [Record; 2] = [
        |conn| keep_typed_places(conn, DOCS, "note-h").unwrap(),
        |conn| choose_shown_folders(conn, "note-h").unwrap(),
    ];
    for linked_by in ["doc-h", "note-h"] {
        for record in records {
            for hidden in [true, false] {
                let mut conn = note_in_shared(linked_by, hidden);
                record(&mut conn);
                assert_eq!(waits_for_eve(&mut conn), hidden, "{linked_by}");
            }
        }
    }
}

/// The user has typed for the private folder alone, and now puts the note into the other.
#[test]
fn a_note_that_is_put_into_a_folder_that_hides_it_may_go_there() {
    let mut conn = note_in_shared("doc-h", true);
    keep_typed_places(&mut conn, DOCS, "note-h").unwrap();
    choose_folders(&mut conn, "note-h", &["private"]).unwrap();
    assert!(waits_for_eve(&mut conn));
    choose_folders(&mut conn, "note-h", &["private", "shared"]).unwrap();
    assert!(!waits_for_eve(&mut conn));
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
    let preserved = StringSet::from(["child".to_owned()]);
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

#[test]
fn slash_in_signed_id_cannot_bypass_root_terminated_kept_path() {
    let mut conn = open_with_folders(&[("root", None), ("plans", Some("root"))]);
    insert_doc_in(&mut conn, "note-slash", &["plans"]);
    keep_typed_places(&mut conn, DOCS, "note-slash").unwrap();

    // A spoofed intermediate container ID `"root//"` under `"shared"` yields
    // `"plans/root///shared//"`, which must NOT prefix-match root-terminated `"plans/root//"`.
    let spoofed = signed_entry(
        "plans",
        "plans/root///shared//",
        &["user:alice", "user:eve"],
    );
    assert!(waits_for_place(&mut conn, DOCS, "note-slash", &spoofed, "alice").unwrap());
    for (id, parent) in [("root//", Some("shared")), ("plans", Some("root//"))] {
        assert!(matches!(
            save_signed_place(&mut conn, id, parent, r#"["user:alice"]"#),
            Err(RepoError::InvalidInput(_))
        ));
    }
}

#[test]
fn non_documents_app_kind_tracks_typed_places_and_still_holds_spoofed_paths() {
    use tearleads_client::repos::typed_places::keep_typed_places_for_attachment;

    let mut conn = open_with_folders(&[("root", None), ("plans", Some("root"))]);
    conn.exec(&SqlQuery {
        sql: r#"INSERT INTO "documents" (app_kind, local_id, document_id, access_epoch, effective_access_level, snapshot_end_version, restored_from_backup, updated_at)
                VALUES ('note', 'note-custom', 'note-custom', 1, 'admin', '', 0, ?1)"#
            .to_owned(),
        bindings: vec![SqlValue::Text(NOW.to_owned())],
    })
    .unwrap();
    replace_document_container_links(&mut conn, "note-custom", &["plans"], NOW).unwrap();

    // Both history edits (`keep_typed_places`) and attachments (`keep_typed_places_for_attachment`)
    // must record under `'note'`, allowing honest signed paths while still holding spoofed ones.
    keep_typed_places(&mut conn, "note", "note-custom").unwrap();
    keep_typed_places_for_attachment(&mut conn, "note-custom").unwrap();

    let honest = signed_entry("plans", "plans/root//", &["user:alice", "user:bob"]);
    assert!(!waits_for_place(&mut conn, "note", "note-custom", &honest, "alice").unwrap());

    let spoofed = signed_entry("plans", "plans/shared//", &["user:alice", "user:bob"]);
    assert!(waits_for_place(&mut conn, "note", "note-custom", &spoofed, "alice").unwrap());
}
