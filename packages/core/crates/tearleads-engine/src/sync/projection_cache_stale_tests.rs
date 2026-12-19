//! What the sync lane keeps from the server's answers, and what it takes from
//! there to wrap keys for, has passed the same comparison as any other container.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeSet;

use serde_json::{Value, json};
use tearleads_client::ports::{HttpRequest, HttpResponse};
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::KeyingVerificationCode;

use crate::blobs::PureRustBulkCrypto;
use crate::sync::mutations::{ContainerCreatePlan, build_metadata_document_create_plan};
use crate::sync_container_query_helpers::{
    encode_container_query_response, encode_document_query_response, share_container_at,
};
use crate::sync_container_stale_projection_helpers::{NOW, World, assert_refused};
use crate::sync_container_test_helpers::{
    DynamicMockHttp, RecordedRequest, SplitMixRng, authed_mock_client, status_resp,
};
use crate::test_support::FixedClock;

use super::SyncError;
use super::crypto_dek_wrap::compute_document_content_key_target_hash;
use super::document_link_set::{DocumentLinkSetOp, mutate_document_link_set};
use super::executor::DefaultSyncLaneExecutor;
use super::projections_wire::HeldProjectionCitations;
use super::step_http::run_step_machine_blocking;
use super::step_projection::FetchVerifiedProjectionStep;
use super::step_projection_checkpoints::{accept_container_projection, accept_extra_projections};
use super::step_repair_stale_tests::lane_of;

/// A document that Alice made in `plan`'s container, served with the container
/// as it is in `container`.
fn document_in(world: &World, plan: &ContainerCreatePlan, container: &Value) -> (String, Value) {
    let rng = &mut SplitMixRng(0xD0C);
    let made = build_metadata_document_create_plan(rng, plan, &world.alice.author, NOW).unwrap();
    let leaf = container["path"].as_array().unwrap().last().unwrap();
    let targets = json!([{
        "containerId": container["containerId"],
        "containerManifestHash": leaf["manifestHash"],
        "containerKeyEpochId": leaf["state"]["containerKeyEpochId"],
        "containerKeyEpoch": container["containerKeks"][0]["containerKeyEpoch"],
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
    let mut warmed = BTreeSet::new();
    run_step_machine_blocking(
        exec,
        &mut world.db,
        &mut authed_mock_client(&mut http, &clock),
        &PureRustBulkCrypto,
        &mut SplitMixRng(3),
        &mut HeldProjectionCitations::default(),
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
        status_resp(200, &json!([]))
    });
    let clock = FixedClock(2_000);
    let result = mutate_document_link_set(
        exec,
        &mut world.db,
        &mut authed_mock_client(&mut http, &clock),
        &PureRustBulkCrypto,
        &mut SplitMixRng(0x4E1 + op as u64),
        &mut HeldProjectionCitations::default(),
        document_id,
        "ctr-other",
        op,
        NOW,
    );
    (http.requests, result.map(drop))
}

/// Taking a document out of a folder gives it a new key, for the containers that
/// the lane's copy of the document names.
#[test]
fn a_kept_document_is_not_used_once_one_of_its_containers_has_changed() {
    let mut world = World::new();
    let (id, document) = document_in(&world, &world.root, &world.shared);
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
        &world.current,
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
