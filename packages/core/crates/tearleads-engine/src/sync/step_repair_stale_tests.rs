//! The sync lane gives no key to a container from a state older than the one this
//! device has verified, whether the server sent it or the lane kept it.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeSet;

use serde_json::{Value, json};
use tearleads_client::ports::HttpRequest;
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::KeyingVerificationCode;

use crate::blobs::PureRustBulkCrypto;
use crate::sync_container_query_helpers::{
    encode_container_query_response, share_container_with_writer,
};
use crate::sync_container_stale_projection_helpers::{
    NOW, World, assert_refused, folder_in, opened_by_bob,
};
use crate::sync_container_test_helpers::{
    DynamicMockHttp, SplitMixRng, UserActor, authed_mock_client, status_resp,
};
use crate::test_support::FixedClock;

use super::executor::DefaultSyncLaneExecutor;
use super::projections_wire::HeldProjectionCitations;
use super::step_http::run_step_machine_blocking;
use super::step_projection_checkpoints::accept_container_projection;
use super::step_repair::RepairDocumentAncestorsStep;

pub(super) fn lane_of(user: &UserActor) -> DefaultSyncLaneExecutor {
    DefaultSyncLaneExecutor::new(user.author.clone(), user.caller_keys(), "documents", 7)
}

/// A document can name a newer state of a container than the lane has cached.
#[test]
fn a_cached_container_behind_the_verified_state_is_not_used() {
    let mut world = World::up_to_date();
    let mut exec = lane_of(&world.alice);
    for (cached, used) in [(&world.child_shared, false), (&world.child_current, true)] {
        exec.prime_verified_container_projection("ctr-child".to_owned(), cached.clone());
        let found = exec
            .cached_container_projection(&mut world.db, "ctr-child")
            .unwrap();
        assert_eq!(found.is_some(), used);
    }
}

/// The server asks for a rekey of the folder below too, and sends it.
#[test]
fn an_older_folder_served_for_a_carried_rekey_gets_no_key() {
    let mut world = World::up_to_date();
    let mut rng = SplitMixRng(0xF0DE);
    let folder = folder_in(&mut rng, &world.child_current, "ctr-folder", &world.alice);
    let (shared, _) = share_container_with_writer(&mut rng, &folder, &world.alice, &world.bob, NOW);
    let current = world.revoke_bob(&shared);

    let mut exec = lane_of(&world.alice);
    exec.register_user_target(world.alice.target.clone());
    exec.register_user_target(world.bob.target.clone());
    accept_container_projection(
        &mut world.db,
        &current,
        exec.signer_public_keys(),
        &StringMap::new(),
        NOW,
    )
    .unwrap();

    let stale = world.behind_its_parent(&world.child_current);
    let mut http = DynamicMockHttp::new(|req: &HttpRequest| {
        if !req.url.ends_with("/containers/writer-projections/query") {
            return status_resp(
                409,
                &json!({
                    "error": "descendants", "code": "container_descendant_rekeys_required",
                    "requiredContainerIds": ["ctr-folder"],
                }),
            );
        }
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        let folder = body["containerIds"] == json!(["ctr-folder"]);
        encode_container_query_response(&[if folder { &shared } else { &stale }])
    });
    let document = json!({ "authorizingContainerPaths": [stale] });
    let mut step = RepairDocumentAncestorsStep::new("doc-1".to_owned(), document);
    let mut warmed = BTreeSet::new();
    let clock = FixedClock(2_000);
    let result = run_step_machine_blocking(
        &mut exec,
        &mut world.db,
        &mut authed_mock_client(&mut http, &clock),
        &PureRustBulkCrypto,
        &mut rng,
        &mut HeldProjectionCitations::default(),
        NOW,
        |deps, incoming| step.step(deps, incoming, &mut warmed),
    );
    let writes: Vec<_> = http
        .requests
        .into_iter()
        .filter(|r| !r.url.ends_with("/containers/writer-projections/query"))
        .collect();
    assert_eq!(writes.len(), 1, "{result:?}");
    assert_eq!(opened_by_bob(&writes, &world), 0);
    assert_refused("folder", result.map(drop), KeyingVerificationCode::Rollback);
}
