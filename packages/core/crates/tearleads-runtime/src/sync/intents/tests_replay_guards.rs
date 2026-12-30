//! Workflows that write local rows at once, while another one replays against them.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, get_trusted_user_identity_pin,
};
use tearleads_core::keying::base64::encode_canonical_base64;

use crate::auth::tests_remote_auth_ops::{call_raw, first_http};
use crate::host_bridge::HostStoragePort;
use crate::org::tests_remote_org_mutations::gen_keys;
use crate::sync::tests_http_slot_races::{import_user, open_replay, with_open_replay};
use crate::sync::tests_http_slots::{Sync, sends_http};
use crate::sync::tests_live_sync::setup_authed_engine;

#[test]
fn raising_a_pin_never_writes_under_an_open_replay() {
    let (host, state, _) = setup_authed_engine(true);
    let mut sync = Sync { host, state };
    for (user, seed) in [("u-bob", 0x31), ("u-eve", 0x32)] {
        gen_keys(seed).pin_as(&sync.host, user, IdentityPinProvenance::Observed);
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
    gen_keys(0x31).pin_as(&sync.host, "u-bob", IdentityPinProvenance::Observed);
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
