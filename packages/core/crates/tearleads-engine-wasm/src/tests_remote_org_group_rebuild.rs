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
