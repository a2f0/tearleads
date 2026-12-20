//! A folder is removed while the listing that names it is on its way.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::container_restorations::list_owed_container_restorations;
use tearleads_client::repos::containers::{get_container, quarantine_containers_discovery};

use crate::host_bridge::HostStoragePort;
use crate::session_state::WasmEngineState;
use crate::test_host::NativeCallbackHost;
use crate::tests_remote_auth_ops::{call_ok, deliver_json, first_http, setup_sync};
use crate::tests_root_membership::{
    T0, T1, root_upgrade_batch_response, seed_synced_ctr, step_until_parent_lanes_request,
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
    step: Value,
) -> (u64, Value) {
    let waits = |step: &Value| {
        step["effects"]
            .as_array()
            .is_some_and(|all| all.iter().any(|effect| effect["type"] == "sendHttp"))
    };
    let step = if waits(&step) {
        step
    } else {
        call_ok(host, state, "syncStep", &json!({}))
    };
    let (id, _, _, body) = first_http(&step);
    (id, body)
}

#[test]
fn a_page_overtaken_by_a_removal_is_asked_for_again() {
    let (host, mut state) = setup_sync(true);
    seed_synced_ctr(&host, &mut state, "org-root", None, "admin", true, None);
    let owed = || {
        let found = list_owed_container_restorations(&mut HostStoragePort::new(&host)).unwrap();
        found.len()
    };

    let _ = call_ok(&host, &mut state, "syncRequestCrawl", &json!({}));
    let (id, _, body) = step_until_parent_lanes_request(&host, &mut state);
    assert!(root_lane(&body).is_some(), "{body}");
    let mut storage = HostStoragePort::new(&host);
    let removed = quarantine_containers_discovery(&mut storage, &[("org-root", T0)]).unwrap();
    assert_eq!(removed, ["org-root"]);

    // The page is from before the removal, so it asks for no read of the folder.
    let page = root_upgrade_batch_response(&body);
    let step = deliver_json(&host, &mut state, id, 200, &page);
    assert_eq!(owed(), 0);
    let (id, again) = next_request(&host, &mut state, step);
    let (first, second) = (root_lane(&body).unwrap(), root_lane(&again));
    assert_eq!(
        second.expect("the same page")["watermark"],
        first["watermark"]
    );

    // This one was asked for after it. Its mark or level shows nothing either.
    let page = root_upgrade_batch_response(&again);
    assert_eq!(page["results"][0]["page"]["nextWatermark"]["updatedAt"], T1);
    let _ = deliver_json(&host, &mut state, id, 200, &page);
    assert_eq!(owed(), 1);
    let shown = get_container(&mut HostStoragePort::new(&host), "org-root").unwrap();
    assert!(shown.is_none());
}
