//! The sync lane gives no key to a container from a state older than the one this
//! device has verified, whether the server sent it or the lane kept it.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::Cell;
use tearleads_core::canonical::StringSet;

use serde_json::{Value, json};
use tearleads_client::ports::HttpRequest;
use tearleads_core::canonical::StringMap;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::KeyingVerificationCode;
use tearleads_core::keying::device::progress::UserDeviceChain;

use crate::blobs::PureRustBulkCrypto;
use crate::sync::tests::sync_container_query_helpers::{
    encode_container_query_response, share_container_with_writer,
};
use crate::sync::tests::sync_container_stale_projection_helpers::{
    NOW, World, assert_refused, folder_in, opened_by_bob,
};
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, RecordedRequest, SplitMixRng, UserActor, authed_mock_client, status_resp,
};
use crate::test_support::{FixedClock, read_from_the_start};

use crate::sync::mutations::rebase_container_writer_projection;
use crate::sync::proj::projections_wire::HeldProjectionCitations;
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::steps::policy::step_projection_checkpoints::accept_container_projection;
use crate::sync::steps::repair::step_repair::RepairDocumentAncestorsStep;
use crate::sync::steps::step_http::run_step_machine_blocking;
use crate::sync::transport::lane_ports::SyncLanePorts;
use crate::sync::{SyncError, hex_lower};

pub(in crate::sync) fn lane_of(user: &UserActor) -> DefaultSyncLaneExecutor {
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

/// What came of a repair that has to carry a rekey of the folder below.
struct CarriedRekey {
    /// How often the server was asked for the folder.
    queries: usize,
    writes: Vec<RecordedRequest>,
    /// Whether other lanes are told of what the last answer proved.
    announced: bool,
    result: Result<(), SyncError>,
}

/// When this device learns that Bob was removed from the folder.
#[derive(Clone, Copy, PartialEq)]
enum Learned {
    Before,
    /// Another lane learns it while the server's first answer is on its way.
    Meanwhile,
}

/// Repairs the folder above. The server answers with one after the other of
/// `served`, where 0 is the folder with Bob and 1 the folder without him.
fn repair(learned: Learned, served: &[usize]) -> CarriedRekey {
    let mut world = World::up_to_date();
    let mut rng = SplitMixRng(0xF0DE);
    let folder = folder_in(&mut rng, &world.child_current, "ctr-folder", &world.alice);
    let (shared, _) = share_container_with_writer(&mut rng, &folder, &world.alice, &world.bob, NOW);
    let current = world.revoke_bob(&shared);
    let stale = world.behind_its_parent(&world.child_current);
    let states = [&shared, &current]
        .map(|folder| rebase_container_writer_projection(folder, &stale).unwrap());

    let mut exec = lane_of(&world.alice);
    exec.register_user_target(world.alice.target.clone());
    exec.register_user_target(world.bob.target.clone());
    let chain_of_bob = UserDeviceChain {
        user_id: world.bob.target.user_id.clone(),
        root_signing_key_fingerprint: hex_lower(&sha256_bytes(&world.bob.author.signer_public_key)),
        root_recovery_key_fingerprint: world.bob.target.key_fingerprint.clone(),
        head_version: 1.0,
        head_key_epoch: f64::from(world.bob.target.user_key_epoch),
        head_user_encryption_key_fingerprint: world.bob.target.key_fingerprint.clone(),
        head_state_hash: Some(world.bob.target.user_device_state_hash.clone()),
        devices: Vec::new(),
        key_epoch_fingerprints: vec![world.bob.target.key_fingerprint.clone()],
    };
    exec.register_synced_user_chain(
        &world.bob.author.signer_public_key,
        &read_from_the_start(chain_of_bob, &[]),
    )
    .unwrap();
    let queries = Cell::new(0);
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
        if body["containerIds"] != json!(["ctr-folder"]) {
            return encode_container_query_response(&[&stale]);
        }
        queries.set(queries.get() + 1);
        encode_container_query_response(&[&states[served[queries.get() - 1]]])
    });
    let document = json!({ "authorizingContainerPaths": [stale] });
    let mut step = RepairDocumentAncestorsStep::new("doc-1".to_owned(), document);
    let mut warmed = StringSet::new();
    let clock = FixedClock(2_000);
    let mut has_learned = false;
    let mut announced = false;
    let result = run_step_machine_blocking(
        &mut exec,
        &mut SyncLanePorts::new(
            &mut world.db,
            &mut authed_mock_client(&mut http, &clock),
            &PureRustBulkCrypto,
            &mut rng,
            &mut HeldProjectionCitations::default(),
        ),
        NOW,
        |deps, incoming| {
            if !has_learned && (learned == Learned::Before || queries.get() == 1) {
                let (author, signers) = (deps.exec.author(), deps.exec.signer_public_keys());
                let (learned, none) = (&states[1], StringMap::new());
                accept_container_projection(
                    deps.storage,
                    crate::sync::ServedProjectionRef::from_wire(learned),
                    author,
                    signers,
                    &none,
                    NOW,
                )?;
                deps.exec.note_trust_commit();
                has_learned = true;
            }
            let before = deps.exec.trust_commit_epoch();
            let progress = step.step(deps, incoming, &mut warmed);
            announced = deps.exec.trust_commit_epoch() != before;
            progress
        },
    );
    let writes: Vec<_> = http
        .requests
        .into_iter()
        .filter(|r| !r.url.ends_with("/containers/writer-projections/query"))
        .collect();
    assert_eq!(opened_by_bob(&writes, &world), 0);
    CarriedRekey {
        queries: queries.get(),
        writes,
        announced,
        result: result.map(drop),
    }
}

/// The server asks for a rekey of the folder below too, and sends it.
#[test]
fn an_older_folder_served_for_a_carried_rekey_gets_no_key() {
    let run = repair(Learned::Before, &[0]);
    assert_eq!((run.queries, run.writes.len()), (1, 1), "{:?}", run.result);
    assert_refused("folder", run.result, KeyingVerificationCode::Rollback);
}

/// The answer was the newest state when the server sent it.
#[test]
fn an_overtaken_folder_is_fetched_again_once() {
    let run = repair(Learned::Meanwhile, &[0, 1]);
    assert_eq!((run.queries, run.writes.len()), (2, 2), "{:?}", run.result);
    let carried = run.writes[1].body.as_ref().unwrap();
    assert_eq!(carried["containerRekeys"].as_array().unwrap().len(), 1);

    let run = repair(Learned::Meanwhile, &[0, 0]);
    assert_eq!((run.queries, run.writes.len()), (2, 1), "{:?}", run.result);
    assert!(run.announced);
    assert_refused("folder", run.result, KeyingVerificationCode::Rollback);
}
