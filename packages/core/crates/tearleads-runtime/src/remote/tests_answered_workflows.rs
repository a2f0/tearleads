//! A concurrent workflow of several requests, while other work changes the local
//! rows between them.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::repos::device_enrollments::{
    get_user_device_enrollment, save_user_device_enrollment,
};
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};

use crate::auth::tests_remote_auth_ops::first_http;
use crate::auth::tests_remote_pairing_fixtures::{MockAuthServer, TEST_USER_ID};
use crate::host_bridge::HostStoragePort;
use crate::remote::commands_answered_workflow::attempts_for;
use crate::remote::tests_remote_operations::token_of_another_device;
use crate::sync::tests_http_slots::{Sync, sends_http};

/// Asks which devices are signed in. Returns the request.
fn list_sessions(sync: &mut Sync) -> u64 {
    let started = crate::test_host::auth_op_proto(
        &sync.host,
        &mut sync.state,
        tearleads_proto::engine::v1::RemoteAuthWorkflowOperation::ListSessions,
    );
    let (request, _, url, _) = crate::test_host::find_proto_http(&started).unwrap();
    assert!(url.ends_with("/auth/sessions"), "{url}");
    request
}

/// Asks to be paired with the account of `u-1`.
fn start_pairing(sync: &mut Sync) -> tearleads_proto::engine::v1::SyncStatus {
    let mut req = crate::test_host::auth_op_req(
        tearleads_proto::engine::v1::RemoteAuthWorkflowOperation::StartDevicePairing,
    );
    req.claim_token = Some("claim-pairing-0123456789".to_owned());
    req.user_id = Some("u-1".to_owned());
    crate::test_host::remote_auth_proto(&sync.host, &mut sync.state, &req)
}

/// This install gives up its device.
fn give_up_device(sync: &Sync) {
    let mut storage = HostStoragePort::new(&sync.host);
    let row = get_user_device_enrollment(&mut storage, "https://api.example", "u-1");
    let mut row = row.unwrap().unwrap();
    row.mark_removed("2026-04-02T00:00:00.000Z");
    let _ = save_user_device_enrollment(&mut storage, &row, false).unwrap();
}

#[test]
fn a_row_that_changes_between_two_requests_does_not_stop_the_workflow() {
    let (mut sync, _) = Sync::with_background_request();
    let (check, _, url, _) = crate::test_host::find_proto_http(&start_pairing(&mut sync)).unwrap();
    assert!(url.ends_with("/auth/challenge"), "{url}");
    let unknown = json!({ "error": "Unknown fingerprint" });
    let (pairing, _, url, _) = first_http(&sync.deliver(check, 404, &unknown));
    assert!(url.ends_with("/auth/device-pairing"), "{url}");

    // The workflow asks nothing about a device that is gone, so its first answer is no
    // longer the one it needs first.
    give_up_device(&sync);
    let pairing_id = "a".repeat(32);
    let paired = json!({
        "pairingId": pairing_id,
        "statusToken": "b".repeat(64),
        "expiresAt": "2026-06-01T00:10:00.000Z",
    });
    let done = sync.deliver(pairing, 201, &paired);
    let result = &done["lastWorkflowResult"];
    assert_eq!(result["requestId"], json!(check), "{done}");
    assert_eq!(result["ok"], true, "{done}");
    assert_eq!(result["data"]["pairingId"], json!(pairing_id));
}

#[test]
fn a_server_that_is_still_preparing_is_asked_again() {
    let (mut sync, _) = Sync::with_background_request();
    let listed = list_sessions(&mut sync);
    let pending = json!({ "code": "principal_history_preparation_pending", "committed": false });
    let mut status = sync.deliver(listed, 202, &pending);
    let mut attempts = 1;
    while sends_http(&status) {
        let (request, _, url, _) = first_http(&status);
        assert!(url.ends_with("/auth/sessions"), "{url}");
        attempts += 1;
        status = sync.deliver(request, 202, &pending);
    }
    assert_eq!(attempts, 8, "gives up in the end");
    assert_eq!(status["lastWorkflowResult"]["requestId"], json!(listed));
    assert_eq!(status["lastWorkflowResult"]["ok"], false, "{status}");
}

#[test]
fn a_workflow_never_answers_another_users_session() {
    let (mut sync, _) = Sync::with_background_request();
    let listed = list_sessions(&mut sync);
    let engine = &mut sync.state.sync.as_mut().unwrap().engine;
    let mut other = engine.session().unwrap().clone();
    other.user_id = "u-2".to_owned();
    engine.replace_session_snapshot(Some(other));
    let settled = sync.deliver(listed, 200, &json!({ "sessions": [] }));
    let result = &settled["lastWorkflowResult"];
    assert_eq!(result["ok"], false, "{settled}");
    assert!(result["error"].as_str().unwrap().contains("user changed"));
}

#[test]
fn only_a_server_that_says_it_is_preparing_is_asked_again() {
    let (mut sync, _) = Sync::with_background_request();
    let listed = list_sessions(&mut sync);
    let unexpected = sync.deliver(listed, 202, &json!({ "status": "accepted" }));
    assert!(!sends_http(&unexpected), "{unexpected}");
    assert_eq!(unexpected["lastWorkflowResult"]["ok"], false);

    // A request that changes the server is never repeated, whatever it answers.
    give_up_device(&sync);
    let (pairing, _, url, _) =
        crate::test_host::find_proto_http(&start_pairing(&mut sync)).unwrap();
    assert!(url.ends_with("/auth/device-pairing"), "{url}");
    let pending = json!({ "code": "principal_history_preparation_pending", "committed": false });
    let answered = sync.deliver(pairing, 202, &pending);
    assert!(!sends_http(&answered), "{answered}");
    assert_eq!(answered["lastWorkflowResult"]["ok"], false);
}

/// The server has changed the request of a device that asks to be paired. Whatever the run
/// wrote is taken back, so its incident is written after that.
#[test]
fn a_forgery_outlives_the_run_that_found_it() {
    let mut server = MockAuthServer::new(TEST_USER_ID);
    let token = token_of_another_device(&mut server);
    let (mut sync, _) = Sync::with_background_request();
    let mut req = crate::test_host::auth_op_req(
        tearleads_proto::engine::v1::RemoteAuthWorkflowOperation::InspectDevicePairing,
    );
    req.pairing_token = Some(token.as_str().unwrap().to_owned());
    let asked = crate::test_host::remote_auth_proto(&sync.host, &mut sync.state, &req);
    let (request, method, url, body) = crate::test_host::find_proto_http(&asked).unwrap();
    let (status, mut answer) = server.handle(&method, &url, &body);
    let signature = answer["selfSignature"].as_str().unwrap();
    let mut signature = decode_canonical_base64(signature).unwrap();
    signature[0] ^= 1;
    answer["selfSignature"] = json!(encode_canonical_base64(&signature));

    let refused = sync.deliver(request, status, &answer);
    assert_eq!(refused["lastWorkflowResult"]["ok"], false, "{refused}");
    let incidents = list_security_incidents(&mut HostStoragePort::new(&sync.host), 10).unwrap();
    let recorded = incidents
        .iter()
        .map(|it| (it.code.as_str(), it.operation.as_str()));
    let recorded = recorded.collect::<Vec<_>>();
    assert_eq!(recorded, [("signature_mismatch", "inspectDevicePairing")]);
}

#[test]
fn each_request_has_its_own_count_of_preparation_attempts() {
    assert_eq!(attempts_for([1; 32], [1; 32], 7), 7);
    assert_eq!(attempts_for([1; 32], [2; 32], 7), 1);
}
