//! The way back of a removed folder is crossed by another removal, or cut short.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::container_restorations::list_owed_container_restorations;
use tearleads_client::repos::containers::{get_container, quarantine_containers_discovery};

use tearleads_proto::engine::v1 as pb;

use crate::auth::tests_remote_auth_ops::setup_sync;
use crate::documents::tests_child_projection_fixtures::{
    build_container_fixture, build_container_fixture_impl, projection_batch,
};
use crate::host_bridge::{HostRng, HostStoragePort};
use crate::session_state::WasmEngineState;
use crate::sync::intents::tests_intent_replay_extra::upsert_synced_ctr;
use crate::sync::recovery::tests_root_membership::{
    T0, T1, root_upgrade_batch_response, seed_synced_ctr, step_until_parent_lanes_request,
};
use crate::sync::recovery::tests_root_membership_sweep::paired_batch_resp;
use crate::sync::tests_live_sync::{ORG_ID, setup_authed_engine};
use crate::sync::tests_live_sync_fixtures::LiveActor;
use crate::test_host::{
    NativeCallbackHost, deliver_http_json_proto, find_proto_http, sync_request_crawl_proto,
    sync_set_online_proto, sync_step_proto,
};

fn root_lane(body: &Value) -> Option<&Value> {
    body["lanes"]
        .as_array()?
        .iter()
        .find(|lane| lane["laneId"] == "root")
}

/// The next request after `step`, which may have to be asked for.
fn next_request(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    step: &pb::SyncStatus,
) -> (u64, String, Value) {
    if let Some((id, _, url, body)) = find_proto_http(step) {
        return (id, url, body);
    }
    let step = sync_step_proto(host, state);
    let (id, _, url, body) = find_proto_http(&step).expect("sendHttp");
    (id, url, body)
}

/// Answers the device that there is nothing new until it sends a `wanted` request.
fn request_for(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    mut step: pb::SyncStatus,
    wanted: impl Fn(&str, &Value) -> bool,
) -> (u64, Value) {
    let mut seen = Vec::new();
    for _ in 0..20 {
        let (id, url, body) = next_request(host, state, &step);
        if wanted(&url, &body) {
            return (id, body);
        }
        let nothing = if url.ends_with("/containers/parent-lanes/query") {
            paired_batch_resp(&body, &[])
        } else if url.contains("/organization-memberships") {
            json!({ "memberships": [], "revision": "rev-0" })
        } else {
            json!({ "results": [] })
        };
        step = deliver_http_json_proto(host, state, id, 200, &nothing);
        seen.push(url);
    }
    panic!("only {seen:?}");
}

#[test]
fn a_page_overtaken_by_a_removal_is_asked_for_again() {
    let (host, mut state) = setup_sync(true);
    seed_synced_ctr(&host, &mut state, "org-root", None, "admin", true, None);
    let owed = || {
        let found = list_owed_container_restorations(&mut HostStoragePort::new(&host)).unwrap();
        found.len()
    };

    let _ = sync_request_crawl_proto(&host, &mut state, None, None);
    let (id, _, body) = step_until_parent_lanes_request(&host, &mut state);
    assert!(root_lane(&body).is_some(), "{body}");
    let mut storage = HostStoragePort::new(&host);
    let removed = quarantine_containers_discovery(&mut storage, &[("org-root", T0)]).unwrap();
    assert_eq!(removed, ["org-root"]);

    // The page is from before the removal, so it asks for no read of the folder.
    let page = root_upgrade_batch_response(&body);
    let step = deliver_http_json_proto(&host, &mut state, id, 200, &page);
    assert_eq!(owed(), 0);
    let (id, _, again) = next_request(&host, &mut state, &step);
    let (first, second) = (root_lane(&body).unwrap(), root_lane(&again));
    assert_eq!(
        second.expect("the same page")["watermark"],
        first["watermark"]
    );

    // This one was asked for after it. Its mark or level shows nothing either.
    let page = root_upgrade_batch_response(&again);
    assert_eq!(page["results"][0]["page"]["nextWatermark"]["updatedAt"], T1);
    let _ = deliver_http_json_proto(&host, &mut state, id, 200, &page);
    assert_eq!(owed(), 1);
    let shown = get_container(&mut HostStoragePort::new(&host), "org-root").unwrap();
    assert!(shown.is_none());
}

/// The device goes offline after one folder was shown, while it reads who signed
/// the next one. The first is not read again, so what it owes must not be lost.
#[test]
fn a_folder_shown_before_the_run_is_cut_short_still_has_its_folders_listed() {
    const FOLDER_QUERY: &str = "/containers/writer-projections/query";
    let ids = ["ctr-known-signer", "ctr-other-signer"];
    let (host, mut state, actor) = setup_authed_engine(true);
    for id in ids {
        upsert_synced_ctr(&host, &mut state, id, None, id, None);
    }
    let removed = ids.map(|id| (id, T0));
    let mut storage = HostStoragePort::new(&host);
    assert_eq!(
        quarantine_containers_discovery(&mut storage, &removed).unwrap(),
        ids
    );

    let step = sync_request_crawl_proto(&host, &mut state, None, None);
    let (id, body) = request_for(&host, &mut state, step, |_, body| root_lane(body).is_some());
    let mut page = root_upgrade_batch_response(&body);
    let lanes = page["results"].as_array_mut().unwrap();
    let root = lanes
        .iter_mut()
        .find(|lane| lane["laneId"] == "root")
        .unwrap();
    let row = root["page"]["items"][0].clone();
    let rows = ids.map(|id| {
        let mut row = row.clone();
        row["id"] = json!(id);
        row["organizationId"] = json!(ORG_ID);
        row["metadataDocumentId"] = json!(format!("meta-{id}"));
        row
    });
    root["page"]["items"] = json!(rows);
    root["page"]["nextWatermark"]["id"] = json!(ids[1]);
    let step = deliver_http_json_proto(&host, &mut state, id, 200, &page);

    let (id, body) = request_for(&host, &mut state, step, |url, _| {
        url.ends_with(FOLDER_QUERY)
    });
    assert_eq!(body["containerIds"], json!(ids));
    let stranger = LiveActor::new(99, ORG_ID, "stranger", "dev-stranger");
    let mut rng = HostRng::new(&host);
    let first = build_container_fixture(&mut rng, ORG_ID, ids[0], &actor);
    let second = build_container_fixture_impl(
        &mut rng,
        ORG_ID,
        ids[1],
        None,
        None,
        &stranger,
        Some(&actor),
    );
    let mut answer = projection_batch(ORG_ID, &[&first, &second]);
    let first = projection_batch(ORG_ID, &[&first])["results"][0].clone();
    answer["results"].as_array_mut().unwrap().insert(0, first);
    let step = deliver_http_json_proto(&host, &mut state, id, 200, &answer);
    let (_, url, _) = next_request(&host, &mut state, &step);
    assert!(url.contains("stranger"), "{url}");
    let mut shown = |id| get_container(&mut storage, id).unwrap().is_some();
    assert_eq!(ids.map(&mut shown), [true, false]);

    let offline = sync_set_online_proto(&host, &mut state, false);
    assert!(
        offline.effects.iter().any(|e| matches!(
            &e.effect,
            Some(pb::host_effect::Effect::InvalidateSlices(s))
                if s.slice_keys.iter().any(|k| k == "containers")
        )),
        "{offline:?}"
    );
    let online = sync_set_online_proto(&host, &mut state, true);
    let its_lane = format!("parent:{}", ids[0]);
    let _ = request_for(&host, &mut state, online, |_, body| {
        let lanes = body["lanes"].as_array();
        lanes.is_some_and(|lanes| lanes.iter().any(|lane| lane["laneId"] == its_lane))
    });
}
