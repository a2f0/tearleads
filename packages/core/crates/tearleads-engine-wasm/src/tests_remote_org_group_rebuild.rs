//! Rebuild policy-cache clear deferral while a tape-replayed group mutation is
//! in flight: the in-flight mutation must finish without diverging, and the
//! deferred clear must flush immediately once it settles (including across a
//! brief offline drop and reconnect).
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};

use crate::tests_intent_replay_and_seed::rebuild_policy_caches::{count_rows, try_proto_refresh};
use crate::tests_live_sync_fixtures::call_ok;
use crate::tests_proto_dispatch::ProtoHarness;

use super::{Groups, ORG_ID, create};

fn start_deferred_group_rebuild() -> (Groups, Value, i64) {
    let mut groups = Groups::new();
    let asked = groups.ask("createGroup", &create(&[&groups.folder]));
    assert!(
        groups
            .state
            .sync
            .as_ref()
            .unwrap()
            .driver
            .has_open_policy_consumer(),
        "expected in-flight createGroup tape"
    );
    let mut harness = ProtoHarness {
        host: groups.host,
        state: groups.state,
    };
    let bundles_before = count_rows(&harness, "principal_policy_bundles");
    assert!(bundles_before >= 3);
    harness
        .state
        .sync
        .as_mut()
        .unwrap()
        .engine
        .held_citations_mut()
        .insert_directory_payload("f".repeat(64), json!({ "organizationId": ORG_ID }));
    let _ = try_proto_refresh(&mut harness, None, true).unwrap();
    assert_eq!(
        count_rows(&harness, "principal_policy_bundles"),
        bundles_before
    );
    groups.host = harness.host;
    groups.state = harness.state;
    (groups, asked, bundles_before)
}

fn assert_deferred_clear_flushed(harness: &ProtoHarness) {
    assert_eq!(count_rows(harness, "principal_policy_bundles"), 0);
    assert_eq!(count_rows(harness, "principal_policy_bundle_references"), 0);
    assert!(count_rows(harness, "principal_policy_checkpoints") >= 3);
    let sync = harness.state.sync.as_ref().unwrap();
    assert!(sync.pending_policy_cache_clear.is_idle());
    assert!(sync.executor.as_ref().unwrap().group_policies().is_empty());
    assert!(sync.engine.held_citations().directories.is_empty());
}

#[test]
fn rebuild_defers_policy_clear_until_inflight_group_commit_tape_finishes() {
    let (mut groups, asked, _) = start_deferred_group_rebuild();
    assert_eq!(
        groups
            .state
            .sync
            .as_ref()
            .unwrap()
            .engine
            .held_citations()
            .directories
            .len(),
        1
    );
    let committed = groups.accept(&asked);
    assert_eq!(committed.method, "POST");
    let harness = ProtoHarness {
        host: groups.host,
        state: groups.state,
    };
    assert_deferred_clear_flushed(&harness);
    assert!(
        harness
            .state
            .sync
            .as_ref()
            .unwrap()
            .driver
            .has_discovery_http_in_flight(),
        "expected Rebuild root parent-lane crawl to start after deferred clear flushed"
    );
}

#[test]
fn deferred_rebuild_policy_clear_survives_offline_and_flushes_on_reconnect() {
    let (groups, _asked, bundles_before) = start_deferred_group_rebuild();
    let mut harness = ProtoHarness {
        host: groups.host,
        state: groups.state,
    };
    for online in [false, true] {
        let _ = call_ok(
            &harness.host,
            &mut harness.state,
            "syncSetOnline",
            &json!({ "online": online }),
        );
        if !online {
            assert_eq!(
                count_rows(&harness, "principal_policy_bundles"),
                bundles_before
            );
            assert!(
                !harness
                    .state
                    .sync
                    .as_ref()
                    .unwrap()
                    .pending_policy_cache_clear
                    .is_idle()
            );
        }
    }
    assert_deferred_clear_flushed(&harness);
}

fn start_concurrent_read(harness: &mut ProtoHarness) -> u64 {
    let read = call_ok(
        &harness.host,
        &mut harness.state,
        "remoteAuthWorkflow",
        &json!({ "operation": "listSessions" }),
    );
    crate::tests_live_sync_fixtures::find_http_effect(&read)
        .expect("listSessions request")
        .0
}

fn finish_concurrent_read(harness: &mut ProtoHarness, req_id: u64) -> Value {
    crate::tests_live_sync_fixtures::deliver_http_json(
        &harness.host,
        &mut harness.state,
        req_id,
        200,
        &json!({ "sessions": [] }),
    )
}

#[test]
fn deferred_clear_during_concurrent_read_does_not_arm_zero_delay_timer() {
    let (host, state, _actor) = crate::tests_live_sync::setup_authed_engine(true);
    let mut harness = ProtoHarness { host, state };
    let crawl = call_ok(
        &harness.host,
        &mut harness.state,
        "syncRefreshRootLane",
        &json!({ "confirmRootChildListing": false }),
    );
    let (crawl_req_id, ..) =
        crate::tests_live_sync_fixtures::find_http_effect(&crawl).expect("crawl request");
    let _ = crate::tests_live_sync_fixtures::deliver_http_json(
        &harness.host,
        &mut harness.state,
        crawl_req_id,
        503,
        &json!({ "error": "transient" }),
    );
    harness.host.advance_ms(60_000);

    let read_req_id = start_concurrent_read(&mut harness);
    assert!(
        harness
            .state
            .sync
            .as_ref()
            .unwrap()
            .driver
            .has_open_policy_consumer()
    );

    let res = try_proto_refresh(&mut harness, None, true).unwrap();
    let effects = res.status.unwrap().effects;
    let has_zero_timer = effects.iter().any(|e| {
        matches!(
            e.effect,
            Some(tearleads_proto::engine::v1::host_effect::Effect::ScheduleTimer(ref t))
                if t.delay_ms == 0
        )
    });
    assert!(
        !has_zero_timer,
        "must not arm a 0ms timer loop: {effects:?}"
    );

    let _ = finish_concurrent_read(&mut harness, read_req_id);
    assert!(
        harness
            .state
            .sync
            .as_ref()
            .unwrap()
            .pending_policy_cache_clear
            .is_idle()
    );
}

#[test]
fn failed_deferred_clear_records_lane_error_and_direct_clear_clears_it() {
    use crate::host_bridge::HostStoragePort;
    use tearleads_client::ports::{SqlQuery, StoragePort};

    let (host, state, _actor) = crate::tests_live_sync::setup_authed_engine(true);
    let mut harness = ProtoHarness { host, state };
    let read_req_id = start_concurrent_read(&mut harness);
    let _ = try_proto_refresh(&mut harness, None, true).unwrap();

    {
        let mut storage = HostStoragePort::new(&harness.host);
        let _ = storage
            .exec(&SqlQuery {
                sql: r#"DROP TABLE "principal_history_stages""#.to_owned(),
                bindings: Vec::new(),
            })
            .unwrap();
    }
    let after = finish_concurrent_read(&mut harness, read_req_id);
    assert!(
        after["lastLaneErrors"]["policy_cache_clear"]
            .as_str()
            .is_some(),
        "expected policy_cache_clear lane failure: {after}"
    );
    assert_eq!(after["rootRefreshInProgress"], false);

    let _ = call_ok(
        &harness.host,
        &mut harness.state,
        "migrateSchema",
        &json!({}),
    );
    let recovered = call_ok(
        &harness.host,
        &mut harness.state,
        "syncRefreshRootLane",
        &json!({ "clearPrincipalPolicyCaches": true, "confirmRootChildListing": true }),
    );
    assert!(recovered["lastLaneErrors"]["policy_cache_clear"].is_null());
}
