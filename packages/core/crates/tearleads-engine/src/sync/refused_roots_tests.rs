//! What the folder lists show of a root folder that this device refused.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, advance_access_manifest_checkpoint,
};
use tearleads_client::repos::containers::{get_container, list_all_containers, upsert_container};
use tearleads_client::repos::documents::upsert_document_projection;
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_client::repos::refused_roots::{ROOT_REFUSED, without_refused_roots};
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};
use tearleads_sqlite::NativeSqliteConnection;

use crate::sync::SyncError;
use crate::sync::served_organization_tests::fixtures::note_row;
use crate::sync::step_projection_checkpoints::record_keying_security_incident;
use crate::test_support::{TempTestDir, open_chacha_db, seed_container};

const ORG: &str = "org-home";
const HOME: &str = "ctr-home";
const MADE_UP: &str = "ctr-made-up";
const BELOW: &str = "ctr-below";
const NOW: &str = "2026-05-01T00:00:00.000Z";

/// The device has a true root, and one that the server made up with a folder in it.
fn device() -> (NativeSqliteConnection, TempTestDir) {
    let dir = TempTestDir::new("refused-roots");
    let mut db = open_chacha_db(&dir, "client.db", 6);
    seed_container(&mut db, HOME, ORG, None, true);
    seed_container(&mut db, MADE_UP, ORG, None, true);
    seed_container(&mut db, BELOW, ORG, Some(MADE_UP), false);
    (db, dir)
}

/// The refusal of the made-up root, as any folder or document in it gets it.
fn refuse(db: &mut NativeSqliteConnection, kind: &str, id: &str) {
    let err = SyncError::Keying(KeyingRefusal::verification(
        KeyingVerificationCode::SignerMismatch,
        format!("a root folder is not by the founder of its organization: {ORG}/{MADE_UP}"),
    ));
    let origin = Some("https://api.tearleads.test");
    record_keying_security_incident(db, origin, "document.sync", kind, Some(id), None, &err, NOW);
}

fn shown(db: &mut NativeSqliteConnection) -> Vec<String> {
    let all = list_all_containers(db).unwrap();
    let mut ids: Vec<String> = without_refused_roots(db, all)
        .unwrap()
        .into_iter()
        .map(|it| it.id)
        .collect();
    ids.sort_unstable();
    ids
}

fn note_in(db: &mut NativeSqliteConnection, folder: &str, document_id: Option<&str>) {
    let note = note_row("note-1", document_id, (ORG, folder));
    upsert_document_projection(db, &note, "", None).unwrap();
}

#[test]
fn a_refused_root_is_not_shown_until_it_is_verified() {
    let (mut db, _dir) = device();
    assert_eq!(shown(&mut db), [BELOW, HOME, MADE_UP]);
    refuse(&mut db, "container", MADE_UP);
    assert_eq!(shown(&mut db), [HOME]);
    assert!(get_container(&mut db, MADE_UP).unwrap().is_some());

    let _ = advance_access_manifest_checkpoint(
        &mut db,
        &AccessManifestCheckpoint {
            object_kind: "container".to_owned(),
            organization_id: ORG.to_owned(),
            object_id: MADE_UP.to_owned(),
            epoch: 1,
            manifest_hash: "hash".to_owned(),
            updated_at: NOW.to_owned(),
        },
    )
    .unwrap();
    assert_eq!(shown(&mut db), [BELOW, HOME, MADE_UP]);
}

/// The server may give access to a folder without listing the root that it is in.
/// Another organization may have a folder with the ID of the made-up root.
#[test]
fn a_folder_below_a_refused_root_that_was_never_listed_is_not_shown() {
    let dir = TempTestDir::new("refused-roots-unlisted");
    let mut db = open_chacha_db(&dir, "client.db", 6);
    seed_container(&mut db, HOME, ORG, None, true);
    seed_container(&mut db, BELOW, ORG, Some(MADE_UP), true);
    seed_container(&mut db, "ctr-deeper", ORG, Some(BELOW), false);
    seed_container(&mut db, "ctr-theirs", "org-other", Some(MADE_UP), true);
    assert_eq!(shown(&mut db).len(), 4);
    refuse(&mut db, "container", BELOW);
    assert_eq!(shown(&mut db), [HOME, "ctr-theirs"]);
}

/// However much is in it, the user reads of one folder.
#[test]
fn everything_in_a_refused_root_adds_to_one_incident() {
    let (mut db, _dir) = device();
    refuse(&mut db, "container", MADE_UP);
    refuse(&mut db, "container", BELOW);
    refuse(&mut db, "document", "doc-1");
    let incidents = list_security_incidents(&mut db, 10).unwrap();
    assert_eq!(incidents.len(), 1, "{incidents:?}");
    let incident = &incidents[0];
    assert_eq!(incident.operation, ROOT_REFUSED);
    assert_eq!(incident.object_kind, "container");
    assert_eq!(incident.object_id.as_deref(), Some(MADE_UP));
    assert_eq!(incident.organization_id.as_deref(), Some(ORG));
    assert_eq!(incident.occurrence_count, 3);
}

/// What only this device has would seem lost otherwise.
#[test]
fn a_refused_root_with_something_unsent_stays_visible() {
    for folder in [MADE_UP, BELOW] {
        let (mut db, _dir) = device();
        refuse(&mut db, "container", MADE_UP);
        note_in(&mut db, folder, Some("doc-1"));
        assert_eq!(shown(&mut db), [HOME], "sent, {folder}");
        note_in(&mut db, folder, None);
        assert_eq!(shown(&mut db), [BELOW, HOME, MADE_UP], "{folder}");
    }
    let (mut db, _dir) = device();
    refuse(&mut db, "container", MADE_UP);
    let mut own = get_container(&mut db, BELOW).unwrap().unwrap();
    "ctr-own".clone_into(&mut own.id);
    own.parent_id = Some(BELOW.to_owned());
    own.server_created_at = None;
    own.metadata_document_id = None;
    upsert_container(&mut db, &own).unwrap();
    assert_eq!(shown(&mut db).len(), 4);
}
