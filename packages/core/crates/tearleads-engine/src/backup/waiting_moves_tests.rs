//! What a restore does with the moves and links that wait in the file.
#![allow(clippy::unwrap_used)]

use tearleads_client::repos::containers::{get_container, list_all_containers};
use tearleads_client::repos::documents::{
    get_document_projection, list_document_container_links, replace_document_container_links,
    upsert_document_projection,
};
use tearleads_client::repos::intents::{LocalIntentLane, list_all_local_intents};
use tearleads_client::repos::typed_places::save_signed_place;
use tearleads_sqlite::NativeSqliteConnection;

use super::super::database::exec_plain;
use super::super::prepared_file::PreparedFile;
use crate::editing::document_relink_intent::mark_parked_placement_reconciled;
use crate::editing::{
    CreateChildContainerInput, DOCUMENTS_APP_KIND, RelinkDocumentInput, cancel_container_move,
    create_child_container, move_container, relink_document,
};
use crate::test_support::{
    TempTestDir, TestRng, note_projection, open_chacha_db, seed_container, seed_document_stub,
};

const NOW: &str = "2026-06-15T10:20:30.000Z";

/// A device that has read the folders and the note of the server.
pub(in crate::backup) fn open_device(dir: &TempTestDir, name: &str) -> NativeSqliteConnection {
    let mut db = open_chacha_db(dir, name, 0x71);
    seed_container(&mut db, "root", "org-1", None, true);
    for id in ["private", "shared", "other"] {
        seed_container(&mut db, id, "org-1", Some("root"), true);
    }
    seed_document_stub(&mut db, DOCUMENTS_APP_KIND, "note", "doc-note");
    let shown = note_projection("note", "doc-note", "private", NOW);
    upsert_document_projection(&mut db, &shown, "", None).unwrap();
    replace_document_container_links(&mut db, "doc-note", &["private"], NOW).unwrap();
    db
}

pub(in crate::backup) fn move_folder(db: &mut NativeSqliteConnection, id: &str, target: &str) {
    // The IDs of two moves have to differ.
    let seed = id.bytes().fold(7_u8, u8::wrapping_add);
    let moved = move_container(db, &mut TestRng(seed), id, target, NOW).unwrap();
    assert!(moved.intent_enqueued);
}

/// A device with a folder "inner" in "private".
fn open_device_with_inner(dir: &TempTestDir) -> NativeSqliteConnection {
    let mut db = open_device(dir, "device.db");
    seed_container(&mut db, "inner", "org-1", Some("private"), true);
    db
}

/// Has every move that waits say something else.
fn rewrite_moves(db: &mut NativeSqliteConnection, claim: &str) {
    let _ = exec_plain(db, &format!("UPDATE local_intents SET {claim}")).unwrap();
}

/// Puts the note into "shared", and leaves it in `source` as well if there is none.
fn put_note_into_shared(db: &mut NativeSqliteConnection, source: Option<&str>) {
    let linked = relink_document(
        db,
        &mut TestRng(8),
        &RelinkDocumentInput {
            local_id: Some("note"),
            document_id: None,
            target_container_id: Some("shared"),
            source_container_id: source,
            add_container_ids: &[],
            remove_container_ids: &[],
            replace_linked_containers: false,
            now_iso: NOW,
        },
    )
    .unwrap();
    assert!(linked.intent_enqueued);
}

fn parent_of(db: &mut NativeSqliteConnection, id: &str) -> Option<String> {
    get_container(db, id).unwrap().unwrap().parent_id
}

fn waiting(db: &mut NativeSqliteConnection) -> Vec<LocalIntentLane> {
    let all = list_all_local_intents(db, usize::MAX).unwrap();
    all.into_iter().map(|intent| intent.lane).collect()
}

fn restore(file: &PreparedFile, device: &mut NativeSqliteConnection) -> usize {
    file.restore(device).unwrap().dropped_move_count
}

#[test]
fn a_folder_goes_back_to_where_this_device_has_verified_it() {
    let dir = TempTestDir::new("backup-moved-folder");
    let mut elsewhere = open_device(&dir, "elsewhere.db");
    move_folder(&mut elsewhere, "private", "shared");
    // The file names a wrong source.
    rewrite_moves(&mut elsewhere, "source_container_id='other'");
    let file = PreparedFile::of(&mut elsewhere);

    // A file can be older than the folder that this device knows. Then, and without a place
    // of its own, a device can only show the one that the file names.
    for (signed, shown) in [("root", "root"), ("made-since", "other")] {
        let mut device = open_device(&dir, &format!("{signed}.db"));
        save_signed_place(&mut device, "private", Some(signed), "[]").unwrap();
        assert_eq!(restore(&file, &mut device), 1);
        assert_eq!(waiting(&mut device), []);
        assert_eq!(parent_of(&mut device, "private").as_deref(), Some(shown));
    }
    let mut new_device = open_chacha_db(&dir, "new.db", 0x72);
    assert_eq!(restore(&file, &mut new_device), 1);
    assert_eq!(
        parent_of(&mut new_device, "private").as_deref(),
        Some("other")
    );
}

#[test]
fn folders_that_changed_places_go_back() {
    let dir = TempTestDir::new("backup-swapped-folders");
    let mut device = open_device_with_inner(&dir);
    move_folder(&mut device, "inner", "root");
    // The older of the two moves is the first in the list.
    rewrite_moves(&mut device, "created_at='2026-06-01T00:00:00.000Z'");
    move_folder(&mut device, "private", "inner");
    let file = PreparedFile::of(&mut device);

    assert_eq!(restore(&file, &mut device), 2);
    assert_eq!(parent_of(&mut device, "private").as_deref(), Some("root"));
    assert_eq!(parent_of(&mut device, "inner").as_deref(), Some("private"));
}

/// A folder is never put below itself, whatever the file names.
#[test]
fn a_file_cannot_make_a_circle_of_folders() {
    let dir = TempTestDir::new("backup-folder-circle");
    let mut device = open_device_with_inner(&dir);
    move_folder(&mut device, "private", "shared");
    rewrite_moves(&mut device, "source_container_id='inner'");
    let file = PreparedFile::of(&mut device);

    assert_eq!(restore(&file, &mut device), 1);
    assert_eq!(parent_of(&mut device, "private").as_deref(), Some("shared"));
}

#[test]
fn a_note_goes_back_to_its_folders() {
    for (name, source) in [("moved", Some("private")), ("linked", None)] {
        let dir = TempTestDir::new("backup-note-back");
        let mut device = open_device(&dir, "device.db");
        put_note_into_shared(&mut device, source);
        let file = PreparedFile::of(&mut device);

        assert_eq!(restore(&file, &mut device), 1, "{name}");
        assert_eq!(waiting(&mut device), [], "{name}");
        let targets = exec_plain(&mut device, "SELECT 1 FROM document_intent_link_targets");
        assert_eq!(targets.unwrap().rows.len(), 0, "{name}");
        let folders = list_document_container_links(&mut device, "doc-note").unwrap();
        assert_eq!(folders, ["private"], "{name}");
        let shown = get_document_projection(&mut device, "note")
            .unwrap()
            .unwrap();
        assert_eq!(shown.container_id.as_deref(), Some("private"), "{name}");
        assert_eq!(shown.updated_at, NOW, "{name}");
    }
}

/// The file need not have the folder that the note was in. The note is then shown where the
/// file has it.
#[test]
fn a_note_does_not_go_back_to_a_folder_that_the_file_does_not_have() {
    let dir = TempTestDir::new("backup-note-folder-gone");
    let mut device = open_device(&dir, "device.db");
    put_note_into_shared(&mut device, Some("private"));
    let _ = exec_plain(&mut device, "DELETE FROM containers WHERE id='private'").unwrap();
    let file = PreparedFile::of(&mut device);

    assert_eq!(restore(&file, &mut device), 1);
    assert_eq!(waiting(&mut device), []);
    let folders = list_document_container_links(&mut device, "doc-note").unwrap();
    assert_eq!(folders, ["shared"]);
    let shown = get_document_projection(&mut device, "note").unwrap();
    assert_eq!(shown.unwrap().container_id.as_deref(), Some("shared"));
}

/// Somebody else had moved the note to the same folder, so it does not go back.
#[test]
fn a_note_stays_in_the_folders_that_the_server_had_already() {
    let dir = TempTestDir::new("backup-note-stays");
    let mut device = open_device(&dir, "device.db");
    put_note_into_shared(&mut device, Some("private"));
    let moves = list_all_local_intents(&mut device, usize::MAX).unwrap();
    mark_parked_placement_reconciled(&mut device, &moves[0].id, NOW).unwrap();
    let file = PreparedFile::of(&mut device);

    // The user loses nothing with this move.
    assert_eq!(restore(&file, &mut device), 0);
    assert_eq!(waiting(&mut device), []);
    let folders = list_document_container_links(&mut device, "doc-note").unwrap();
    assert_eq!(folders, ["shared"]);
}

/// The restore goes on without the old places.
#[test]
fn a_folder_that_cannot_be_read_does_not_stop_a_restore() {
    let dir = TempTestDir::new("backup-unreadable-folder");
    let mut device = open_device(&dir, "device.db");
    move_folder(&mut device, "private", "shared");
    let damage = "UPDATE containers SET root_lane_member=2 WHERE id='other'";
    let _ = exec_plain(&mut device, damage).unwrap();
    assert!(list_all_containers(&mut device).is_err());
    let file = PreparedFile::of(&mut device);

    assert_eq!(restore(&file, &mut device), 1);
    assert_eq!(waiting(&mut device), []);
}

/// Such a move is dropped too, and leaves the others their old places.
#[test]
fn a_move_that_cannot_be_read_does_not_hold_back_the_others() {
    let dir = TempTestDir::new("backup-unreadable-move");
    let mut device = open_device(&dir, "device.db");
    for id in ["private", "other"] {
        move_folder(&mut device, id, "shared");
    }
    let damage =
        "UPDATE local_intents SET hold_kind='waiting', hold_since=NULL WHERE subject_id='other'";
    let _ = exec_plain(&mut device, damage).unwrap();
    assert!(list_all_local_intents(&mut device, usize::MAX).is_err());
    let file = PreparedFile::of(&mut device);

    assert_eq!(restore(&file, &mut device), 2);
    assert_eq!(waiting(&mut device), []);
    assert_eq!(parent_of(&mut device, "private").as_deref(), Some("root"));
    assert_eq!(parent_of(&mut device, "other").as_deref(), Some("shared"));
}

/// The number is for the user, who has already taken back a cancelled move.
#[test]
fn a_restore_counts_only_the_moves_that_the_user_still_wanted() {
    let dir = TempTestDir::new("backup-cancelled-move");
    let mut device = open_device(&dir, "device.db");
    move_folder(&mut device, "private", "shared");
    let _ = cancel_container_move(&mut device, &mut TestRng(9), "private", NOW).unwrap();
    assert_eq!(waiting(&mut device), [LocalIntentLane::ContainerMove]);
    let file = PreparedFile::of(&mut device);

    assert_eq!(restore(&file, &mut device), 0);
    assert_eq!(waiting(&mut device), []);
}

#[test]
fn a_new_folder_still_waits_to_be_created() {
    let dir = TempTestDir::new("backup-new-folder");
    let mut device = open_device(&dir, "device.db");
    let created = create_child_container(
        &mut device,
        &mut TestRng(10),
        &CreateChildContainerInput {
            parent_id: "shared",
            organization_id: None,
            name: "New",
            icon: None,
            system_slot: None,
            container_id: Some("new"),
            defer_remote_sync: false,
            await_parent_listing: false,
            runtime_seed: "seed",
            user_id: None,
            now_iso: NOW,
        },
    );
    assert!(created.is_ok());
    let file = PreparedFile::of(&mut device);

    assert_eq!(restore(&file, &mut device), 0);
    assert_eq!(waiting(&mut device), [LocalIntentLane::ContainerCreate]);
    assert_eq!(parent_of(&mut device, "new").as_deref(), Some("shared"));
}
