//! Which organization this device knew an object in first, and what becomes of a
//! device that once accepted another one.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{SqlQuery, StoragePort};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, advance_access_manifest_checkpoint,
    delete_access_manifest_checkpoint, list_access_manifest_checkpoints_of_object,
};
use tearleads_client::repos::containers::{
    ContainerRecord, delete_containers_cascade, get_container, quarantine_containers_discovery,
    upsert_container,
};
use tearleads_client::repos::documents::{
    replace_document_container_links, upsert_document, upsert_document_projection,
};
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_core::keying::{KeyingRefusalKind, KeyingVerificationCode};
use tearleads_sqlite::NativeSqliteConnection;

use crate::sync::steps::policy::step_projection::ProjectionTarget;
use crate::sync::steps::policy::step_projection_checkpoints::{
    enforce_and_advance_projection_checkpoints, record_keying_security_incident,
};
use crate::sync::trust::served_organization::{
    FALSE_ORGANIZATION_ACCEPTED, ORGANIZATION_UNDECIDED, hold_to_known_organization,
    settle_false_records,
};
use crate::sync::trust::served_organization_tests::fixtures::{document_record, note_row};
use crate::sync::{ServedProjectionRef, SyncError};
use crate::test_support::{TempTestDir, open_chacha_db, seed_container};

const HOME: &str = "org-home";
const FOREIGN: &str = "org-foreign";
const FOLDER: &str = "ctr-root";
const DOCUMENT: &str = "doc-1";
/// `seed_container` creates its rows on 1 April.
const BEFORE: &str = "2026-03-01T00:00:00.000Z";
const AFTER: &str = "2026-05-01T00:00:00.000Z";

fn device() -> (NativeSqliteConnection, TempTestDir) {
    let dir = TempTestDir::new("known-org");
    (open_chacha_db(&dir, "client.db", 5), dir)
}

fn folder_in(organization_id: &str) -> Value {
    json!({ "path": [{ "state": {
        "containerId": FOLDER, "organizationId": organization_id,
        "parentContainerId": "ctr-parent", "metadataDocumentId": "meta-signed",
        "systemSlot": "notes" } }] })
}

/// A document of `organization_id` whose only folder this device does not know.
fn document_in(organization_id: &str) -> Value {
    json!({
        "documentManifest": {
            "state": { "documentId": DOCUMENT, "organizationId": organization_id } },
        "authorizingContainerPaths": [{ "path": [{ "state": {
            "containerId": "ctr-unknown", "organizationId": organization_id } }] }],
    })
}

fn pin(db: &mut NativeSqliteConnection, kind: &str, id: &str, organization_id: &str, at: &str) {
    let _ = advance_access_manifest_checkpoint(
        db,
        &AccessManifestCheckpoint {
            object_kind: kind.to_owned(),
            organization_id: organization_id.to_owned(),
            object_id: id.to_owned(),
            epoch: 1,
            manifest_hash: format!("hash-{organization_id}"),
            updated_at: at.to_owned(),
        },
    )
    .unwrap();
}

/// `None` if the projection is accepted, or else the organization is refused.
fn refused(db: &mut NativeSqliteConnection, projection: &Value) -> bool {
    match hold_to_known_organization(db, ServedProjectionRef::from_wire(projection)) {
        Ok(_) => false,
        Err(SyncError::Keying(refusal)) => {
            assert_eq!(
                refusal.kind,
                KeyingRefusalKind::Verification(KeyingVerificationCode::ObjectMismatch)
            );
            true
        }
        Err(err) => panic!("{err}"),
    }
}

/// Accepts `projection` the way a sync does, and returns the incidents so far.
fn accept(db: &mut NativeSqliteConnection, projection: &Value) -> Vec<(String, i64)> {
    let false_records =
        hold_to_known_organization(db, ServedProjectionRef::from_wire(projection)).unwrap();
    settle_false_records(db, false_records, AFTER).unwrap();
    incidents(db)
}

fn incidents(db: &mut NativeSqliteConnection) -> Vec<(String, i64)> {
    list_security_incidents(db, 10)
        .unwrap()
        .into_iter()
        .map(|incident| {
            assert_eq!(incident.operation, FALSE_ORGANIZATION_ACCEPTED);
            (incident.organization_id.unwrap(), incident.occurrence_count)
        })
        .collect()
}

fn pinned(db: &mut NativeSqliteConnection, kind: &str, id: &str) -> Vec<String> {
    list_access_manifest_checkpoints_of_object(db, kind, id)
        .unwrap()
        .into_iter()
        .map(|checkpoint| checkpoint.organization_id)
        .collect()
}

#[test]
fn a_folder_stays_in_the_organization_of_its_row() {
    let (mut db, _dir) = device();
    seed_container(&mut db, FOLDER, HOME, None, true);
    assert!(refused(&mut db, &folder_in(FOREIGN)));
    assert!(!refused(&mut db, &folder_in(HOME)));
}

/// Nothing tells where it belongs: the first answer does, and it binds the next.
#[test]
fn a_folder_without_an_organization_is_held_to_the_first_one_served() {
    for row in [false, true] {
        let (mut db, _dir) = device();
        if row {
            seed_container(&mut db, FOLDER, "", None, true);
        }
        assert!(!refused(&mut db, &folder_in(FOREIGN)));
        pin(&mut db, "container", FOLDER, HOME, AFTER);
        assert!(refused(&mut db, &folder_in(FOREIGN)));
        assert!(!refused(&mut db, &folder_in(HOME)));
    }
}

/// A server can take a folder away and list it again as one of its own.
#[test]
fn a_folder_that_was_removed_is_not_listed_again_in_another_organization() {
    for (verified, deleted) in [(true, true), (false, true), (false, false)] {
        let (mut db, _dir) = device();
        let listed = folder_row(&mut db);
        if verified {
            pin(&mut db, "container", FOLDER, HOME, AFTER);
            // A device that removed the folder before it kept more than this.
            assert_eq!(remove(&mut db, deleted), 1);
            forget_removed_folders(&mut db);
        }
        // The second time there is no row to take the organization from.
        for _ in 0..2 {
            let _ = remove(&mut db, deleted);
        }
        let elsewhere = ContainerRecord {
            organization_id: FOREIGN.to_owned(),
            ..listed.clone()
        };
        assert!(matches!(
            upsert_container(&mut db, &elsewhere),
            Err(RepoError::OwnershipMismatch(_))
        ));
        assert!(refused(&mut db, &folder_in(FOREIGN)));
        assert!(!refused(&mut db, &folder_in(HOME)));
        upsert_container(&mut db, &listed).unwrap();
    }
}

/// The user deletes the folder, or the server says that it is gone.
fn remove(db: &mut NativeSqliteConnection, deleted: bool) -> usize {
    if deleted {
        delete_containers_cascade(db, &[FOLDER]).unwrap();
        return 1;
    }
    quarantine_containers_discovery(db, &[(FOLDER, AFTER)])
        .unwrap()
        .len()
}

pub(in crate::sync) fn forget_removed_folders(db: &mut NativeSqliteConnection) {
    let notes = r#"DELETE FROM "container_sync_watermarks"
                   WHERE lane_kind = 'container_organization'"#;
    run(db, notes);
}

fn run(db: &mut NativeSqliteConnection, sql: &str) {
    let sql = sql.to_owned();
    let bindings = Vec::new();
    let _ = db.exec(&SqlQuery { sql, bindings }).unwrap();
}

/// The listing names the folders of a document, so a server can put any document
/// into a folder of its own there.
#[test]
fn a_document_stays_where_it_was_verified_whatever_folder_it_is_listed_in() {
    let (mut db, _dir) = device();
    seed_container(&mut db, "ctr-theirs", FOREIGN, None, true);
    pin(&mut db, "document", DOCUMENT, HOME, AFTER);
    replace_document_container_links(&mut db, DOCUMENT, &["ctr-theirs"], AFTER).unwrap();
    assert!(refused(&mut db, &document_in(FOREIGN)));
    assert!(!refused(&mut db, &document_in(HOME)));
}

#[test]
fn a_document_seen_for_the_first_time_is_in_the_organization_of_its_folder() {
    for metadata in [false, true] {
        let (mut db, _dir) = device();
        assert!(!refused(&mut db, &document_in(FOREIGN)));
        if metadata {
            let mut folder = folder_row(&mut db);
            folder.metadata_document_id = Some(DOCUMENT.to_owned());
            upsert_container(&mut db, &folder).unwrap();
        } else {
            let _ = folder_row(&mut db);
            replace_document_container_links(&mut db, DOCUMENT, &[FOLDER], AFTER).unwrap();
        }
        assert!(refused(&mut db, &document_in(FOREIGN)));
        assert!(!refused(&mut db, &document_in(HOME)));
    }
}

/// Removing its folder also removes the links of a document that this device has
/// not verified yet.
#[test]
fn a_document_stays_where_it_is_when_the_server_removes_its_folder() {
    // An older version of the app stored a note without its organization.
    for (metadata, own) in [(false, true), (false, false), (true, false)] {
        let (mut db, _dir) = device();
        let mut folder = folder_row(&mut db);
        if metadata {
            folder.metadata_document_id = Some(DOCUMENT.to_owned());
            upsert_container(&mut db, &folder).unwrap();
            // This device keeps the name of a folder under the folder's id.
            let name = document_record("container-metadata", FOLDER, Some(DOCUMENT));
            let _ = upsert_document(&mut db, &name).unwrap();
        } else {
            note_of(&mut db, HOME);
            replace_document_container_links(&mut db, DOCUMENT, &[FOLDER], AFTER).unwrap();
        }
        if !own {
            run(
                &mut db,
                r#"UPDATE "document_projection" SET organization_id = NULL"#,
            );
        }
        assert_eq!(remove(&mut db, false), 1);
        if own {
            forget_removed_folders(&mut db);
        }
        assert!(refused(&mut db, &document_in(FOREIGN)));
        assert!(!refused(&mut db, &document_in(HOME)));
    }
}

fn note_of(db: &mut NativeSqliteConnection, organization_id: &str) {
    let mut note = note_row("note-1", Some(DOCUMENT), (organization_id, FOLDER));
    note.updated_at = AFTER.to_owned();
    upsert_document_projection(db, &note, "", None).unwrap();
}

/// A folder that only a link of the document names says as much about it.
#[test]
fn a_document_linked_to_a_folder_served_in_another_organization_is_refused() {
    let (mut db, _dir) = device();
    let _ = folder_row(&mut db);
    let linked = |organization_id| {
        let mut document = document_in(organization_id);
        document["linkedContainerPublicPaths"] = json!([folder_in(organization_id)]);
        document
    };
    assert!(refused(&mut db, &linked(FOREIGN)));
    assert!(!refused(&mut db, &linked(HOME)));

    // It is recorded as well, so it sets right what it shows to be false.
    let (mut db, _dir) = device_with_a_false_listing();
    assert!(refused(&mut db, &linked(FOREIGN)));
    assert_eq!(accept(&mut db, &linked(HOME)), [(FOREIGN.to_owned(), 1)]);
    let row = get_container(&mut db, FOLDER).unwrap().unwrap();
    assert_eq!(row.organization_id, HOME);
}

fn folder_row(db: &mut NativeSqliteConnection) -> ContainerRecord {
    seed_container(db, FOLDER, HOME, None, true);
    get_container(db, FOLDER).unwrap().unwrap()
}

/// Edits went to the false organization and cannot be taken back. The user is told
/// once, and the true folder works again.
#[test]
fn a_deceived_device_keeps_what_it_knew_first_and_says_so_once() {
    let (mut db, _dir) = device();
    for kind in ["container", "document"] {
        let id = if kind == "container" {
            FOLDER
        } else {
            DOCUMENT
        };
        pin(&mut db, kind, id, HOME, BEFORE);
        pin(&mut db, kind, id, FOREIGN, BEFORE);
        // The true one went on after the false one was written.
        pin_next_epoch(&mut db, kind, id);
    }
    assert!(refused(&mut db, &folder_in(FOREIGN)));
    assert!(refused(&mut db, &document_in(FOREIGN)));
    assert_eq!(pinned(&mut db, "container", FOLDER), [HOME, FOREIGN]);
    assert_eq!(accept(&mut db, &folder_in(HOME)), [(FOREIGN.to_owned(), 1)]);
    assert_eq!(accept(&mut db, &document_in(HOME)).len(), 2);
    for incidents in [
        accept(&mut db, &folder_in(HOME)),
        accept(&mut db, &document_in(HOME)),
    ] {
        assert!(incidents.iter().all(|(_, count)| *count == 1));
    }
    assert_eq!(pinned(&mut db, "container", FOLDER), [HOME]);
    assert_eq!(pinned(&mut db, "document", DOCUMENT), [HOME]);
}

fn pin_next_epoch(db: &mut NativeSqliteConnection, kind: &str, id: &str) {
    let _ = advance_access_manifest_checkpoint(
        db,
        &AccessManifestCheckpoint {
            object_kind: kind.to_owned(),
            organization_id: HOME.to_owned(),
            object_id: id.to_owned(),
            epoch: 2,
            manifest_hash: "hash-2".to_owned(),
            updated_at: AFTER.to_owned(),
        },
    )
    .unwrap();
}

/// Only the false checkpoint is left of the first read of a folder that was
/// listed before. The row is older, so it is true.
#[test]
fn a_row_is_true_against_a_checkpoint_that_came_later() {
    let (mut db, _dir) = device();
    seed_container(&mut db, FOLDER, HOME, None, true);
    pin(&mut db, "container", FOLDER, FOREIGN, AFTER);
    assert!(refused(&mut db, &folder_in(FOREIGN)));
    assert_eq!(accept(&mut db, &folder_in(HOME)), [(FOREIGN.to_owned(), 1)]);
    assert_eq!(pinned(&mut db, "container", FOLDER), Vec::<String>::new());
}

/// A device that was told, before it knew better, that a folder it had verified is
/// in another organization: the server removed it and listed it again.
fn device_with_a_false_listing() -> (NativeSqliteConnection, TempTestDir) {
    let (mut db, dir) = device();
    assert_eq!(
        quarantine_containers_discovery(&mut db, &[(FOLDER, BEFORE)]).unwrap(),
        [FOLDER]
    );
    seed_container(&mut db, FOLDER, FOREIGN, None, true);
    pin(&mut db, "container", FOLDER, HOME, BEFORE);
    (db, dir)
}

/// The time of a checkpoint moves with every epoch. The row is put right before it
/// does, so that the two never differ again.
#[test]
fn a_true_folder_stays_true_when_it_goes_on() {
    let (mut db, _dir) = device_with_a_false_listing();
    assert!(refused(&mut db, &folder_in(FOREIGN)));
    assert_eq!(accept(&mut db, &folder_in(HOME)), [(FOREIGN.to_owned(), 1)]);
    let row = get_container(&mut db, FOLDER).unwrap().unwrap();
    assert_eq!(row.organization_id, HOME);
    assert_eq!(row.parent_id.as_deref(), Some("ctr-parent"));
    assert_eq!(row.metadata_document_id.as_deref(), Some("meta-signed"));
    assert_eq!(row.system_slot.as_deref(), Some("notes"));
    assert_eq!(row.server_updated_at, None);

    pin_next_epoch(&mut db, "container", FOLDER);
    assert!(refused(&mut db, &folder_in(FOREIGN)));
    assert_eq!(accept(&mut db, &folder_in(HOME)), [(FOREIGN.to_owned(), 1)]);
    assert_eq!(pinned(&mut db, "container", FOLDER), [HOME]);
}

/// The false listing is gone, but this device noted its organization. That note is
/// put right too, or the true folder could never be listed again.
#[test]
fn a_true_folder_is_listed_again_after_a_false_listing_was_removed() {
    let (mut db, _dir) = device_with_a_false_listing();
    let false_row = get_container(&mut db, FOLDER).unwrap().unwrap();
    delete_containers_cascade(&mut db, &[FOLDER]).unwrap();
    let true_row = ContainerRecord {
        organization_id: HOME.to_owned(),
        ..false_row.clone()
    };
    assert!(upsert_container(&mut db, &true_row).is_err());
    assert_eq!(accept(&mut db, &folder_in(HOME)), [(FOREIGN.to_owned(), 1)]);
    assert!(upsert_container(&mut db, &false_row).is_err());
    upsert_container(&mut db, &true_row).unwrap();
}

/// The folder was removed before its false listing, the true one went on since, or both
/// came at once: nothing tells which was first. No repair of the server ends this.
#[test]
fn a_folder_that_nothing_tells_the_organization_of_is_refused() {
    let (mut db, _dir) = device();
    seed_container(&mut db, FOLDER, FOREIGN, None, true);
    let (mut removed, _removed_dir) = device_with_a_false_listing();
    for db in [&mut db, &mut removed] {
        delete_access_manifest_checkpoint(db, "container", HOME, FOLDER).unwrap();
        pin(db, "container", FOLDER, HOME, AFTER);
    }
    pin_next_epoch(&mut db, "container", FOLDER);
    let (mut at_once, _at_once_dir) = device();
    seed_container(&mut at_once, FOLDER, FOREIGN, None, true);
    let row = get_container(&mut at_once, FOLDER).unwrap().unwrap();
    pin(
        &mut at_once,
        "container",
        FOLDER,
        HOME,
        &row.local_created_at,
    );
    for db in [&mut db, &mut removed, &mut at_once] {
        for organization_id in [FOREIGN, HOME] {
            assert!(refused(db, &folder_in(organization_id)));
        }
        assert_eq!(pinned(db, "container", FOLDER), [HOME]);
    }

    let refusal =
        hold_to_known_organization(&mut db, ServedProjectionRef::from_wire(&folder_in(HOME)))
            .unwrap_err();
    let subject = crate::sync::step_projection_checkpoints::KeyingIncidentSubject {
        trust_domain: None,
        operation: "container.create",
        object_kind: "container",
        object_id: Some(FOLDER),
        organization_id: None,
    };
    record_keying_security_incident(&mut db, &subject, &refusal, AFTER);
    let incidents = list_security_incidents(&mut db, 10).unwrap();
    assert_eq!(incidents.len(), 1);
    assert_eq!(incidents[0].operation, ORGANIZATION_UNDECIDED);
}

/// What a device knew first wins only for an answer that it takes. Another history
/// of the true object is refused, so it puts nothing right, and the true one does.
#[test]
fn an_answer_that_is_refused_sets_nothing_right() {
    let (mut db, _dir) = device_with_a_false_listing();
    pin(&mut db, "document", DOCUMENT, HOME, BEFORE);
    pin(&mut db, "document", DOCUMENT, FOREIGN, BEFORE);
    let served = |db: &mut NativeSqliteConnection, document: bool, manifest_hash: &str| {
        let mut state = json!({ "organizationId": HOME, "epoch": 1 });
        let id = if document {
            "documentId"
        } else {
            "containerId"
        };
        state[id] = json!(if document { DOCUMENT } else { FOLDER });
        let bundle = json!({ "manifestHash": manifest_hash, "state": state });
        let (target, projection) = if document {
            let target = ProjectionTarget::document(DOCUMENT.to_owned());
            (target, json!({ "documentManifest": bundle }))
        } else {
            let target = ProjectionTarget::container(FOLDER.to_owned());
            (target, json!({ "path": [bundle] }))
        };
        enforce_and_advance_projection_checkpoints(
            db,
            &target,
            ServedProjectionRef::from_wire(&projection),
            None,
            AFTER,
        )
    };
    for document in [false, true] {
        let before = (
            get_container(&mut db, FOLDER).unwrap(),
            pinned(&mut db, "document", DOCUMENT),
            incidents(&mut db),
        );
        let refusal = served(&mut db, document, "hash-other").unwrap_err();
        assert!(matches!(refusal, SyncError::Keying(_)), "{refusal}");
        let after = (
            get_container(&mut db, FOLDER).unwrap(),
            pinned(&mut db, "document", DOCUMENT),
            incidents(&mut db),
        );
        assert_eq!(after, before);
        served(&mut db, document, "hash-org-home").unwrap();
        assert_eq!(incidents(&mut db).len(), if document { 2 } else { 1 });
    }
    let row = get_container(&mut db, FOLDER).unwrap().unwrap();
    assert_eq!(row.organization_id, HOME);
    assert_eq!(pinned(&mut db, "document", DOCUMENT), [HOME]);
}
