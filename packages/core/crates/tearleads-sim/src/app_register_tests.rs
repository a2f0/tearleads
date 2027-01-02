//! A registered user's devices against the simulated server.

#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::collections::BTreeMap;

use serde_json::{Value, json};
use tearleads_proto::engine::v1 as pb;

use crate::app_register::AppApi;
use crate::app_world::AppWorld;
use crate::error::SimError;
use crate::request_log::{RequestMark, SimRequestOutcome};
use crate::server_attachment_keys::{attachment_json, check_blob_rewraps};

const START_MS: u64 = 1_775_000_000_000;

#[test]
fn a_registered_user_finds_their_notes_on_a_second_device() -> Result<(), SimError> {
    let api = AppApi::simulated();
    let mut world = AppWorld::register(0x51, &["laptop", "phone"], START_MS, &api)?;
    world.start_all()?;
    let root = world.root_folder_id()?;
    let laptop = world.device("laptop")?;
    let plans = laptop.create_folder(&root, "Plans")?;
    laptop.create_note(&plans, "Groceries\nmilk")?;
    world.settle()?;
    world.device("phone")?.sync_now()?;
    world.settle()?;

    assert_eq!(titles(&mut world, "phone", &plans)?, ["Groceries"]);
    assert_all_answered(&world)
}

/// The note still cites the folder it left as it was at the time, so the server
/// has to send what came before that state too. The folder moves twice, because
/// the note also cites the state that it was created in.
#[test]
fn a_note_that_left_a_moved_folder_shows_on_the_other_device() -> Result<(), SimError> {
    let api = AppApi::simulated();
    let mut world = AppWorld::register(0x52, &["laptop", "phone"], START_MS, &api)?;
    world.start_all()?;
    let root = world.root_folder_id()?;
    let laptop = world.device("laptop")?;
    let [plans, archive, trips] = ["Plans", "Archive", "Trips"].map(|title| {
        let created = laptop.create_folder(&root, title);
        created.expect("a new folder")
    });
    let note = laptop.create_note(&plans, "Groceries\nmilk")?;
    sync_both(&mut world)?;
    for parent in [&archive, &root] {
        world.device("laptop")?.move_folder(&plans, parent)?;
        sync_both(&mut world)?;
    }
    world
        .device("laptop")?
        .move_document(&note, &plans, &trips)?;
    sync_both(&mut world)?;

    assert_eq!(titles(&mut world, "phone", &trips)?, ["Groceries"]);
    assert_all_answered(&world)
}

/// A folder gets a new key when it moves. The file is sealed under the old one,
/// which the phone finds in the folder's key log.
#[test]
fn a_file_opens_after_its_folder_got_a_new_key() -> Result<(), SimError> {
    let api = AppApi::simulated();
    let mut world = AppWorld::register(0x53, &["laptop", "phone"], START_MS, &api)?;
    world.start_all()?;
    world.device("phone")?.go_offline()?;
    let root = world.root_folder_id()?;
    let laptop = world.device("laptop")?;
    let plans = laptop.create_folder(&root, "Plans")?;
    let archive = laptop.create_folder(&root, "Archive")?;
    let note = laptop.create_note(&plans, "Groceries\nmilk")?;
    laptop.attach_file(&note, "list.txt", b"milk")?;
    world.settle()?;
    world.device("laptop")?.move_folder(&plans, &archive)?;
    world.settle()?;
    world.device("phone")?.go_online()?;
    sync_both(&mut world)?;

    let sent = world
        .server()?
        .requests
        .since(RequestMark::default(), "phone");
    for route in [
        "GET /containers/:containerId/kek-log",
        "GET /blobs/:blobId/download",
    ] {
        assert!(sent.iter().any(|request| request.route == route), "{route}");
    }
    assert_all_answered(&world)
}

/// Moving a note seals its file's key for the new folder. The server keeps that
/// key, and refuses a move that leaves it out.
#[test]
fn a_moved_note_brings_the_key_of_its_file() -> Result<(), SimError> {
    let api = AppApi::simulated();
    let mut world = AppWorld::register(0x54, &["laptop", "phone"], START_MS, &api)?;
    world.start_all()?;
    let root = world.root_folder_id()?;
    let laptop = world.device("laptop")?;
    let plans = laptop.create_folder(&root, "Plans")?;
    let trips = laptop.create_folder(&root, "Trips")?;
    let note = laptop.create_note(&plans, "Groceries\nmilk")?;
    laptop.attach_file(&note, "list.txt", b"milk")?;
    sync_both(&mut world)?;
    let laptop = world.device("laptop")?;
    laptop.move_document(&note, &plans, &trips)?;
    sync_both(&mut world)?;

    let server = world.server()?;
    let mut files = server.bindings_by_doc.values().flat_map(BTreeMap::values);
    let file = files.next().expect("the file of the note");
    let listed = attachment_json(&server, file);
    for keys in ["/contentKeyBundle/targets", "/blobKekTargets/targets"] {
        let targets = listed.pointer(keys).and_then(Value::as_array).unwrap();
        let folders: Vec<_> = targets
            .iter()
            .map(|target| &target["containerId"])
            .collect();
        assert_eq!(folders, [&trips], "{keys}");
    }
    let uploaded = listed.pointer("/writeAuthorization/targets/0/containerId");
    assert_eq!(uploaded, Some(&json!(plans)));

    let without = json!({ "blobRewraps": [] });
    let refused = check_blob_rewraps(&server, &file.document_id, &without, &Value::Null);
    assert_eq!(refused.unwrap_err().status, 409);
    drop(server);
    assert_all_answered(&world)
}

/// A move tells devices about the folder and all that is in it, and not about
/// the folder that it left.
#[test]
fn a_moved_folder_is_listed_with_its_contents() -> Result<(), SimError> {
    let api = AppApi::simulated();
    let mut world = AppWorld::register(0x55, &["laptop"], START_MS, &api)?;
    world.start_all()?;
    let root = world.root_folder_id()?;
    let laptop = world.device("laptop")?;
    let plans = laptop.create_folder(&root, "Plans")?;
    let archive = laptop.create_folder(&root, "Archive")?;
    let drafts = laptop.create_folder(&plans, "Drafts")?;
    let old = laptop.create_folder(&drafts, "Old")?;
    world.settle()?;
    let order = |world: &AppWorld| -> Result<Vec<u64>, SimError> {
        let server = world.server()?;
        let folders = [&root, &plans, &archive, &drafts, &old];
        Ok(folders
            .map(|id| server.containers[id].discovery_order)
            .to_vec())
    };
    let before = order(&world)?;
    world.device("laptop")?.move_folder(&drafts, &archive)?;
    world.settle()?;

    let after = order(&world)?;
    let listed: Vec<_> = before
        .iter()
        .zip(&after)
        .map(|(old, new)| old != new)
        .collect();
    assert_eq!(listed, [false, false, false, true, true]);
    Ok(())
}

fn sync_both(world: &mut AppWorld) -> Result<(), SimError> {
    world.settle()?;
    for device in ["laptop", "phone"] {
        world.device(device)?.sync_now()?;
        world.settle()?;
    }
    Ok(())
}

fn titles(world: &mut AppWorld, device: &str, folder: &str) -> Result<Vec<String>, SimError> {
    let explorer = pb::ExplorerSliceParams {
        organization_id: None,
        container_id: Some(folder.to_owned()),
        search_query: None,
        limit: None,
    };
    let shown = world.device(device)?.slice(explorer)?.state;
    let notes = shown.documents.iter();
    Ok(notes.map(|note| note.title.clone()).collect())
}

fn assert_all_answered(world: &AppWorld) -> Result<(), SimError> {
    let server = world.server()?;
    for device in ["laptop", "phone"] {
        for request in server.requests.since(RequestMark::default(), device) {
            let (route, code) = (&request.route, &request.code);
            assert_eq!(
                request.outcome,
                SimRequestOutcome::Answered(200),
                "{device}: {route} {code:?}"
            );
        }
    }
    Ok(())
}
