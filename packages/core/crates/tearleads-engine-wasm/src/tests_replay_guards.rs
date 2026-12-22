//! Workflows that write local rows at once, while another one replays against them.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, TrustedUserIdentityPin, get_trusted_user_identity_pin,
    upsert_trusted_user_identity_pin,
};
use tearleads_core::keying::base64::encode_canonical_base64;

use crate::host_bridge::HostStoragePort;
use crate::tests_answered_workflows::{hold_directory, members_answer};
use crate::tests_http_slot_races::{identity_answer, import_user, open_replay, with_open_replay};
use crate::tests_http_slots::{Sync, sends_http};
use crate::tests_live_sync::setup_authed_engine;
use crate::tests_remote_auth_ops::{call_raw, first_http};
use crate::tests_remote_org_groups::{
    GroupFixture, MEMBER_GRP, ORG_ID, build_fixture, cache_policy,
};

/// Pins `user` by the keys of [`identity_answer`], as a member whom a policy names.
fn observe(sync: &Sync, user: &str, seed: u8) {
    let (answer, _) = identity_answer(user, seed);
    let text = |field: &str| answer[field].as_str().unwrap().to_owned();
    let pin = TrustedUserIdentityPin {
        identity_trust_domain: "https://api.example".to_owned(),
        user_id: user.to_owned(),
        format_version: 1,
        signing_suite: "ML-DSA-87".to_owned(),
        signing_public_key: text("signingPublicKey"),
        signing_key_fingerprint: text("signingKeyFingerprint"),
        encapsulation_suite: "ML-KEM-1024".to_owned(),
        encapsulation_public_key: text("encapsulationPublicKey"),
        encapsulation_key_fingerprint: text("encapsulationKeyFingerprint"),
        first_seen_at: "2026-04-01T00:00:00Z".to_owned(),
        provenance: IdentityPinProvenance::Observed,
    };
    let _ = upsert_trusted_user_identity_pin(&mut HostStoragePort::new(&sync.host), &pin).unwrap();
}

#[test]
fn raising_a_pin_never_writes_under_an_open_replay() {
    let (host, state, _) = setup_authed_engine(true);
    let mut sync = Sync { host, state };
    for (user, seed) in [("u-bob", 0x31), ("u-eve", 0x32)] {
        observe(&sync, user, seed);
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

/// Asks to recover one attachment whose file is not on this device.
fn recover_attachment(sync: &mut Sync) -> Value {
    sync.call(
        "installBlobKey",
        &json!({ "blobKeyBase64": encode_canonical_base64(&[0x11; 32]), "blobNamespace": "ns" }),
    );
    call_raw(
        &sync.host,
        &mut sync.state,
        "remoteContainerMutation",
        &json!({
            "operation": "recoverDetachedAttachments",
            "localId": "l-1",
            "documentId": "d-1",
            "attachments": [{
                "slotId": "slot-1",
                "name": "a.txt",
                "mimeType": "text/plain",
                "byteLength": 3,
                "contentSha256": "a".repeat(64),
            }],
        }),
    )
}

#[test]
fn recovering_attachments_runs_alone_and_gets_the_next_turn() {
    let (mut sync, replay) = with_open_replay();
    // An invalid call holds nothing back.
    let invalid = call_raw(
        &sync.host,
        &mut sync.state,
        "remoteContainerMutation",
        &json!({ "operation": "recoverDetachedAttachments", "localId": "l-1" }),
    );
    assert_eq!(invalid["ok"], false);
    assert_ne!(invalid["code"], "sync_http_busy", "{invalid}");
    let status = sync.call("syncStatus", &json!({}));
    assert_eq!(status["canStartForegroundConcurrent"], true);

    let refused = recover_attachment(&mut sync);
    assert_eq!(refused["code"], "sync_http_busy", "{refused}");
    // Nothing new starts until the work in flight has drained.
    let mut active = vec![json!(replay)];
    while let Some(request) = active.pop() {
        let drained = sync.deliver(request.as_u64().unwrap(), 500, &json!({ "error": "no" }));
        assert!(!sends_http(&drained), "{drained}");
        active.clone_from(drained["activeHttpRequestIds"].as_array().unwrap());
    }
    let started = &recover_attachment(&mut sync)["result"];
    let request = first_http(started).0;
    assert_eq!(started["activeHttpRequestIds"], json!([request]));
}

#[test]
fn raising_a_pin_never_writes_while_signing_out() {
    let (mut sync, _) = Sync::with_background_request();
    observe(&sync, "u-bob", 0x31);
    sync.call("remoteAuthWorkflow", &json!({ "operation": "logout" }));

    let refused = call_raw(
        &sync.host,
        &mut sync.state,
        "remoteOrgWorkflow",
        &import_user("u-bob"),
    );
    assert_eq!(refused["code"], "sync_http_busy", "{refused}");
    let pin = get_trusted_user_identity_pin(
        &mut HostStoragePort::new(&sync.host),
        "https://api.example",
        "u-bob",
    );
    assert_eq!(
        pin.unwrap().unwrap().provenance,
        IdentityPinProvenance::Observed
    );
}

/// Loads the Members history at its head, as the group manager does.
fn load_members_history(sync: &mut Sync, fx: &GroupFixture) -> Value {
    sync.call(
        "remoteOrgWorkflow",
        &json!({
            "operation": "loadPolicyHistory",
            "organizationId": ORG_ID,
            "principalType": "group",
            "principalId": MEMBER_GRP,
            "pinnedStateHash": fx.members.head.state_hash,
            "signers": [{
                "userId": "u-1",
                "signingPublicKeyBase64": encode_canonical_base64(&fx.alice.verify_key),
            }],
        }),
    )
}

#[test]
fn a_cached_history_changes_no_keys_under_a_replay() {
    let (host, state, _) = setup_authed_engine(true);
    let mut sync = Sync { host, state };
    let fx = build_fixture(&sync.host);
    hold_directory(&sync.host, &fx.directory);
    cache_policy(&sync.host, &fx.admins);
    let knows_group = |sync: &Sync| {
        let runtime = sync.state.sync.as_ref().unwrap();
        let executor = runtime.executor.as_ref().unwrap();
        executor.group_policies().get(MEMBER_GRP).is_some()
    };
    let without_group = sync.state.sync.as_ref().unwrap().executor.clone();
    let asked = first_http(&load_members_history(&mut sync, &fx)).0;
    let loaded = sync.deliver(asked, 200, &members_answer(&fx));
    assert_eq!(loaded["lastWorkflowResult"]["ok"], true, "{loaded}");
    assert!(knows_group(&sync));

    sync.state.sync.as_mut().unwrap().executor = without_group;
    let (mut sync, _) = open_replay(sync);
    let cached = load_members_history(&mut sync, &fx);
    assert!(!sends_http(&cached), "{cached}");
    assert_eq!(cached["lastWorkflowResult"]["ok"], true, "{cached}");
    assert!(!knows_group(&sync));
}
