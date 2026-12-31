//! What overlapping operations may change under each other: open replays, local
//! caches, held citations, and trust checkpoints.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::checkpoints::advance_principal_policy_checkpoint;
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::pqc::{ml_dsa87_keygen, ml_kem1024_keygen};
use tearleads_engine::sync::hex_lower;

use crate::auth::tests_remote_auth_ops::first_http;
use crate::auth::tests_remote_pairing_fixtures::{
    MockAuthServer, RootKeys, TEST_USER_ID, enroll_root,
};
use crate::host_bridge::HostStoragePort;
use crate::remote::tests_mutations::ROOT_ID;
use crate::sync::intents::tests_create_adoption_recovery::create_child_id;
use crate::sync::intents::tests_intent_replay_extra::upsert_synced_ctr;
use crate::sync::tests_http_slots::{Sync, sends_http, timer};
use crate::sync::tests_live_sync::setup_authed_engine;
use crate::test_host::{last_remote_workflow_result, sync_on_timer_proto};

pub(crate) fn test_root_identity_pop(
    origin: &str,
    user_id: &str,
    signing_pub: &[u8],
    signing_secret: &[u8],
    recovery_pk: &[u8],
) -> Value {
    let unsigned = tearleads_core::transparency::UnsignedRootIdentityPop::from_root_keys(
        user_id,
        origin,
        signing_pub,
        recovery_pk,
        "2026-04-07T00:00:00.000Z",
    )
    .unwrap();
    let signed =
        tearleads_core::transparency::sign_root_identity_pop(unsigned, signing_secret, &[], true)
            .unwrap();
    serde_json::from_str(&signed.to_canonical_json().unwrap()).unwrap()
}

pub(crate) fn identity_answer(user_id: &str, seed: u8) -> (Value, String) {
    let (signing, signing_secret) = ml_dsa87_keygen(&[seed; 32]).unwrap();
    let (encapsulation, _) = ml_kem1024_keygen(&[seed; 64]).unwrap();
    let fingerprint = hex_lower(&sha256_bytes(&signing));
    let pop = test_root_identity_pop(
        "https://api.example",
        user_id,
        &signing,
        &signing_secret,
        &encapsulation,
    );
    let answer = json!({
        "userId": user_id,
        "signingPublicKey": encode_canonical_base64(&signing),
        "signingKeyFingerprint": fingerprint,
        "encapsulationPublicKey": encode_canonical_base64(&encapsulation),
        "encapsulationKeyFingerprint": hex_lower(&sha256_bytes(&encapsulation)),
        "rootIdentityPop": pop,
    });
    (answer, fingerprint)
}

pub(crate) fn import_user(user_id: &str) -> tearleads_proto::engine::v1::RemoteOrgWorkflowRequest {
    crate::test_host::org_import_user_req(
        None,
        user_id,
        tearleads_proto::engine::v1::IdentityPinProvenance::Link,
        true,
    )
}

fn start_import(sync: &mut Sync, user_id: &str) -> u64 {
    let started =
        crate::test_host::remote_org_proto(&sync.host, &mut sync.state, &import_user(user_id));
    crate::test_host::find_proto_http(&started).unwrap().0
}

#[test]
fn a_pin_that_lands_mid_read_does_not_make_the_read_diverge() {
    let (mut sync, _) = Sync::with_background_request();
    let (answer, fingerprint) = identity_answer("u-bob", 0x31);
    let first = start_import(&mut sync, "u-bob");
    let second = start_import(&mut sync, "u-bob");
    for request_id in [second, first] {
        let done = sync.deliver(request_id, 200, &answer);
        let result = &done["lastWorkflowResult"];
        assert_eq!(result["ok"], true, "{result}");
        assert_eq!(result["requestId"], json!(request_id));
        assert_eq!(result["data"]["signingKeyFingerprint"], json!(fingerprint));
    }
}

#[test]
fn verified_local_answers_need_no_slot() {
    let (mut sync, ticket) = Sync::with_background_request();
    let (answer, _) = identity_answer("u-bob", 0x31);
    let read = start_import(&mut sync, "u-bob");
    sync.deliver(read, 200, &answer);
    sync.deliver(ticket, 200, &Sync::ticket_answer());
    assert_eq!(sync.try_exclusive()["ok"], true);

    let cached =
        crate::test_host::remote_org_proto(&sync.host, &mut sync.state, &import_user("u-bob"));
    assert!(crate::test_host::find_proto_http(&cached).is_none());
    assert!(last_remote_workflow_result(&cached).ok);
}

/// Opens a runtime with credentials and a local folder create being replayed.
/// Returns the replay's request ID.
pub(crate) fn with_open_replay() -> (Sync, u64) {
    let (host, state, _) = setup_authed_engine(true);
    open_replay(Sync { host, state })
}

pub(crate) fn open_replay(mut sync: Sync) -> (Sync, u64) {
    upsert_synced_ctr(&sync.host, &mut sync.state, ROOT_ID, None, "Root", None);
    create_child_id(&sync.host, &mut sync.state, ROOT_ID, "Replayed");
    let mut status = sync.call("syncStep", &json!({}));
    while sync
        .state
        .sync
        .as_ref()
        .unwrap()
        .driver
        .active_http_request_ids()
        .len()
        < 2
        && !sync.state.sync.as_ref().unwrap().driver.has_intent_replay()
    {
        let (request_id, ..) = first_http(&status);
        status = sync.deliver(request_id, 500, &json!({ "error": "later" }));
    }
    let replay = first_http(&status).0;
    (sync, replay)
}

#[test]
fn reads_that_commit_wait_for_an_open_replay_to_end() {
    let (mut sync, replay) = with_open_replay();
    let (answer, _) = identity_answer("u-bob", 0x31);
    let commits = start_import(&mut sync, "u-bob");
    let also_commits = start_import(&mut sync, "u-eve");
    let reads_only = sync.start_read();

    // A read that commits nothing settles at once; the other two are held.
    let held = sync.deliver(commits, 200, &answer);
    assert!(held["lastWorkflowResult"].is_null());
    sync.deliver(also_commits, 500, &json!({ "error": "no" }));
    let settled = sync.deliver(reads_only, 500, &json!({ "error": "no" }));
    assert_eq!(
        settled["lastWorkflowResult"]["requestId"],
        json!(reads_only)
    );
    assert_eq!(
        settled["activeForegroundWorkflowIds"],
        json!([commits, also_commits])
    );

    // The end of the replay releases both, one per turn, before more sync.
    let ended = sync.deliver(replay, 500, &json!({ "error": "no" }));
    let result = &ended["lastWorkflowResult"];
    assert_eq!(result["requestId"], json!(commits), "{ended}");
    assert_eq!(result["ok"], true);
    let next = sync_on_timer_proto(&sync.host, &mut sync.state, timer(&ended).0);
    assert_eq!(
        last_remote_workflow_result(&next).request_id,
        Some(also_commits)
    );
    assert_eq!(next.active_foreground_workflow_ids, Vec::<u64>::new());
}

/// Another operation may evict what a folder read has cited.
#[test]
fn a_folder_read_asks_once_more_without_a_citation_that_is_gone() {
    let (host, state, _) = setup_authed_engine(true);
    let mut sync = Sync { host, state };
    let held = |sync: &mut Sync| {
        let runtime = sync.state.sync.as_mut().unwrap();
        std::mem::take(&mut runtime.engine.held_citations_mut().bundles)
    };
    let keep = |sync: &mut Sync, hash: &str| {
        let bundle = json!({ "manifestHash": hash, "manifest": {}, "event": {} });
        let runtime = sync.state.sync.as_mut().unwrap();
        runtime
            .engine
            .held_citations_mut()
            .insert_served_bundle(bundle);
    };
    let [cited, other] = ["c", "d"].map(|digit| digit.repeat(64));
    keep(&mut sync, &cited);
    let read = crate::test_host::read_folder_access_proto(&sync.host, &mut sync.state, "ctr-1");
    let (first, _, url, body) = crate::test_host::find_proto_http(&read).unwrap();
    assert!(
        url.ends_with("/containers/writer-projections/query"),
        "{url}"
    );
    assert!(body.to_string().contains(&cited), "{body}");
    let _ = held(&mut sync);
    keep(&mut sync, &other);

    let answer = |omitted: &[&String]| {
        json!({
            "bundles": {},
            "omittedBundles": omitted,
            "policyEvidenceByOrganization": {},
            "results": [{ "containerId": "ctr-1", "failure": { "status": 403, "error": "no" } }],
        })
    };
    let asked = crate::test_host::deliver_http_json_proto(
        &sync.host,
        &mut sync.state,
        first,
        200,
        &answer(&[&cited]),
    );
    let (second, _, _, body) = crate::test_host::find_proto_http(&asked).unwrap();
    assert!(body.get("knownCitations").is_none(), "{body}");
    let settled = crate::test_host::deliver_http_json_proto(
        &sync.host,
        &mut sync.state,
        second,
        200,
        &answer(&[]),
    );
    let wf = crate::test_host::last_remote_workflow_result(&settled);
    assert_eq!(wf.request_id, Some(first), "{settled:?}");
    assert_eq!(
        crate::test_host::parse_workflow_data_json(wf),
        json!({ "status": "unavailable" })
    );
    assert_eq!(held(&mut sync).keys().collect::<Vec<_>>(), [&other]);
}

#[test]
fn a_renewal_waits_only_until_held_reads_are_answered() {
    let (mut sync, replay) = with_open_replay();
    let (answer, _) = identity_answer("u-bob", 0x31);
    let held: Vec<u64> = ["u-bob", "u-eve"]
        .map(|user| start_import(&mut sync, user))
        .into();
    for request_id in &held {
        sync.deliver(*request_id, 200, &answer);
    }
    let ended = sync.deliver(
        replay,
        401,
        &json!({ "error": "Session expired", "code": "session_refresh_required" }),
    );
    assert_eq!(ended["sessionStanding"], "renewing");
    assert_eq!(ended["lastWorkflowResult"]["requestId"], json!(held[0]));
    let next = sync_on_timer_proto(&sync.host, &mut sync.state, timer(&ended).0);
    assert_eq!(last_remote_workflow_result(&next).request_id, Some(held[1]));
    assert_eq!(next.active_foreground_workflow_ids, Vec::<u64>::new());
}

fn read_model_page(organization_id: &str) -> Value {
    json!({
        "version": 6,
        "organizationId": organization_id,
        "mode": "snapshot",
        "hasMore": false,
        "nextCursor": "cursor-1",
        "currentUser": { "isOrgAdmin": true },
        "lanes": {
            "directory": {
                "organizationId": organization_id,
                "profileDocumentId": null,
                "users": [{
                    "userId": "u-1",
                    "status": "active",
                    "isPersonalOrganizationOwner": true,
                    "isSelf": true,
                    "twoFactorRequired": false,
                    "signingKeyFingerprint": "6".repeat(64),
                    "encapsulationKeyFingerprint": "7".repeat(64),
                    "createdAt": "2026-04-07T00:00:00.000Z",
                    "joinedAt": "2026-04-07T00:00:00.000Z",
                    "updatedAt": "2026-04-07T00:00:00.000Z",
                }],
            },
            "groups": {
                "organizationId": organization_id,
                "memberGroupId": "members",
                "groups": [{
                    "groupId": "members",
                    "organizationId": organization_id,
                    "isBuiltin": true,
                    "createdAt": "2026-04-07T00:00:00.000Z",
                    "currentState": {
                        "version": 1,
                        "keyEpoch": 1,
                        "keyFingerprint": "4".repeat(64),
                        "stateHash": "5".repeat(64),
                        "memberCount": 1,
                    },
                }],
            },
            "groupMemberships": {
                "organizationId": organization_id,
                "groups": [{
                    "groupId": "members",
                    "stateHash": "5".repeat(64),
                    "members": [{ "userId": "u-1", "role": "member" }],
                }],
                "deletedGroupIds": [],
            },
            "grants": { "organizationId": organization_id, "grants": [] },
            "organizationPolicy": {
                "organizationId": organization_id,
                "currentState": {
                    "version": 1,
                    "keyEpoch": 1,
                    "keyFingerprint": "1".repeat(64),
                    "stateHash": "2".repeat(64),
                    "memberCount": 1,
                },
            },
        },
    })
}

#[test]
fn an_overtaken_read_model_pass_starts_over_before_it_counts_as_a_rollback() {
    let (mut sync, _) = Sync::with_background_request();
    let org = "11111111-1111-4111-8111-111111111111";
    let started = crate::test_host::remote_org_proto(
        &sync.host,
        &mut sync.state,
        &crate::test_host::org_sync_read_model_req(org, "u-1"),
    );
    let pass = crate::test_host::find_proto_http(&started).unwrap().0;

    // Another read verifies a newer policy while the page is on its way.
    let mut storage = HostStoragePort::new(&sync.host);
    advance_principal_policy_checkpoint(
        &mut storage,
        "organization",
        org,
        org,
        2,
        &"3".repeat(64),
        "2026-04-07T00:00:00.000Z",
    )
    .unwrap();
    let (answer, _) = identity_answer("u-bob", 0x31);
    let other = start_import(&mut sync, "u-bob");
    sync.deliver(other, 200, &answer);

    let again = sync.deliver(pass, 200, &read_model_page(org));
    assert!(again["lastWorkflowResult"].is_null(), "{again}");
    let (retry, _, url, _) = first_http(&again);
    assert!(url.contains("/read-model"), "{url}");
    let incidents = |sync: &Sync| {
        list_security_incidents(&mut HostStoragePort::new(&sync.host), 10)
            .unwrap()
            .len()
    };
    assert_eq!(incidents(&sync), 0);

    let refused = sync.deliver(retry, 200, &read_model_page(org));
    assert_eq!(refused["lastWorkflowResult"]["requestId"], json!(pass));
    assert_eq!(refused["lastWorkflowResult"]["ok"], false, "{refused}");
    assert_eq!(incidents(&sync), 1);
}

#[test]
fn a_refused_session_stops_a_read_between_its_requests() {
    let (mut sync, ticket) = Sync::with_background_request();
    let read = start_import(&mut sync, "u-bob");
    let other = sync.start_read();
    let expired = json!({ "error": "Session expired", "code": "session_refresh_required" });
    sync.deliver(other, 401, &expired);

    // The server asks this read to try again, which the session cannot do.
    let pending = json!({ "code": "principal_history_preparation_pending", "committed": false });
    let stopped = sync.deliver(read, 202, &pending);
    assert!(!sends_http(&stopped), "{stopped}");
    let result = &stopped["lastWorkflowResult"];
    assert_eq!(result["requestId"], json!(read));
    assert!(result["error"].as_str().unwrap().contains("being renewed"));
    assert_eq!(result["errorCode"], "session_refresh_required");
    assert_eq!(stopped["activeHttpRequestIds"], json!([ticket]));
    let renewal = sync.deliver(ticket, 401, &expired);
    assert!(first_http(&renewal).2.ends_with("/auth/challenge"));
}

#[test]
fn a_refused_session_stops_a_held_read_between_its_requests() {
    let (mut sync, replay) = with_open_replay();
    let read = start_import(&mut sync, "u-bob");
    let pending = json!({ "code": "principal_history_preparation_pending", "committed": false });
    sync.deliver(read, 202, &pending);
    let ended = sync.deliver(
        replay,
        401,
        &json!({ "error": "Session expired", "code": "session_refresh_required" }),
    );
    let result = &ended["lastWorkflowResult"];
    assert_eq!(result["requestId"], json!(read), "{ended}");
    assert!(result["error"].as_str().unwrap().contains("being renewed"));
    assert_eq!(ended["activeForegroundWorkflowIds"], json!([]));
}

#[test]
fn every_page_is_judged_by_when_it_was_asked_for() {
    let (mut sync, _) = Sync::with_background_request();
    let org = "11111111-1111-4111-8111-111111111111";
    let sync_read_model = crate::test_host::org_sync_read_model_req(org, "u-1");
    let first = crate::test_host::find_proto_http(&crate::test_host::remote_org_proto(
        &sync.host,
        &mut sync.state,
        &sync_read_model,
    ))
    .unwrap()
    .0;
    let synced = sync.deliver(first, 200, &read_model_page(org));
    assert_eq!(synced["lastWorkflowResult"]["ok"], true, "{synced}");

    // Another read commits while the first page is on its way, not the second.
    let pass = crate::test_host::find_proto_http(&crate::test_host::remote_org_proto(
        &sync.host,
        &mut sync.state,
        &sync_read_model,
    ))
    .unwrap()
    .0;
    let (answer, _) = identity_answer("u-bob", 0x31);
    let other = start_import(&mut sync, "u-bob");
    sync.deliver(other, 200, &answer);
    let expired = json!({ "error": "cursor", "code": "organization_read_model_cursor_invalid" });
    let next = first_http(&sync.deliver(pass, 400, &expired)).0;
    advance_principal_policy_checkpoint(
        &mut HostStoragePort::new(&sync.host),
        "organization",
        org,
        org,
        2,
        &"3".repeat(64),
        "2026-04-07T00:00:00.000Z",
    )
    .unwrap();

    let refused = sync.deliver(next, 200, &read_model_page(org));
    assert!(!sends_http(&refused), "{refused}");
    assert_eq!(refused["lastWorkflowResult"]["ok"], false, "{refused}");
}

#[test]
fn a_chain_checked_mid_read_counts_as_a_trust_commit() {
    let mut server = MockAuthServer::new(TEST_USER_ID);
    let keys = RootKeys::new();
    let (host, state) = enroll_root(&mut server, &keys);
    let mut sync = Sync { host, state };
    let fp = keys.open_identity(&sync.host, &mut sync.state);
    let started = crate::test_host::remote_auth_proto(
        &sync.host,
        &mut sync.state,
        &keys.list_devices_req(Some(&fp)),
    );
    let epoch = |sync: &Sync| sync.state.sync.as_ref().unwrap().trust_epoch();
    let before = epoch(&sync);
    let (chain, method, url, body) = crate::test_host::find_proto_http(&started).unwrap();
    let (code, resp) = server.handle(&method, &url, &body);
    let asks_keys = crate::test_host::deliver_http_json_proto(
        &sync.host,
        &mut sync.state,
        chain,
        u32::from(code),
        &resp,
    );
    assert!(
        crate::test_host::find_proto_http(&asks_keys)
            .unwrap()
            .2
            .ends_with("/auth/device-state/keys")
    );
    assert_ne!(epoch(&sync), before);
}
