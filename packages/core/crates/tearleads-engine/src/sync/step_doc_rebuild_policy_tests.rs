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

use super::super::SyncError;
use super::super::mutations::ContainerShareRecipient;
use super::super::served_organization_tests::{DOCUMENT, document_in};
use super::super::step_doc_refused_fixtures::{answer_sync, carries_an_edit};
use super::super::step_machine_repair_tests::{seed_queued_doc, seed_typed_places_from_projection};
use super::super::step_recipient_refresh_fixtures::{Folder, group_of, policy_answer};
use super::super::step_repair_stale_tests::lane_of;
use super::{LOCAL, policies_served, run_doc_or_attach};
use crate::admin_group_commit_fixtures::{ADMINS, Organization, SIGNED_AT};
use crate::sync_container_query_helpers::{encode_document_query_response, share_container_to};
use crate::sync_container_test_helpers::{
    DynamicMockHttp, SplitMixRng, signer_keys_for, status_resp,
};
use crate::test_support::{TempTestDir, open_chacha_db};

const BOB_EDIT_ID: &str = "11111111-2222-4333-8444-5555555555d0";
const ALICE_EDIT_ID_1: &str = "11111111-2222-4333-8444-5555555555d1";
const ALICE_EDIT_ID_2: &str = "11111111-2222-4333-8444-5555555555d2";

struct SharedGroupWorld {
    org: Organization,
    policies: StringMap<Value>,
    note: Value,
}

fn shared_group_world() -> SharedGroupWorld {
    let mut org = Organization::new();
    let addition = org.bob.addition();
    let commit = org.author("add-bob", ADMINS, &addition).unwrap();
    org.apply(&commit);
    let admins = group_of(&mut org, ADMINS);
    let policies = policies_served(&mut org);
    let (alice, bob) = (org.alice.actor(), org.bob.actor());
    // Bob has only direct "read" on the folder; his "write" authority comes
    // solely from the ADMINS group policy.
    let by_name = ContainerShareRecipient::User {
        target: &bob.target,
        access_level: "read",
    };
    let by_group = ContainerShareRecipient::Group {
        policy: &admins,
        access_level: "write",
    };
    let folder = Folder::new(&alice, &by_name, "ctr-team").current;
    let rng = &mut SplitMixRng(63);
    let (folder, _) = share_container_to(rng, &folder, &alice, &by_group, SIGNED_AT);
    let note = document_in(&alice, &folder);
    seed_queued_doc(&mut org.storage, LOCAL, DOCUMENT, BOB_EDIT_ID);
    seed_typed_places_from_projection(&mut org.storage, "documents", LOCAL, &note);
    SharedGroupWorld {
        org,
        policies,
        note,
    }
}

fn sync_against_server(
    lane: &mut super::super::executor::DefaultSyncLaneExecutor,
    db: &mut tearleads_sqlite::NativeSqliteConnection,
    policies: &StringMap<Value>,
    note: &Value,
    newer: Option<&Value>,
) -> (Result<(), SyncError>, usize, usize, Option<Value>) {
    let (mut proj_reads, mut group_reads) = (0usize, 0usize);
    let mut pushed: Option<Value> = None;
    let mut http = DynamicMockHttp::new(|request: &HttpRequest| {
        if request.url.ends_with("/documents/writer-projections/query") {
            proj_reads += 1;
            return encode_document_query_response(note);
        }
        if request.url.contains("/principals/") {
            group_reads += usize::from(request.url.contains(ADMINS));
            return policy_answer(policies, request).unwrap();
        }
        if request.url.ends_with("/sync") {
            let body: Value = serde_json::from_slice(&request.body).unwrap();
            if carries_an_edit(&body) {
                pushed = Some(body["outgoingUpdates"][0].clone());
            }
            return answer_sync(DOCUMENT, &body, newer, false);
        }
        status_resp(404, &json!({ "error": "not found" }))
    });
    let result = run_doc_or_attach(lane, db, &mut http, false);
    drop(http);
    (result, proj_reads, group_reads, pushed)
}

fn author_bobs_group_update(world: &mut SharedGroupWorld) -> Value {
    let (alice, bob) = (world.org.alice.actor(), world.org.bob.actor());
    let mut bob_lane = lane_of(&bob);
    for (identity, key) in signer_keys_for(&[&alice, &bob]) {
        bob_lane.register_trusted_signer_key(identity, key).unwrap();
    }
    let (res, _, _, pushed) = sync_against_server(
        &mut bob_lane,
        &mut world.org.storage,
        &world.policies,
        &world.note,
        None,
    );
    res.unwrap();
    let mut update = pushed.expect("bob pushed his group-authorized update");
    update["documentId"] = json!(DOCUMENT);
    update["accessEpoch"] = json!(1);
    update["createdAt"] = json!(SIGNED_AT);
    update["authorFingerprint"] = update["writeHeader"]["writerKeyFingerprint"].clone();
    update
}

fn run_live_session_rebuild_pull(
    evict_doc_caches: bool,
) -> (Result<(), SyncError>, usize, usize, usize, usize) {
    let mut w = shared_group_world();
    let bobs_update = author_bobs_group_update(&mut w);
    let (alice, bob) = (w.org.alice.actor(), w.org.bob.actor());

    let dir = TempTestDir::new("rebuild-live-group-pull");
    let mut alice_db = open_chacha_db(&dir, "alice.db", 0x41);
    seed_queued_doc(&mut alice_db, LOCAL, DOCUMENT, ALICE_EDIT_ID_1);
    seed_typed_places_from_projection(&mut alice_db, "documents", LOCAL, &w.note);

    let mut alice_lane = lane_of(&alice);
    for (identity, key) in signer_keys_for(&[&alice, &bob]) {
        alice_lane
            .register_trusted_signer_key(identity, key)
            .unwrap();
    }

    // 1. Live session warms Alice's verified document projection cache AND group_policies.
    sync_against_server(&mut alice_lane, &mut alice_db, &w.policies, &w.note, None)
        .0
        .unwrap();
    assert!(
        alice_lane
            .cached_verified_doc_projection(DOCUMENT)
            .is_some()
    );
    assert!(alice_lane.group_policies().contains_key(ADMINS));

    // 2. Alice queues another local edit, then triggers Rebuild Sync State in the same session.
    seed_queued_doc(&mut alice_db, LOCAL, DOCUMENT, ALICE_EDIT_ID_2);
    assert_eq!(
        clear_principal_policy_caches(&mut alice_db, None).unwrap(),
        None
    );
    if evict_doc_caches {
        alice_lane.clear_prefetched_doc_caches();
    }
    alice_lane.clear_group_policies();

    // 3. Next document sync pulls Bob's group-authorized update while pushing Alice's queued edit.
    let (result, proj_reads, group_reads, _) = sync_against_server(
        &mut alice_lane,
        &mut alice_db,
        &w.policies,
        &w.note,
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
