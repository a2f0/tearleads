//! Which organization this device knew an object in first, and what becomes of a
//! device that once accepted another one.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, advance_access_manifest_checkpoint,
    list_access_manifest_checkpoints_of_object,
};
use tearleads_client::repos::containers::{
    ContainerRecord, delete_containers_cascade, get_container, quarantine_containers_discovery,
    upsert_container,
};
use tearleads_client::repos::documents::replace_document_container_links;
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_core::keying::{KeyingRefusalKind, KeyingVerificationCode};
use tearleads_sqlite::NativeSqliteConnection;

use super::SyncError;
use super::served_organization::{
    FALSE_ORGANIZATION_ACCEPTED, ORGANIZATION_UNDECIDED, accept_known_organization,
    hold_to_known_organization,
};
use super::step_projection::ProjectionTarget;
use super::step_projection_checkpoints::record_projection_incident;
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
    match hold_to_known_organization(db, projection) {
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
    accept_known_organization(db, projection, AFTER).unwrap();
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
    let (mut db, _dir) = device();
    seed_container(&mut db, FOLDER, HOME, None, true);
    let listed: ContainerRecord = get_container(&mut db, FOLDER).unwrap().unwrap();
    pin(&mut db, "container", FOLDER, HOME, AFTER);
    delete_containers_cascade(&mut db, &[FOLDER]).unwrap();
    let elsewhere = ContainerRecord {
        organization_id: FOREIGN.to_owned(),
        ..listed.clone()
    };
    assert!(matches!(
        upsert_container(&mut db, &elsewhere),
        Err(RepoError::OwnershipMismatch { .. })
    ));
    assert!(refused(&mut db, &folder_in(FOREIGN)));
    upsert_container(&mut db, &listed).unwrap();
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

    pin_next_epoch(&mut db, "container", FOLDER);
    assert!(refused(&mut db, &folder_in(FOREIGN)));
    assert_eq!(accept(&mut db, &folder_in(HOME)), [(FOREIGN.to_owned(), 1)]);
    assert_eq!(pinned(&mut db, "container", FOLDER), [HOME]);
}

/// The true folder went on before this device knew better, or its clock was set
/// back: then nothing tells which of the two came first, and neither is used. The
/// incident is one of its own, because no repair of the server ends this.
#[test]
fn a_folder_that_nothing_tells_the_organization_of_is_refused() {
    let (mut db, _dir) = device_with_a_false_listing();
    pin_next_epoch(&mut db, "container", FOLDER);
    for organization_id in [FOREIGN, HOME] {
        assert!(refused(&mut db, &folder_in(organization_id)));
    }
    assert_eq!(pinned(&mut db, "container", FOLDER), [HOME]);

    let target = ProjectionTarget::Container(FOLDER.to_owned());
    let refusal = hold_to_known_organization(&mut db, &folder_in(HOME)).unwrap_err();
    record_projection_incident(&mut db, &target, "https://api.test", &refusal, AFTER);
    let incidents = list_security_incidents(&mut db, 10).unwrap();
    assert_eq!(incidents.len(), 1);
    assert_eq!(incidents[0].operation, ORGANIZATION_UNDECIDED);
}
