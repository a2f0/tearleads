//! What overlapping operations may change under each other: open replays, local
//! caches, held citations, and trust checkpoints.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::checkpoints::advance_principal_policy_checkpoint;
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, get_trusted_user_identity_pin,
};
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::pqc::{ml_dsa87_keygen, ml_kem1024_keygen};
use tearleads_engine::sync::hex_lower;

use crate::host_bridge::HostStoragePort;
use crate::tests_create_adoption_recovery::create_child_id;
use crate::tests_http_slots::{Sync, sends_http, timer};
use crate::tests_intent_replay_extra::upsert_synced_ctr;
use crate::tests_live_sync::setup_authed_engine;
use crate::tests_mutations::ROOT_ID;
use crate::tests_remote_auth_ops::first_http;
use crate::tests_remote_pairing_fixtures::{
    MockAuthServer, RootKeys, TEST_USER_ID, answer_request, enroll_root,
};

fn identity_answer(user_id: &str, seed: u8) -> (Value, String) {
    let (signing, _) = ml_dsa87_keygen(&[seed; 32]).unwrap();
    let (encapsulation, _) = ml_kem1024_keygen(&[seed; 64]).unwrap();
    let fingerprint = hex_lower(&sha256_bytes(&signing));
    let answer = json!({
        "userId": user_id,
        "signingPublicKey": encode_canonical_base64(&signing),
        "signingKeyFingerprint": fingerprint,
        "encapsulationPublicKey": encode_canonical_base64(&encapsulation),
        "encapsulationKeyFingerprint": hex_lower(&sha256_bytes(&encapsulation)),
    });
    (answer, fingerprint)
}

fn import_user(user_id: &str) -> Value {
    import_user_by(user_id, "link")
}

fn import_user_by(user_id: &str, provenance: &str) -> Value {
    json!({
        "operation": "importVerifiedUser",
        "userId": user_id,
        "provenance": provenance,
        "useCachedPin": true,
    })
}

#[test]
fn a_pin_that_lands_mid_read_does_not_make_the_read_diverge() {
    let (mut sync, _) = Sync::with_background_request();
    let (answer, fingerprint) = identity_answer("u-bob", 0x31);
    let first = first_http(&sync.call("remoteOrgWorkflow", &import_user("u-bob"))).0;
    let second = first_http(&sync.call("remoteOrgWorkflow", &import_user("u-bob"))).0;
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
    let read = first_http(&sync.call("remoteOrgWorkflow", &import_user("u-bob"))).0;
    sync.deliver(read, 200, &answer);
    sync.deliver(ticket, 200, &Sync::ticket_answer());
    assert_eq!(sync.try_exclusive()["ok"], true);

    let cached = sync.call("remoteOrgWorkflow", &import_user("u-bob"));
    assert!(!sends_http(&cached));
    assert_eq!(cached["lastWorkflowResult"]["ok"], true);
}

/// Opens a runtime with credentials and a local folder create being replayed.
/// Returns the replay's request ID.
fn with_open_replay() -> (Sync, u64) {
    let (host, state, _) = setup_authed_engine(true);
    open_replay(Sync { host, state })
}

fn open_replay(mut sync: Sync) -> (Sync, u64) {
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
    let commits = first_http(&sync.call("remoteOrgWorkflow", &import_user("u-bob"))).0;
    let also_commits = first_http(&sync.call("remoteOrgWorkflow", &import_user("u-eve"))).0;
    let reads_only = sync.start_read("ctr-1");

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
    let next = sync.call("syncOnTimer", &json!({ "timerId": timer(&ended).0 }));
    assert_eq!(next["lastWorkflowResult"]["requestId"], json!(also_commits));
    assert_eq!(next["activeForegroundWorkflowIds"], json!([]));
}

#[test]
fn a_query_reads_its_answer_with_the_citations_it_sent() {
    let (mut sync, _) = Sync::with_background_request();
    let hash = "c".repeat(64);
    sync.state
        .sync
        .as_mut()
        .unwrap()
        .engine
        .held_citations_mut()
        .insert_served_bundle(json!({ "manifestHash": hash, "manifest": {}, "event": {} }));
    let read = sync.start_read("ctr-1");
    // Another operation evicts the cited bundle and learns a new one.
    let other = "d".repeat(64);
    {
        let held = sync
            .state
            .sync
            .as_mut()
            .unwrap()
            .engine
            .held_citations_mut();
        held.bundles.clear();
        held.insert_served_bundle(json!({ "manifestHash": other, "manifest": {}, "event": {} }));
    }
    let answer = json!({
        "bundles": {},
        "omittedBundles": [hash],
        "policyEvidenceByOrganization": {},
        "results": [{ "containerId": "ctr-1", "failure": { "status": 403, "error": "no" } }],
    });
    let settled = sync.deliver(read, 200, &answer);
    assert_eq!(settled["lastWorkflowResult"]["ok"], true, "{settled}");
    let held = sync
        .state
        .sync
        .as_mut()
        .unwrap()
        .engine
        .held_citations_mut();
    assert_eq!(held.bundles.keys().collect::<Vec<_>>(), [&other]);
}

#[test]
fn a_renewal_waits_only_until_held_reads_are_answered() {
    let (mut sync, replay) = with_open_replay();
    let (answer, _) = identity_answer("u-bob", 0x31);
    let held: Vec<u64> = ["u-bob", "u-eve"]
        .map(|user| first_http(&sync.call("remoteOrgWorkflow", &import_user(user))).0)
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
    let next = sync.call("syncOnTimer", &json!({ "timerId": timer(&ended).0 }));
    assert_eq!(next["lastWorkflowResult"]["requestId"], json!(held[1]));
    assert_eq!(next["activeForegroundWorkflowIds"], json!([]));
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
    let started = sync.call(
        "remoteOrgWorkflow",
        &json!({
            "operation": "syncReadModel",
            "organizationId": org,
            "requesterUserId": "u-1",
        }),
    );
    let pass = first_http(&started).0;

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
    let other = first_http(&sync.call("remoteOrgWorkflow", &import_user("u-bob"))).0;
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
fn raising_a_pin_never_writes_under_an_open_replay() {
    let (host, state, _) = setup_authed_engine(true);
    let mut sync = Sync { host, state };
    for (user, seed) in [("u-bob", 0x31), ("u-eve", 0x32)] {
        let (answer, _) = identity_answer(user, seed);
        let read = sync.call("remoteOrgWorkflow", &import_user_by(user, "observed"));
        sync.deliver(first_http(&read).0, 200, &answer);
    }

    let local = sync.call("remoteOrgWorkflow", &import_user("u-bob"));
    assert!(!sends_http(&local), "{local}");
    assert_eq!(local["lastWorkflowResult"]["data"]["provenance"], "link");

    let (mut sync, _) = open_replay(sync);
    let held = sync.call("remoteOrgWorkflow", &import_user("u-eve"));
    assert!(first_http(&held).2.ends_with("/auth/user-identity/u-eve"));
    let pin = get_trusted_user_identity_pin(
        &mut HostStoragePort::new(&sync.host),
        "https://api.example",
        "u-eve",
    );
    assert_eq!(
        pin.unwrap().unwrap().provenance,
        IdentityPinProvenance::Observed
    );
}

#[test]
fn a_refused_session_stops_a_read_between_its_requests() {
    let (mut sync, ticket) = Sync::with_background_request();
    let read = first_http(&sync.call("remoteOrgWorkflow", &import_user("u-bob"))).0;
    let other = sync.start_read("ctr-1");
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
fn recovering_attachments_runs_alone() {
    let (mut sync, _) = with_open_replay();
    sync.call(
        "installBlobKey",
        &json!({ "blobKeyBase64": encode_canonical_base64(&[0x11; 32]), "blobNamespace": "ns" }),
    );
    let mut recover = |params: &Value| {
        let refused = crate::tests_remote_auth_ops::call_raw(
            &sync.host,
            &mut sync.state,
            "remoteContainerMutation",
            params,
        );
        let status = sync.call("syncStatus", &json!({}));
        (
            refused["code"].clone(),
            status["canStartForegroundConcurrent"].clone(),
        )
    };
    let mut params = json!({
        "operation": "recoverDetachedAttachments",
        "localId": "l-1",
        "attachments": [],
    });
    // An invalid call must not hold other workflows back.
    assert_eq!(recover(&params), (json!("invalid_params"), json!(true)));
    params["documentId"] = json!("d-1");
    assert_eq!(recover(&params), (json!("sync_http_busy"), json!(false)));
}

#[test]
fn a_refused_session_stops_a_held_read_between_its_requests() {
    let (mut sync, replay) = with_open_replay();
    let read = first_http(&sync.call("remoteOrgWorkflow", &import_user("u-bob"))).0;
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
    let sync_read_model = json!({
        "operation": "syncReadModel",
        "organizationId": org,
        "requesterUserId": "u-1",
    });
    let first = first_http(&sync.call("remoteOrgWorkflow", &sync_read_model)).0;
    let synced = sync.deliver(first, 200, &read_model_page(org));
    assert_eq!(synced["lastWorkflowResult"]["ok"], true, "{synced}");

    // Another read commits while the first page is on its way, not the second.
    let pass = first_http(&sync.call("remoteOrgWorkflow", &sync_read_model)).0;
    let (answer, _) = identity_answer("u-bob", 0x31);
    let other = first_http(&sync.call("remoteOrgWorkflow", &import_user("u-bob"))).0;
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
    let started = sync.call(
        "remoteAuthWorkflow",
        &json!({
            "operation": "listDevices",
            "userId": TEST_USER_ID,
            "rootSigningPublicKeyBase64": keys.verify,
            "rootRecoveryPublicKeyBase64": keys.encap,
            "unwrapSecretKeyBase64": keys.decap,
        }),
    );
    let epoch = |sync: &Sync| sync.state.sync.as_ref().unwrap().trust_epoch();
    let before = epoch(&sync);
    let chain = first_http(&started).0;
    let Sync { host, state } = &mut sync;
    let asks_keys = answer_request(host, state, &mut server, &started, chain);
    assert!(
        first_http(&asks_keys)
            .2
            .ends_with("/auth/device-state/keys")
    );
    assert_ne!(epoch(&sync), before);
}
