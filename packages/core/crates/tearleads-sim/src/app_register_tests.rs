//! A registered user's devices against the simulated server.

#![allow(clippy::unwrap_used, clippy::expect_used)]

use tearleads_proto::engine::v1 as pb;

use crate::app_register::AppApi;
use crate::app_world::AppWorld;
use crate::error::SimError;
use crate::request_log::SimRequestOutcome;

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
/// has to send what came before that state too.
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
    world.device("laptop")?.move_folder(&plans, &archive)?;
    sync_both(&mut world)?;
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

    let sent = world.server()?.requests.since(Default::default(), "phone");
    for route in [
        "GET /containers/:containerId/kek-log",
        "GET /blobs/:blobId/download",
    ] {
        assert!(sent.iter().any(|request| request.route == route), "{route}");
    }
    assert_all_answered(&world)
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
        for request in server.requests.since(Default::default(), device) {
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
