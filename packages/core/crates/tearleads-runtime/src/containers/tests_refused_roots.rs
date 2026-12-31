//! What sync reads and the page shows next to a refused root folder.
//!
//! Only a verified folder is shown there, so sync has to read every listed folder,
//! shown or not. Otherwise a true one could stay hidden for good.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::RefCell;

use serde_json::{Value, json};
use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, advance_access_manifest_checkpoint,
};
use tearleads_proto::engine::v1::{
    ExplorerSliceParams, FavoritesSliceParams, GetSliceSnapshotRequest, GetSliceSnapshotResponse,
    ListContainersRequest, ListContainersResponse, get_slice_snapshot_request,
    get_slice_snapshot_response,
};

use crate::auth::tests_remote_auth_ops::{deliver_json, first_http, setup_sync, sync_step_json};
use crate::containers::tests_remote_purge::{
    CHILD, KEEP, ONLY, PARENT, SHARED, TRASH, drive_purge_tape, setup_trash_tree,
};
use crate::containers::tests_remote_purge_fixtures::build_trash_purge_projections;
use crate::containers::tests_remote_purge_placement::serving;
use crate::documents::tests_foreign_doc_create::seed_local_doc;
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::remote::tests_mutations::{ROOT_ID, upsert_root};
use crate::session_state::WasmEngineState;
use crate::sync::intents::tests_intent_replay_and_seed::wrap_container_projection_batch;
use crate::sync::recovery::tests_root_membership::{
    T0, T1, seed_synced_ctr, step_until_parent_lanes_request,
};
use crate::sync::recovery::tests_root_membership_sweep::{ids_row, paired_batch_resp};
use crate::sync::tests_live_sync::{DEV_ID, USER_ID, setup_authed_engine};
use crate::sync::tests_live_sync_fixtures::{LiveActor, build_doc_projection_fixture};
use crate::sync::tests_wave8b_runtime::init_authed_sync;
use crate::test_host::{
    NativeCallbackHost, call_proto_ok, list_security_incidents_proto,
    record_security_incident_proto,
};
use crate::tests_proto_dispatch::ProtoHarness;

const ABOVE: &str = "ctr-above";
const BELOW: &str = "ctr-below";

/// The device refused a root folder of the organization that both folders are in.
fn refuse_a_root(host: &NativeCallbackHost, state: &mut WasmEngineState) {
    record_security_incident_proto(
        host,
        state,
        "signer_mismatch",
        "organization.founder",
        "container",
        Some("ctr-made-up"),
        Some("org-1"),
    );
}

fn shown_count(host: &NativeCallbackHost, state: &mut WasmEngineState) -> usize {
    call_proto_ok::<_, ListContainersResponse>(
        host,
        state,
        "tearleads.engine.v1.EngineContainerService/ListContainers",
        &ListContainersRequest::default(),
    )
    .containers
    .len()
}

fn page_with(id: &str, parent_id: Option<&str>, has_children: bool) -> Value {
    json!({
        "items": [{
            "id": id, "organizationId": "org-1", "parentId": parent_id,
            "systemSlot": Value::Null, "metadataDocumentId": format!("meta-{id}"),
            "effectiveAccessLevel": "write", "restorationId": Value::Null,
            "hasChildContainers": has_children, "createdAt": T0, "updatedAt": T1,
        }],
        "tombstones": [],
        "hasMore": false,
        "nextWatermark": { "id": id, "updatedAt": T1 },
    })
}

/// The server's answer about folders and notes: [`BELOW`] is in [`ABOVE`].
fn listing_for(body: &Value) -> Value {
    let mut answer = paired_batch_resp(body, &[ids_row(ABOVE, None, "write")]);
    let lanes = body["lanes"].as_array().unwrap();
    let results = answer["results"].as_array_mut().unwrap();
    for (lane, result) in lanes.iter().zip(results) {
        if result.get("idsPage").is_some() || lane.get("parentId").is_none() {
            continue;
        }
        match lane["parentId"].as_str() {
            None => result["page"] = page_with(ABOVE, None, true),
            Some(ABOVE) => result["page"] = page_with(BELOW, Some(ABOVE), false),
            Some(_) => {}
        }
    }
    answer
}

fn sends(step: &Value) -> bool {
    let effects = step["effects"].as_array().unwrap();
    effects.iter().any(|it| it["type"] == "sendHttp")
}

#[test]
fn sync_reads_listed_folders_that_are_not_shown() {
    let (host, mut state) = setup_sync(true);
    refuse_a_root(&host, &mut state);
    let _ = crate::test_host::sync_request_crawl_proto(&host, &mut state, None, None);
    let (mut id, mut url, mut body) = step_until_parent_lanes_request(&host, &mut state);
    for _ in 0..12 {
        let answer = if url.ends_with("/parent-lanes/query") || url.ends_with("/documents/query") {
            listing_for(&body)
        } else {
            json!({ "results": [] })
        };
        let mut step = deliver_json(&host, &mut state, id, 200, &answer);
        if !sends(&step) {
            step = sync_step_json(&host, &mut state);
        }
        if !sends(&step) {
            break;
        }
        (id, _, url, body) = first_http(&step);
    }

    let names = &state.sync.as_ref().unwrap().pending_metadata_syncs;
    for id in [ABOVE, BELOW] {
        assert!(names.values().any(|(folder, _)| folder == id), "{id}");
    }
    assert_eq!(shown_count(&host, &mut state), 0);
}

/// The queue of a launch is lost with it, and the listing only tells what changed.
#[test]
fn a_restart_reads_folders_that_were_never_verified() {
    let host = NativeCallbackHost::open_memory().unwrap();
    let mut state = WasmEngineState::new();
    init_authed_sync(&host, &mut state);
    refuse_a_root(&host, &mut state);
    seed_synced_ctr(&host, &mut state, ABOVE, None, "write", true, None);
    seed_synced_ctr(&host, &mut state, BELOW, Some(ABOVE), "write", false, None);

    let mut restarted = WasmEngineState::new();
    init_authed_sync(&host, &mut restarted);
    let sync = restarted.sync.as_mut().unwrap();
    sync.enqueue_durable_discovery_syncs(&mut HostStoragePort::new(&host));
    let scheduler = sync.engine.scheduler();
    let queued = scheduler.peek_ready_doc_lanes(host.now_ms(), "", 31);
    for id in [ABOVE, BELOW] {
        let found = queued
            .iter()
            .any(|(is_name, folder, _)| *is_name && folder == id);
        assert!(found, "{id}: {queued:?}");
    }
    assert_eq!(shown_count(&host, &mut restarted), 0);
}

fn slice(
    page: &mut ProtoHarness,
    params: get_slice_snapshot_request::Params,
) -> get_slice_snapshot_response::State {
    let request = GetSliceSnapshotRequest {
        params: Some(params),
    };
    let method = "tearleads.engine.v1.EngineSliceService/GetSliceSnapshot";
    let answer: GetSliceSnapshotResponse = page.call(method, &request).unwrap();
    answer.state.unwrap()
}

fn favorites(page: &mut ProtoHarness) -> Vec<String> {
    let params = FavoritesSliceParams {
        container_ids: vec![ABOVE.to_owned()],
        document_local_ids: Vec::new(),
    };
    let params = get_slice_snapshot_request::Params::Favorites(params);
    let get_slice_snapshot_response::State::Favorites(found) = slice(page, params) else {
        panic!("not the favorites")
    };
    found.containers.into_iter().map(|it| it.id).collect()
}

/// The folders that the page lists, and those that the explorer's search finds.
fn listed_and_found(page: &mut ProtoHarness) -> [Vec<String>; 2] {
    let method = "tearleads.engine.v1.EngineContainerService/ListContainers";
    let answer: ListContainersResponse = page
        .call(method, &ListContainersRequest::default())
        .unwrap();
    let mut params = ExplorerSliceParams::default();
    params.search_query = Some("ctr".to_owned());
    let params = get_slice_snapshot_request::Params::Explorer(params);
    let get_slice_snapshot_response::State::Explorer(explorer) = slice(page, params) else {
        panic!("not the explorer")
    };
    let listed = answer.containers.into_iter().map(|it| it.id).collect();
    [listed, explorer.search_container_ids].map(|mut ids: Vec<String>| {
        ids.sort();
        ids
    })
}

fn verify(host: &NativeCallbackHost, id: &str) {
    let checkpoint = AccessManifestCheckpoint {
        object_kind: "container".to_owned(),
        organization_id: "org-1".to_owned(),
        object_id: id.to_owned(),
        epoch: 1,
        manifest_hash: "hash".to_owned(),
        updated_at: T1.to_owned(),
    };
    let mut storage = HostStoragePort::new(host);
    let _ = advance_access_manifest_checkpoint(&mut storage, &checkpoint).unwrap();
}

/// Favorites name a folder by its ID, and no list of folders is asked for it.
#[test]
fn a_hidden_folder_is_no_favorite_until_it_is_verified() {
    let mut page = ProtoHarness::open_migrated().unwrap();
    seed_synced_ctr(
        &page.host,
        &mut page.state,
        ABOVE,
        None,
        "write",
        true,
        None,
    );
    assert_eq!(favorites(&mut page), [ABOVE]);
    refuse_a_root(&page.host, &mut page.state);
    assert_eq!(favorites(&mut page), Vec::<String>::new());

    verify(&page.host, ABOVE);
    assert_eq!(favorites(&mut page), [ABOVE]);
}

/// Neither the list of folders nor the search names a folder of a refused root, nor
/// what is in it.
#[test]
fn a_hidden_folder_is_not_listed_or_found_until_it_is_verified() {
    let mut page = ProtoHarness::open_migrated().unwrap();
    for (id, parent) in [(ABOVE, None), (BELOW, Some(ABOVE))] {
        seed_synced_ctr(&page.host, &mut page.state, id, parent, "write", true, None);
    }
    let both = [[ABOVE, BELOW]; 2];
    assert_eq!(listed_and_found(&mut page), both);
    refuse_a_root(&page.host, &mut page.state);
    let nothing: [Vec<String>; 2] = Default::default();
    assert_eq!(listed_and_found(&mut page), nothing);

    for id in [ABOVE, BELOW] {
        verify(&page.host, id);
    }
    assert_eq!(listed_and_found(&mut page), both);
}

fn has_incident(host: &NativeCallbackHost, state: &mut WasmEngineState) -> bool {
    !list_security_incidents_proto(host, state).is_empty()
}

fn reads_folders_again(step: &tearleads_proto::engine::v1::SyncStatus) -> bool {
    step.effects.iter().any(|eff| {
        matches!(
            &eff.effect,
            Some(tearleads_proto::engine::v1::host_effect::Effect::InvalidateSlices(s))
                if s.slice_keys == crate::slice_dirty::CONTAINER_SLICES
        )
    })
}

/// The first to find out about a folder may be a note that waits for it.
#[test]
fn a_refused_replay_makes_the_page_read_its_folders_again() {
    let (host, mut state, _) = setup_authed_engine(true);
    upsert_root(&host, &mut state);
    let note = "00000000-0000-4000-8000-0000000000e5";
    seed_local_doc(&host, &mut state, note, "Waiting note");
    let step = crate::test_host::sync_step_proto(&host, &mut state);
    let req = crate::test_host::find_send_http_effect(&step).expect("folder query");
    let (request_id, url) = (req.request_id, req.url.clone());
    assert!(
        url.contains("/containers/writer-projections/query"),
        "{url}"
    );

    let there = LiveActor::new(7, "org-elsewhere", USER_ID, DEV_ID);
    let document = "30000000-0000-4000-8000-0000000000e5";
    let served = build_doc_projection_fixture(&host, "org-elsewhere", ROOT_ID, document, &there);
    let answer = wrap_container_projection_batch(&served.projection, ROOT_ID);
    let refused =
        crate::test_host::deliver_http_json_proto(&host, &mut state, request_id, 200, &answer);
    assert!(has_incident(&host, &mut state), "{refused:?}");
    assert!(reads_folders_again(&refused), "{refused:?}");
}

/// Or the user empties the Trash, and the path of a note in it is refused.
#[test]
fn a_refused_deletion_makes_the_page_read_its_folders_again() {
    let (host, mut state, actor) = setup_authed_engine(true);
    let ids = [TRASH, KEEP, PARENT, CHILD, SHARED, ONLY];
    setup_trash_tree(&host, &mut state, ids);
    let path = [ROOT_ID, TRASH, PARENT, CHILD, KEEP];
    let notes = (SHARED, ONLY, &[][..]);
    let no_slot = (None, false);
    let there = build_trash_purge_projections(&host, "org-elsewhere", path, notes, no_slot, &actor);
    let proof = RefCell::new(None);
    let mock = serving(&there, &proof);
    let start = crate::test_host::start_purge_rpc_proto(
        &host,
        &mut state,
        &crate::test_host::PurgeRpc::empty_trash(TRASH),
    );
    let (end, requests) = drive_purge_tape(&host, &mut state, start, &mock);
    let result = crate::test_host::last_remote_workflow_result(&end);
    assert_eq!(
        result.kind(),
        tearleads_proto::engine::v1::RemoteWorkflowKind::ContainerDeletePurge,
        "{end:?}"
    );
    assert!(!result.ok, "{end:?}");
    let deletes = |it: &String| !it.starts_with("READ:");
    assert!(!requests.iter().any(deletes), "{requests:?}");
    assert!(has_incident(&host, &mut state), "{end:?}");
    assert!(reads_folders_again(&end), "{end:?}");
}
