//! Live-session Rebuild test: clearing cached principal policies alongside
//! cached document projections allows a device with a queued edit to re-warm
//! group policies and verify a group-authorized peer update cleanly.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::HttpRequest;
use tearleads_client::repos::history::list_queued_history_updates;
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_client::repos::principal_history::clear_principal_policy_caches;
use tearleads_core::canonical::StringMap;

use super::{LOCAL, policies_served, run_doc_or_attach};
use crate::admin::tests::admin_group_commit_fixtures::{ADMINS, Organization, SIGNED_AT};
use crate::sync::SyncError;
use crate::sync::mutations::ContainerShareRecipient;
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::steps::doc::step_doc_refused_fixtures::{answer_sync, carries_an_edit};
use crate::sync::steps::repair::step_recipient_refresh_fixtures::{
    Folder, group_of, policy_answer,
};
use crate::sync::steps::repair::step_repair_stale_tests::lane_of;
use crate::sync::steps::step_machine_repair_tests::{
    seed_queued_doc, seed_typed_places_from_projection,
};
use crate::sync::tests::sync_container_query_helpers::{
    encode_document_query_response, share_container_to,
};
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, SplitMixRng, UserActor, signer_keys_for, status_resp,
};
use crate::sync::trust::served_organization_tests::{DOCUMENT, document_in};
use crate::test_support::{TempTestDir, open_chacha_db};

fn make_lane(me: &UserActor, peers: &[&UserActor]) -> DefaultSyncLaneExecutor {
    let mut lane = lane_of(me);
    for (id, pk) in signer_keys_for(peers) {
        lane.register_trusted_signer_key(id, pk).unwrap();
    }
    lane
}

fn drive_doc_sync(
    lane: &mut DefaultSyncLaneExecutor,
    db: &mut tearleads_sqlite::NativeSqliteConnection,
    policies: &StringMap<Value>,
    note: &Value,
    incoming_peer: Option<&Value>,
) -> (Result<(), SyncError>, usize, usize, Option<Value>) {
    let (mut proj_hits, mut group_hits, mut pushed) = (0usize, 0usize, None);
    let mut http = DynamicMockHttp::new(|req: &HttpRequest| match req.url.as_str() {
        u if u.ends_with("/documents/writer-projections/query") => {
            proj_hits += 1;
            encode_document_query_response(note)
        }
        u if u.contains("/principals/") => {
            group_hits += usize::from(u.contains(ADMINS));
            policy_answer(policies, req).unwrap()
        }
        u if u.ends_with("/sync") => {
            let body: Value = serde_json::from_slice(&req.body).unwrap();
            if carries_an_edit(&body) {
                pushed = body["outgoingUpdates"].get(0).cloned();
            }
            answer_sync(DOCUMENT, &body, incoming_peer, false)
        }
        _ => status_resp(404, &json!({ "error": "not found" })),
    });
    let outcome = run_doc_or_attach(lane, db, &mut http, false);
    drop(http);
    (outcome, proj_hits, group_hits, pushed)
}

fn run_live_session_rebuild_pull(
    evict_doc_caches: bool,
) -> (Result<(), SyncError>, usize, usize, usize, usize) {
    let mut org = Organization::new();
    let bob_add = org.bob.addition();
    let commit = org.author("add-bob", ADMINS, &bob_add).unwrap();
    org.apply(&commit);
    let admins = group_of(&mut org, ADMINS);
    let policies = policies_served(&mut org);
    let (alice, bob) = (org.alice.actor(), org.bob.actor());
    let direct_read = ContainerShareRecipient::User {
        target: &bob.target,
        access_level: "read",
    };
    let group_write = ContainerShareRecipient::Group {
        policy: &admins,
        access_level: "write",
    };
    let folder = share_container_to(
        &mut SplitMixRng(63),
        &Folder::new(&alice, &direct_read, "ctr-team").current,
        &alice,
        &group_write,
        SIGNED_AT,
    )
    .0;
    let note = document_in(&alice, &folder);
    seed_queued_doc(
        &mut org.storage,
        LOCAL,
        DOCUMENT,
        "11111111-2222-4333-8444-5555555555d0",
    );
    seed_typed_places_from_projection(&mut org.storage, "documents", LOCAL, &note);

    // Bob pushes an update authorized solely by ADMINS group write access.
    let mut bob_lane = make_lane(&bob, &[&alice, &bob]);
    let (bob_res, _, _, pushed) =
        drive_doc_sync(&mut bob_lane, &mut org.storage, &policies, &note, None);
    bob_res.unwrap();
    let mut bobs_update = pushed.expect("bob pushed group-authorized update");
    bobs_update["documentId"] = json!(DOCUMENT);
    bobs_update["accessEpoch"] = json!(1);
    bobs_update["createdAt"] = json!(SIGNED_AT);
    bobs_update["authorFingerprint"] = bobs_update["writeHeader"]["writerKeyFingerprint"].clone();

    // Alice warms her live projection and group-policy caches, then queues an edit
    // and runs Rebuild Sync State before pulling Bob's update.
    let dir = TempTestDir::new("rebuild-live-group-pull");
    let mut alice_db = open_chacha_db(&dir, "alice.db", 0x41);
    seed_queued_doc(
        &mut alice_db,
        LOCAL,
        DOCUMENT,
        "11111111-2222-4333-8444-5555555555d1",
    );
    seed_typed_places_from_projection(&mut alice_db, "documents", LOCAL, &note);
    let mut alice_lane = make_lane(&alice, &[&alice, &bob]);
    drive_doc_sync(&mut alice_lane, &mut alice_db, &policies, &note, None)
        .0
        .unwrap();
    assert!(
        alice_lane
            .cached_verified_doc_projection(DOCUMENT)
            .is_some()
    );
    assert!(alice_lane.group_policies().contains_key(ADMINS));

    seed_queued_doc(
        &mut alice_db,
        LOCAL,
        DOCUMENT,
        "11111111-2222-4333-8444-5555555555d2",
    );
    assert_eq!(
        clear_principal_policy_caches(&mut alice_db, None).unwrap(),
        None
    );
    if evict_doc_caches {
        alice_lane.clear_prefetched_doc_caches();
    }
    alice_lane.clear_group_policies();

    let (result, proj_reads, group_reads, _) = drive_doc_sync(
        &mut alice_lane,
        &mut alice_db,
        &policies,
        &note,
        Some(&bobs_update),
    );
    let incidents = list_security_incidents(&mut alice_db, 8).unwrap().len();
    let queued = list_queued_history_updates(&mut alice_db, "documents", LOCAL)
        .unwrap()
        .len();
    (result, proj_reads, group_reads, incidents, queued)
}

#[test]
fn live_session_rebuild_evicts_doc_caches_and_rewarms_group_policy_for_peer_updates() {
    // Negative control: clearing group_policies without evicting cached doc projections
    // causes the queued-edit sync to skip projection warmup and reject Bob's valid update.
    let (without_evict, proj_without, group_without, _, _) = run_live_session_rebuild_pull(false);
    assert!(
        matches!(without_evict, Err(SyncError::Keying(_))),
        "expected Keying refusal without doc cache eviction, got {without_evict:?}"
    );
    assert_eq!((proj_without, group_without), (0, 0));

    // With doc cache eviction (as Rebuild Sync State does), Alice fetches the projection
    // fresh, re-warms ADMINS, verifies Bob's group-authorized update, and logs 0 incidents.
    let (with_evict, proj_with, group_with, incidents_with, queued_with) =
        run_live_session_rebuild_pull(true);
    with_evict.unwrap();
    assert_eq!(
        (proj_with, group_with, incidents_with, queued_with),
        (1, 1, 0, 0)
    );
}
