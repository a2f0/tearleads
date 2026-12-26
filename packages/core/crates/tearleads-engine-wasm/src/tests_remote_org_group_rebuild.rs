//! Rebuild policy-cache clear deferral while a tape-replayed group mutation is
//! in flight: the in-flight mutation must finish without diverging, and the
//! deferred clear must flush immediately once it settles.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_proto::engine::v1::{SyncRefreshRootLaneRequest, SyncRefreshRootLaneResponse};

use crate::host_bridge::HostStoragePort;
use crate::tests_proto_dispatch::ProtoHarness;

use super::{Groups, ORG_ID, create};

fn count_rows(engine: &ProtoHarness, table: &str) -> i64 {
    let mut storage = HostStoragePort::new(&engine.host);
    let res = storage
        .exec(&SqlQuery {
            sql: format!(r#"SELECT COUNT(*) AS n FROM "{table}""#),
            bindings: Vec::new(),
        })
        .unwrap();
    match res.rows[0].columns.get("n") {
        Some(SqlValue::Integer(n)) => *n,
        _ => -1,
    }
}

#[test]
fn rebuild_defers_policy_clear_until_inflight_group_commit_tape_finishes() {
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

    // Trigger Rebuild Sync State while the createGroup POST is still in flight.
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
    let _: SyncRefreshRootLaneResponse = harness
        .call(
            "tearleads.engine.v1.EngineSyncService/SyncRefreshRootLane",
            &SyncRefreshRootLaneRequest {
                confirm_root_child_listing: true,
                include_active_root_child_lane: false,
                organization_id: None,
                clear_principal_policy_caches: true,
            },
        )
        .unwrap();

    // Policy bundles must stay intact while the tape is still open so replay cannot diverge.
    assert_eq!(
        count_rows(&harness, "principal_policy_bundles"),
        bundles_before
    );
    assert_eq!(
        harness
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

    // Deliver 200 OK to the in-flight createGroup POST: it commits cleanly without diverging,
    // and pump_effects immediately flushes the deferred policy-cache clear before root crawl.
    groups.host = harness.host;
    groups.state = harness.state;
    let committed = groups.accept(&asked);
    assert_eq!(committed.method, "POST");

    let harness = ProtoHarness {
        host: groups.host,
        state: groups.state,
    };
    assert_eq!(count_rows(&harness, "principal_policy_bundles"), 0);
    assert_eq!(
        count_rows(&harness, "principal_policy_bundle_references"),
        0
    );
    assert!(count_rows(&harness, "principal_policy_checkpoints") >= 3);
    let sync = harness.state.sync.as_ref().unwrap();
    assert!(sync.executor.as_ref().unwrap().group_policies().is_empty());
    assert!(sync.engine.held_citations().directories.is_empty());
    assert!(sync.pending_policy_cache_clear.is_idle());
    assert!(
        sync.driver.has_discovery_http_in_flight(),
        "expected Rebuild root parent-lane crawl to start after deferred clear flushed"
    );
}
