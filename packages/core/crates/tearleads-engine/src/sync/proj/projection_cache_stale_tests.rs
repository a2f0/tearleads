//! What the sync lane keeps from the server's answers, and what it takes from
//! there to wrap keys for, has passed the same comparison as any other container.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::Cell;
use tearleads_core::canonical::StringSet;

use serde_json::{Value, json};
use tearleads_client::ports::{HttpRequest, HttpResponse};
use tearleads_client::repos::intent_ops::get_local_intent;
use tearleads_client::repos::intents::{LocalIntentLane, LocalIntentSyncStatus};
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::KeyingVerificationCode;

use crate::blobs::PureRustBulkCrypto;
use crate::editing::move_container;
use crate::sync::mutations::{
    ContainerCreatePlan, build_metadata_document_create_plan, rebase_container_writer_projection,
    replay_container_move_intent,
};
use crate::sync::tests::sync_container_query_helpers::{
    encode_container_query_response, encode_document_query_response, share_container_at,
};
use crate::sync::tests::sync_container_stale_projection_helpers::{
    NOW, World, assert_refused, folder_in, rekeyed,
};
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, RecordedRequest, SplitMixRng, UserActor, authed_mock_client, signer_keys_for,
    status_resp,
};
use crate::test_support::{FixedClock, TestRng, seed_container};

use crate::sync::SyncError;
use crate::sync::documents::document_link_set::{DocumentLinkSetOp, mutate_document_link_set};
use crate::sync::keys::crypto_dek_wrap::compute_document_content_key_target_hash;
use crate::sync::proj::projections_wire::HeldProjectionCitations;
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::steps::policy::step_projection::FetchVerifiedProjectionStep;
use crate::sync::steps::policy::step_projection_checkpoints::{
    accept_container_projection, accept_extra_projections,
};
use crate::sync::steps::repair::step_repair_stale_tests::lane_of;
use crate::sync::steps::step_http::run_step_machine_blocking;

/// A document that `user` made in `plan`'s container, served with the container
/// as it is in `container`.
pub(in crate::sync) fn document_in(
    user: &UserActor,
    plan: &ContainerCreatePlan,
    container: &Value,
) -> (String, Value) {
    let rng = &mut SplitMixRng(0xD0C);
    let made = build_metadata_document_create_plan(rng, plan, &user.author, NOW).unwrap();
    let last_of = |field: &str| container[field].as_array().unwrap().last().unwrap();
    let leaf = last_of("path");
    let targets = json!([{
        "containerId": container["containerId"],
        "containerManifestHash": leaf["manifestHash"],
        "containerKeyEpochId": leaf["state"]["containerKeyEpochId"],
        "containerKeyEpoch": last_of("containerKeks")["containerKeyEpoch"],
    }]);
    let mut bundle = made.request["contentKeyBundle"].clone();
    bundle["documentId"] = json!(made.document_id);
    let projection = json!({
        "documentId": made.document_id,
        "documentManifest": made.manifest_bundle,
        "authorizingContainerPaths": [container],
        "linkedContainerPublicPaths": [],
        "contentKeyBundle": bundle,
        "documentKekTargets": {
            "linkSetManifestHash": made.manifest_hash,
            "documentKeyTargetHash": compute_document_content_key_target_hash(&targets).unwrap(),
            "targets": targets,
        },
    });
    (made.document_id, projection)
}

/// Runs one query of the lane against a server that answers with `answer`.
fn fetch(
    world: &mut World,
    exec: &mut DefaultSyncLaneExecutor,
    mut step: FetchVerifiedProjectionStep,
    answer: impl Fn() -> HttpResponse,
) -> Result<Value, SyncError> {
    let mut http = DynamicMockHttp::new(|_: &HttpRequest| answer());
    let clock = FixedClock(2_000);
    let mut warmed = StringSet::new();
    run_step_machine_blocking(
        exec,
        &mut crate::sync::transport::lane_ports::SyncLanePorts::new(
            &mut world.db,
            &mut authed_mock_client(&mut http, &clock),
            &PureRustBulkCrypto,
            &mut SplitMixRng(3),
            &mut HeldProjectionCitations::default(),
        ),
        NOW,
        |deps, incoming| step.step(deps, incoming, &mut warmed),
    )
}

/// One answer can carry several containers. Only one of them was asked for.
#[test]
fn a_container_sent_along_is_kept_only_if_it_follows_the_verified_state() {
    let mut world = World::up_to_date();
    // As new as the verified state, and signed by Alice, but of another history.
    let (fork, _) = share_container_at(
        &mut SplitMixRng(9),
        &world.shared,
        &world.alice,
        &world.carol,
        "read",
        NOW,
    );
    let (asked, current) = (world.other.writer_projection.clone(), world.current.clone());
    for (label, sent_along, kept) in [("current", &current, true), ("fork", &fork, false)] {
        let mut exec = lane_of(&world.alice);
        let step =
            FetchVerifiedProjectionStep::container_batch("ctr-other", vec!["ctr-root".to_owned()]);
        let answer = || encode_container_query_response(&[&asked, sent_along]);
        fetch(&mut world, &mut exec, step, answer).unwrap();
        let held = exec.cached_verified_container_projection("ctr-root");
        assert_eq!(held.is_some(), kept, "{label}");
    }
}

/// Links the document to `ctr-other`, or takes it out of there.
fn relink(
    world: &mut World,
    exec: &mut DefaultSyncLaneExecutor,
    op: DocumentLinkSetOp,
    document_id: &str,
    served: &Value,
) -> (Vec<RecordedRequest>, Result<(), SyncError>) {
    let mut http = DynamicMockHttp::new(|req: &HttpRequest| {
        if req.url.ends_with("/documents/writer-projections/query") {
            return encode_document_query_response(served);
        }
        status_resp(200, &json!({ "attachments": [] }))
    });
    let clock = FixedClock(2_000);
    let mut client = authed_mock_client(&mut http, &clock);
    let mut rng = SplitMixRng(0x4E1 + op as u64);
    let mut held = HeldProjectionCitations::default();
    let mut ports = crate::sync::MutationPorts::new(
        exec,
        &mut world.db,
        &mut client,
        &PureRustBulkCrypto,
        &mut rng,
        &mut held,
    );
    let result = mutate_document_link_set(&mut ports, document_id, "ctr-other", op, NOW);
    (http.requests, result.map(drop))
}

/// The refused attempt and the next one sign for different heads, and only the
/// caller knows whether the newer one still calls for the change.
#[test]
fn a_refused_link_change_is_signed_again_only_if_it_is_still_wanted() {
    for (wanted_again, attempts) in [(true, 2), (false, 1)] {
        let mut world = World::new();
        let (id, document) = document_in(&world.alice, &world.root, &world.shared);
        let other = world.other.writer_projection.clone();
        let mut exec = lane_of(&world.alice);
        exec.prime_verified_doc_projection(id.clone(), document.clone());
        exec.prime_verified_container_projection("ctr-other".to_owned(), other.clone());
        let refused = Cell::new(false);
        let mut http = DynamicMockHttp::new(|req: &HttpRequest| {
            if req.url.ends_with("/documents/writer-projections/query") {
                encode_document_query_response(&document)
            } else if req.url.ends_with("/containers/writer-projections/query") {
                encode_container_query_response(&[&other])
            } else if req.url.ends_with("/link") && !refused.replace(true) {
                status_resp(409, &json!({ "error": "Document manifest is stale" }))
            } else {
                status_resp(200, &json!({ "attachments": [] }))
            }
        });
        let clock = FixedClock(2_000);
        let mut client = authed_mock_client(&mut http, &clock);
        let mut rng = SplitMixRng(0x4E1);
        let mut held = HeldProjectionCitations::default();
        let mut ports = crate::sync::MutationPorts::new(
            &mut exec,
            &mut world.db,
            &mut client,
            &PureRustBulkCrypto,
            &mut rng,
            &mut held,
        );
        let outcome = mutate_document_link_set(
            &mut ports,
            &id,
            "ctr-other",
            DocumentLinkSetOp::Link.only_if(&|_, _, _| Ok(wanted_again || !refused.get())),
            NOW,
        );
        assert_eq!(outcome.unwrap().mutated, wanted_again);
        let sent = http.requests.iter().filter(|r| r.url.ends_with("/link"));
        assert_eq!(sent.count(), attempts);
    }
}

/// Taking a document out of a folder gives it a new key, for the containers that
/// the lane's copy of the document names.
#[test]
fn a_kept_document_is_not_used_once_one_of_its_containers_has_changed() {
    let mut world = World::new();
    let (id, document) = document_in(&world.alice, &world.root, &world.shared);
    let mut exec = lane_of(&world.alice);
    exec.prime_verified_doc_projection(id.clone(), document.clone());
    let other = world.other.writer_projection.clone();
    exec.prime_verified_container_projection("ctr-other".to_owned(), other);
    let (_, linked) = relink(
        &mut world,
        &mut exec,
        DocumentLinkSetOp::Link,
        &id,
        &document,
    );
    linked.unwrap();
    let next = exec.cached_document_projection(&mut world.db, &id).unwrap();
    let next = next.expect("nothing has changed yet");

    // The server still sends the document as it was, beside something else.
    let mut accept = |sent_along: &Value| {
        let sent_along = vec![(id.clone(), sent_along.clone())];
        accept_extra_projections(&mut world.db, sent_along, NOW)
            .unwrap()
            .len()
    };
    assert_eq!((accept(&next), accept(&document)), (1, 0));
    exec.insert_prefetched_doc_projection(id.clone(), document.clone());
    let older = exec.take_prefetched_doc_projection(&mut world.db, &id);
    assert!(older.unwrap().is_none());

    accept_container_projection(
        &mut world.db,
        crate::sync::ServedProjectionRef::from_wire(&world.current),
        exec.author(),
        exec.signer_public_keys(),
        &StringMap::new(),
        NOW,
    )
    .unwrap();
    exec.insert_prefetched_doc_projection(id.clone(), next);
    let held = exec.take_prefetched_doc_projection(&mut world.db, &id);
    assert!(held.unwrap().is_none());
    let (sent, refused) = relink(
        &mut world,
        &mut exec,
        DocumentLinkSetOp::Unlink,
        &id,
        &document,
    );
    assert!(
        !sent.iter().any(|r| r.url.ends_with("/unlink")),
        "{refused:?}"
    );
    assert_refused("document", refused, KeyingVerificationCode::Rollback);
}

/// Moves `ctr-child` to `ctr-next` on this device and replays the queued move.
fn replay_move(
    world: &mut World,
    exec: &mut DefaultSyncLaneExecutor,
    served: &[&Value],
) -> (Vec<RecordedRequest>, Result<(), SyncError>) {
    seed_container(&mut world.db, "ctr-other", "org-1", None, true);
    for id in ["ctr-child", "ctr-next"] {
        seed_container(&mut world.db, id, "org-1", Some("ctr-other"), false);
    }
    move_container(&mut world.db, &mut TestRng(5), "ctr-child", "ctr-next", NOW).unwrap();
    let intent = get_local_intent(&mut world.db, LocalIntentLane::ContainerMove, "ctr-child");
    let intent = intent.unwrap().unwrap();
    let mut http = DynamicMockHttp::new(|req: &HttpRequest| {
        if !req.url.ends_with("/containers/writer-projections/query") {
            return status_resp(500, &json!({ "error": "down" }));
        }
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        let asked = body["containerIds"].as_array().unwrap();
        let found: Vec<&Value> = asked
            .iter()
            .map(|id| *served.iter().find(|p| p["containerId"] == *id).unwrap())
            .collect();
        encode_container_query_response(&found)
    });
    let clock = FixedClock(2_000);
    let (mut client, mut rng, mut held) = (
        authed_mock_client(&mut http, &clock),
        SplitMixRng(0x30E),
        HeldProjectionCitations::default(),
    );
    let result = replay_container_move_intent(
        &mut crate::sync::MutationPorts::new(
            exec,
            &mut world.db,
            &mut client,
            &PureRustBulkCrypto,
            &mut rng,
            &mut held,
        ),
        &intent,
        NOW,
    );
    (http.requests, result.map(drop))
}

/// The lane holds one of the two folders. The other one, once fetched, shows that
/// the folder above both has changed. The one it holds may have changed as well,
/// by someone the lane has yet to look up, so it comes with the same answer.
#[test]
fn a_queued_move_asks_for_both_folders_at_once() {
    let world = World::up_to_date();
    let other = world.other.writer_projection.clone();
    let next = folder_in(&mut TestRng(77), &other, "ctr-next", &world.alice);
    let next_other = rekeyed(&other, &world.alice);
    let child = world.child_current.clone();
    let (childs_by_carol, _) = share_container_at(
        &mut SplitMixRng(9),
        &child,
        &world.alice,
        &world.carol,
        "admin",
        NOW,
    );
    let (by_carol, _) = share_container_at(
        &mut SplitMixRng(10),
        &childs_by_carol,
        &world.carol,
        &world.bob,
        "read",
        NOW,
    );
    let rebase = |folder: &Value| rebase_container_writer_projection(folder, &next_other).unwrap();
    for (label, child_now, then) in [
        // The folder it goes into needs a new key before anything is wrapped for it.
        ("signed by Alice", &child, "/containers/ctr-next/rekey"),
        ("signed by Carol", &by_carol, "carol"),
    ] {
        let mut world = World::up_to_date();
        let mut exec = lane_of(&world.alice);
        exec.prime_verified_container_projection("ctr-child".to_owned(), child.clone());
        let served = [&rebase(child_now), &rebase(&next)];
        let (sent, result) = replay_move(&mut world, &mut exec, &served);
        let urls: Vec<_> = sent.iter().map(|r| r.url.as_str()).collect();
        assert_eq!(urls.len(), 2, "{label}: {urls:?} {result:?}");
        assert!(urls[1].contains(then), "{label}: {urls:?} {result:?}");
    }
}

/// Bob may write in `ctr-next`, but needs `admin` on `ctr-child` to move it. His
/// lane refuses the move by itself, and only on what the server shows him now.
#[test]
fn a_queued_move_is_refused_on_new_copies_only() {
    let made = World::new();
    let writer = made.child_shared.clone();
    let share = |seed, folder: &Value, level| {
        let rng = &mut SplitMixRng(seed);
        share_container_at(rng, folder, &made.alice, &made.bob, level, NOW).0
    };
    let admin = share(11, &writer, "admin");
    let other = &made.other.writer_projection;
    let next = folder_in(&mut TestRng(77), other, "ctr-next", &made.alice);
    let next = share(12, &next, "write");
    for (label, held, child_now, sent_move) in [
        ("refused", None, &writer, false),
        ("refused twice", Some(&writer), &writer, false),
        ("allowed since", Some(&writer), &admin, true),
    ] {
        let mut world = World::new();
        let mut exec = lane_of(&world.bob);
        exec.signer_public_keys = signer_keys_for(&[&world.alice, &world.bob]);
        for user in [&world.alice, &world.bob] {
            exec.register_user_target(user.target.clone());
        }
        let other = crate::sync::ServedProjectionRef::from_wire(&world.other.writer_projection);
        let (author, keys, none) = (
            &world.alice.author,
            &exec.signer_public_keys,
            StringMap::new(),
        );
        accept_container_projection(&mut world.db, other, author, keys, &none, NOW).unwrap();
        if let Some(child) = held {
            exec.prime_verified_container_projection("ctr-child".to_owned(), child.clone());
            exec.prime_verified_container_projection("ctr-next".to_owned(), next.clone());
        }
        let (sent, result) = replay_move(&mut world, &mut exec, &[child_now, &next]);
        let moves = sent.iter().filter(|r| r.url.ends_with("/move")).count();
        assert_eq!(moves, usize::from(sent_move), "{label}: {result:?}");
        let queued = get_local_intent(&mut world.db, LocalIntentLane::ContainerMove, "ctr-child");
        let queued = queued.unwrap().unwrap();
        let parked = queued.sync_status == LocalIntentSyncStatus::Denied;
        assert_eq!(parked, !sent_move, "{label}: {result:?} {queued:?}");
        if parked {
            assert!(result.is_ok(), "{label}: {result:?}");
            assert_eq!(queued.failure_code.as_deref(), Some("move_access_denied"));
        }
    }
}
