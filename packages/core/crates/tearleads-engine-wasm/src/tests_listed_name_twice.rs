//! A listing that gives two folders the same name document.

#![allow(clippy::unwrap_used)]

use serde_json::{Value, json};
use tearleads_client::repos::containers::{get_container, upsert_container};
use tearleads_engine::editing::CONTAINER_METADATA_APP_KIND;

use crate::WasmEngineState;
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::test_host::NativeCallbackHost;
use crate::tests_intent_replay_extra::upsert_synced_ctr;
use crate::tests_listed_roles::{
    FOLDER_ID, LISTED_NAME, SLOT, ask_for_listing, listed_folders, read_signed_head,
};
use crate::tests_live_sync::setup_authed_engine;
use crate::tests_live_sync_fixtures::{deliver_http_json, find_http_effect};
use crate::tests_mutations::ROOT_ID;

const OTHER_ID: &str = "40000000-0000-4000-8000-0000000000e1";

fn read_listing(folders: &[(&str, Option<&str>)]) -> (NativeCallbackHost, WasmEngineState, Value) {
    let (host, mut state, _actor) = setup_authed_engine(true);
    upsert_synced_ctr(&host, &mut state, ROOT_ID, None, "Root", None);
    let asked = ask_for_listing(&host, &mut state);
    let (request, _, _, _) = find_http_effect(&asked).unwrap();
    let status = deliver_http_json(&host, &mut state, request, 200, &listed_folders(folders));
    (host, state, status)
}

/// Answers a listing of documents with an empty page for every folder.
fn no_documents(request: &Value) -> Value {
    let lanes = request["lanes"].as_array().unwrap();
    let page = json!({
        "items": [], "tombstones": [], "hasMore": false, "nextWatermark": null
    });
    let results: Vec<Value> = lanes
        .iter()
        .map(|lane| json!({ "laneId": lane["laneId"], "page": page }))
        .collect();
    json!({ "results": results })
}

#[test]
fn a_refresh_ends_once_both_roles_are_checked() {
    let claimed = [(FOLDER_ID, Some(SLOT)), (OTHER_ID, Some("sys_v1_trash"))];
    let (host, mut state, mut status) = read_listing(&claimed);
    assert_eq!(status["rootListingConfirmed"], false);
    for (folder, _) in claimed {
        read_signed_head(&host, folder, LISTED_NAME);
    }
    // The folders' documents are listed first, then each name is asked for.
    while let Some((request, _, url, body)) = find_http_effect(&status) {
        let (code, answer) = if url.ends_with("/containers/documents/query") {
            (200, no_documents(&body))
        } else {
            (404, Value::Null)
        };
        status = deliver_http_json(&host, &mut state, request, code, &answer);
    }
    let refresh = &state.sync.as_ref().unwrap().root_listing_refresh;
    assert!(refresh.is_confirmed(), "{refresh:?}");
}

/// Two listings can give a folder different name documents. The request for the
/// first one then ends without an answer, and says nothing about the role.
#[test]
fn a_refresh_waits_for_the_name_that_replaced_another() {
    let (host, mut state, status) = read_listing(&[(FOLDER_ID, Some(SLOT))]);
    assert_eq!(status["rootRefreshInProgress"], true, "{status}");
    let mut storage = HostStoragePort::new(&host);
    let mut folder = get_container(&mut storage, FOLDER_ID).unwrap().unwrap();
    folder.metadata_document_id = Some("name-of-a-later-listing".to_owned());
    upsert_container(&mut storage, &folder).unwrap();

    let sync = state.sync.as_mut().unwrap();
    sync.on_container_name_synced(&host, FOLDER_ID, LISTED_NAME, host.now_ms());
    assert!(sync.root_listing_refresh.is_refresh_in_progress());

    // That one cannot be read either.
    sync.on_container_name_synced(&host, FOLDER_ID, "name-of-a-later-listing", host.now_ms());
    assert!(!sync.root_listing_refresh.is_refresh_in_progress());
    assert!(!sync.root_listing_refresh.is_confirmed());
}

/// The server refuses a request that names a folder twice.
#[test]
fn a_folder_that_waits_for_two_names_is_asked_for_once() {
    let (host, mut state, _status) = read_listing(&[(FOLDER_ID, Some(SLOT))]);
    let sync = state.sync.as_mut().unwrap();
    let warm = json!({ "containerId": ROOT_ID });
    let _ = sync
        .engine
        .held_citations_mut()
        .insert_kek_level(warm)
        .unwrap();
    let ready = ["name-of-an-earlier-listing", LISTED_NAME]
        .map(|name| (true, FOLDER_ID.to_owned(), name.to_owned()));
    let asked = sync.select_meta_prefetch_targets(
        &host,
        CONTAINER_METADATA_APP_KIND,
        ROOT_ID,
        "name-of-the-root",
        &ready,
    );
    assert_eq!(asked, [(FOLDER_ID.to_owned(), LISTED_NAME.to_owned())]);
}

/// The folder that really has the name is read too.
#[test]
fn a_claimed_role_does_not_replace_the_request_for_the_owner() {
    let (_host, state, _status) = read_listing(&[(OTHER_ID, None), (FOLDER_ID, Some(SLOT))]);
    let scheduler = state.sync.as_ref().unwrap().engine.scheduler();
    let lanes = format!("{scheduler:?}");
    for folder in [OTHER_ID, FOLDER_ID] {
        let asked = format!("MetadataDocumentSync {{ container_id: \"{folder}\"");
        assert!(lanes.contains(&asked), "{folder} in {lanes}");
    }
}
