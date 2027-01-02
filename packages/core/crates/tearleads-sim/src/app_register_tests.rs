//! A registered user's devices against the simulated server.

#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

use serde_json::{Value, json};
use tearleads_client::ports::{HttpMethod, HttpRequest, PortError};
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_proto::engine::v1 as pb;

use crate::app_register::AppApi;
use crate::app_world::AppWorld;
use crate::error::SimError;
use crate::request_log::{RequestMark, SimRequestOutcome};
use crate::rng::SimClock;
use crate::server_attachment_keys::{attachment_json, check_blob_rewraps};
use crate::server_http::{SIM_API_ORIGIN, SimHttpPort};
use crate::server_key_log::handle_key_log_route;
use crate::server_mutations_container_create::handle_create_container_with_metadata;
use crate::server_register::handle_register;
use crate::server_types::SimServer;

const START_MS: u64 = 1_775_000_000_000;
const NOW: &str = "2026-04-01T00:00:00.000Z";

/// A user with a laptop and a phone, their root folder, and new folders in it.
fn registered<const N: usize>(
    seed: u64,
    titles: [&str; N],
) -> Result<(AppWorld, String, [String; N]), SimError> {
    let api = AppApi::simulated();
    let mut world = AppWorld::register(seed, &["laptop", "phone"], START_MS, &api)?;
    world.start_all()?;
    let root = world.root_folder_id()?;
    let laptop = world.device("laptop")?;
    let folders = titles.map(|title| laptop.create_folder(&root, title).expect("a folder"));
    Ok((world, root, folders))
}

#[test]
fn a_registered_user_finds_their_notes_on_a_second_device() -> Result<(), SimError> {
    let (mut world, _, [plans]) = registered(0x51, ["Plans"])?;
    let laptop = world.device("laptop")?;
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
    let titles_of = ["Plans", "Archive", "Trips"];
    let (mut world, root, [plans, archive, trips]) = registered(0x52, titles_of)?;
    let laptop = world.device("laptop")?;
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
    let (mut world, _, [plans, archive]) = registered(0x53, ["Plans", "Archive"])?;
    world.device("phone")?.go_offline()?;
    let laptop = world.device("laptop")?;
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
    let phone = world.device("phone")?;
    let shown = phone.slice(explorer(&plans))?.state;
    let copy = &shown.documents[0].local_id;
    assert_eq!(phone.read_file(copy, "list.txt")?.unwrap(), b"milk");
    assert_all_answered(&world)
}

/// Moving a note seals its file's key for the new folder. The server keeps that
/// key, and refuses a move that leaves it out.
#[test]
fn a_moved_note_brings_the_key_of_its_file() -> Result<(), SimError> {
    let (mut world, _, [plans, trips]) = registered(0x54, ["Plans", "Trips"])?;
    let laptop = world.device("laptop")?;
    let note = laptop.create_note(&plans, "Groceries\nmilk")?;
    laptop.attach_file(&note, "list.txt", b"milk")?;
    sync_both(&mut world)?;
    let laptop = world.device("laptop")?;
    laptop.move_document(&note, &plans, &trips)?;
    sync_both(&mut world)?;
    let moved = sent_body(&world, "POST /documents/:documentId/unlink")?;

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

    // Nor does a key do that names another note or another file.
    let keys = &moved["contentKeyBundle"];
    let check = |body: &Value| {
        check_blob_rewraps(&server, &file.document_id, body, keys).map_err(|no| no.status)
    };
    assert_eq!(check(&moved["body"]), Ok(()));
    for name in ["documentId", "bindingId"] {
        let mut other = moved["body"].clone();
        other["blobRewraps"][0]["targets"][0][name] = json!("another");
        assert_eq!(check(&other), Err(409), "{name}");
    }
    drop(server);
    assert_all_answered(&world)
}

/// A move tells devices about the folder and all that is in it, and not about
/// the folder that it left.
#[test]
fn a_moved_folder_is_listed_with_its_contents() -> Result<(), SimError> {
    let (mut world, root, [plans, archive]) = registered(0x55, ["Plans", "Archive"])?;
    let laptop = world.device("laptop")?;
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

/// The body that the laptop last sent to `route`.
fn sent_body(world: &AppWorld, route: &str) -> Result<Value, SimError> {
    let server = world.server()?;
    let mut sent = server.requests.since(RequestMark::default(), "laptop");
    sent.retain(|request| request.route == route);
    Ok(serde_json::from_slice(&sent.pop().expect("a request").body).unwrap())
}

/// A registration is stored as a whole or not at all, and never takes over an
/// organization.
#[test]
fn a_refused_registration_leaves_nothing_behind() -> Result<(), SimError> {
    let (world, _, []) = registered(0x56, [])?;
    let body = sent_body(&world, "POST /auth/register")?;
    let mut broken = body.clone();
    let folders = broken["initialSystemContainers"].as_array_mut().unwrap();
    folders.last_mut().unwrap()["container"]["event"] = Value::Null;

    let mut server = SimServer::default();
    let refused = handle_register(&mut server, "laptop", &broken, NOW);
    assert!(refused.status >= 400);
    assert!(server.accounts.is_empty() && server.user_by_fingerprint.is_empty());
    assert!(server.org_read_models.is_empty() && server.containers.is_empty());
    assert!(server.documents.is_empty() && server.projections.documents.is_empty());
    assert!(server.projections.container_key_logs.is_empty());

    let organization = body["organizationId"].as_str().unwrap();
    let taken = world.server()?.org_read_models[organization].clone();
    let mut models = BTreeMap::from([(organization.to_owned(), taken)]);
    std::mem::swap(&mut server.org_read_models, &mut models);
    for body in [&body, &broken] {
        assert_eq!(
            handle_register(&mut server, "laptop", body, NOW).status,
            500
        );
        assert!(server.org_read_models.contains_key(organization));
        assert!(server.accounts.is_empty());
    }

    // A device brings a key that nobody has, and somebody's stays theirs.
    server.org_read_models.clear();
    let device_key = "/initialUserDeviceState/link/addedDeviceKeys/0/signingPublicKey";
    let public_key = body.pointer(device_key).and_then(Value::as_str).unwrap();
    let public_key = decode_canonical_base64(public_key).unwrap();
    let fingerprint = server.register_signing_key("somebody", &public_key);
    let mut same_key = body.clone();
    *same_key.pointer_mut(device_key).unwrap() = body["signingPublicKey"].clone();
    for body in [&body, &same_key] {
        let refused = handle_register(&mut server, "laptop", body, NOW);
        assert_eq!(refused.status, 400);
        let error: Value = serde_json::from_slice(&refused.body).unwrap();
        let error = error["error"].as_str().unwrap();
        assert!(error.ends_with("is already registered"), "{error}");
    }
    assert_eq!(server.user_by_fingerprint[&fingerprint], "somebody");

    server = SimServer::default();
    for status in [200, 409] {
        let answer = handle_register(&mut server, "laptop", &body, NOW);
        assert_eq!(answer.status, status);
    }
    Ok(())
}

#[test]
fn a_refused_folder_leaves_no_key_in_the_log() -> Result<(), SimError> {
    let (mut world, _, [plans]) = registered(0x57, ["Plans"])?;
    world.settle()?;
    let registration = sent_body(&world, "POST /auth/register")?;
    let folder = sent_body(&world, "POST /containers/with-metadata-document")?;
    let user = registration["userId"].as_str().unwrap();
    let mut broken = folder.clone();
    broken["metadataDocument"]["event"] = Value::Null;

    let mut server = SimServer::default();
    handle_register(&mut server, "laptop", &registration, NOW);
    for (body, answered, logged) in [(&broken, false, 0), (&folder, true, 1)] {
        let answer = handle_create_container_with_metadata(&mut server, "laptop", user, body, NOW);
        assert_eq!(answer.status == 200, answered);
        let log = server.projections.container_key_logs.get(&plans);
        assert_eq!(log.map_or(0, Vec::len), logged);
    }
    let path = format!("/containers/{plans}/kek-log");
    // A folder without a log, which a test wrote into the server, has its key.
    let epochs = |server: &SimServer| {
        let answer = handle_key_log_route(server, user, &path).unwrap();
        let body: Value = serde_json::from_slice(&answer.body).unwrap();
        body["epochs"].as_array().unwrap().clone()
    };
    let logged = epochs(&server);
    server.projections.container_key_logs.clear();
    assert_eq!((logged.len(), epochs(&server) == logged), (1, true));
    server.containers.get_mut(&plans).unwrap().revoked = true;
    for tracked in [true, false] {
        if !tracked {
            server.container_write_grants.clear();
            server.container_access_levels.clear();
            server.container_group_grants.clear();
        }
        assert_eq!(server.has_tracked_container_grants(), tracked);
        let answer = handle_key_log_route(&server, user, &path).unwrap();
        assert_eq!(answer.status, 403);
    }
    Ok(())
}

/// Another API is logged like the simulated one, and out of reach for a device
/// that is offline.
#[test]
fn another_api_is_logged_and_lost_offline() -> Result<(), SimError> {
    let other = Arc::new(Mutex::new(SimServer::default()));
    let (server, clock) = (Arc::clone(&other), SimClock::new_root(START_MS));
    let api = AppApi::at(&format!("{SIM_API_ORIGIN}/"), move || {
        let port = SimHttpPort::new("any".to_owned(), Arc::clone(&server), clock.clone());
        Ok(Box::new(port))
    });
    let mut world = AppWorld::register(0x58, &["laptop", "phone"], START_MS, &api)?;
    world.start_all()?;
    sent_body(&world, "POST /auth/register")?;

    let phone = world.device("phone")?;
    phone.go_offline()?;
    let reached = other.lock().unwrap().requests.mark();
    let request = HttpRequest {
        method: HttpMethod::Get,
        url: format!("{SIM_API_ORIGIN}/auth/device-state"),
        headers: Vec::new(),
        body: Vec::new(),
    };
    let lost = phone.network.http().send(&request);
    assert!(matches!(lost, Err(PortError::Network(_))));
    let arrived = other.lock().unwrap().requests.since(reached, "any");
    assert_eq!(arrived.len(), 0);
    let sent = world
        .server()?
        .requests
        .since(RequestMark::default(), "phone");
    assert_eq!(sent.last().unwrap().outcome, SimRequestOutcome::Unreachable);
    Ok(())
}

fn explorer(folder: &str) -> pb::ExplorerSliceParams {
    pb::ExplorerSliceParams {
        organization_id: None,
        container_id: Some(folder.to_owned()),
        search_query: None,
        limit: None,
    }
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
    let shown = world.device(device)?.slice(explorer(folder))?.state;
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
