#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, UserDeviceEnrollment, save_user_device_enrollment,
};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_core::pqc::{ml_dsa87_keygen, ml_kem1024_keygen};
use tearleads_engine::sync::hex_lower;
use tearleads_proto::engine::v1 as pb;
use tearleads_proto::v1::ErrorCode;

use crate::host_bridge::HostStoragePort;
use crate::session_state::WasmEngineState;
use crate::test_host::{
    NativeCallbackHost, assert_proto_err_tag, auth_op_proto, auth_op_req, auth_pairing_req,
    deliver_http_json_proto, find_proto_http, init_sync_session, last_remote_workflow_result,
    open_identity_proto, parse_workflow_data_json, remote_auth_proto, remote_auth_res_proto,
    take_remote_data_proto,
};
pub(crate) use crate::test_host::{deliver_json_result as deliver_json, sync_step_json};

const CLAIM_TOKEN: &str = "claim-nonce-auth-ops-0123456789abcdef";

pub(crate) fn setup_sync(authenticated: bool) -> (NativeCallbackHost, WasmEngineState) {
    let host = NativeCallbackHost::open_memory().unwrap();
    let state = start_app(&host, "u-1", authenticated);
    (host, state)
}

/// Starts the app of `user_id` on what `host` has stored.
pub(crate) fn start_app(
    host: &NativeCallbackHost,
    user_id: &str,
    authenticated: bool,
) -> WasmEngineState {
    let mut state = WasmEngineState::new();
    crate::test_host::migrate_schema_proto(host, &mut state);
    init_sync_session(
        host,
        &mut state,
        user_id,
        "dev-1",
        authenticated.then_some("tok-initial"),
    );
    state
}

pub(crate) fn first_http(result: &Value) -> (u64, String, String, Value) {
    let eff = result["effects"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["type"] == "sendHttp")
        .unwrap_or_else(|| panic!("expected sendHttp effect, got {result}"));
    let body = eff["bodyBase64"]
        .as_str()
        .and_then(decode_canonical_base64)
        .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
        .unwrap_or(Value::Null);
    (
        eff["requestId"].as_u64().unwrap(),
        eff["method"].as_str().unwrap().to_owned(),
        eff["url"].as_str().unwrap().to_owned(),
        body,
    )
}

pub(super) fn open_seeded_identity(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    sign_seed: u8,
    rec_seed: u8,
) -> String {
    let (verify, sign) = ml_dsa87_keygen(&[sign_seed; 32]).unwrap();
    let (encap, decap) = ml_kem1024_keygen(&[rec_seed; 64]).unwrap();
    open_identity_proto(host, state, &verify, &sign, &encap, &decap).signing_fingerprint
}

/// Starts to log out, and returns the ID of the request.
#[track_caller]
pub(super) fn start_logout(host: &NativeCallbackHost, state: &mut WasmEngineState) -> u64 {
    let sent = auth_op_proto(host, state, pb::RemoteAuthWorkflowOperation::Logout);
    take_post(&sent, "/auth/logout").0
}

/// The request that `status` sends, which has to be a POST to `path`: its ID and body.
#[track_caller]
fn take_post(status: &pb::SyncStatus, path: &str) -> (u64, Value) {
    let (request_id, method, url, body) = find_proto_http(status).unwrap();
    assert_eq!(method, "POST", "{url}");
    assert!(url.ends_with(path), "{url}");
    (request_id, body)
}

/// Answers a sign-in with a challenge and then with `signed_in`. Returns the step after
/// that, and the bodies of the two requests.
#[track_caller]
pub(super) fn answer_sign_in(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    started: &pb::SyncStatus,
    signed_in: &Value,
) -> (pb::SyncStatus, [Value; 2]) {
    let (request_id, asked) = take_post(started, "/auth/challenge");
    let challenge = json!({ "challenge": "a".repeat(64) });
    let step = deliver_http_json_proto(host, state, request_id, 200, &challenge);
    let (request_id, proof) = take_post(&step, "/auth/verify");
    let done = deliver_http_json_proto(host, state, request_id, 200, signed_in);
    (done, [asked, proof])
}

/// The result that everybody hears of has none of the secrets in `signed_in`. Only whoever
/// has the claim token gets them.
#[track_caller]
pub(super) fn assert_secrets_are_claimed(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    done: &pb::SyncStatus,
    claim_token: &str,
    signed_in: &Value,
) {
    let result = last_remote_workflow_result(done);
    assert!(result.ok);
    assert_eq!(result.sensitive_result_available, Some(true));
    let heard = parse_workflow_data_json(result);
    let claimed = take_remote_data_proto(host, state, result.request_id.unwrap(), claim_token);
    for name in ["token", "wsTicket", "twoFactorDeviceToken"] {
        assert!(heard.get(name).is_none(), "{name}");
        assert!(signed_in[name].is_string(), "{name}");
        assert_eq!(claimed[name], signed_in[name], "{name}");
    }
}

#[test]
fn remote_auth_login_enforces_claim_token_redacts_secrets_and_supports_enrolled_device() {
    let (host, mut state) = setup_sync(false);
    let root_fp = open_seeded_identity(&host, &mut state, 0x31, 0x32);

    // Security check: login MUST reject missing claimToken before emitting HTTP.
    let mut req = auth_op_req(pb::RemoteAuthWorkflowOperation::Login);
    req.use_open_root_identity = true;
    req.root_signing_key_fingerprint = Some(root_fp.clone());
    let no_token = remote_auth_res_proto(&host, &mut state, &req).unwrap_err();
    assert_proto_err_tag(&no_token, ErrorCode::InvalidArgument, "invalid_params");

    // 1) Root key login with claimToken redacts token/wsTicket/twoFactorDeviceToken in broadcast.
    req.add_device = true;
    req.claim_token = Some(CLAIM_TOKEN.to_owned());
    let step1 = remote_auth_proto(&host, &mut state, &req);
    let signed_in = json!({
        "authenticated": true,
        "userId": "u-1",
        "token": "secret-session-tok-1",
        "wsTicket": "secret-ws-ticket-1",
        "twoFactorDeviceToken": "secret-tf-dev-1",
        "organizationId": "org-1",
        "rootContainerId": "ctr-1",
        "isRoot": false
    });
    let (done, [_, verify_body]) = answer_sign_in(&host, &mut state, &step1, &signed_in);
    assert_eq!(verify_body["fingerprint"], root_fp);
    let done = refuse_enrollment(&host, &mut state, &done);
    assert!(done.authenticated);
    assert_secrets_are_claimed(&host, &mut state, &done, CLAIM_TOKEN, &signed_in);

    // 2) Logout clears session on runtime.
    let lreq = start_logout(&host, &mut state);
    let logout_done =
        deliver_http_json_proto(&host, &mut state, lreq, 200, &json!({ "loggedOut": true }));
    assert!(!logout_done.authenticated);
    assert_eq!(
        parse_workflow_data_json(last_remote_workflow_result(&logout_done))["loggedOut"],
        true
    );
}

/// Refuses to add the install to the account that the root key has just opened. The sign-in
/// stands without that.
pub(super) fn refuse_enrollment(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    signed_in: &pb::SyncStatus,
) -> pb::SyncStatus {
    let (request_id, _, url, _) = find_proto_http(signed_in).unwrap();
    assert!(url.contains("/auth/device-states/"), "{url}");
    deliver_http_json_proto(host, state, request_id, 403, &json!({ "error": "refused" }))
}

/// Saves an active enrollment for `u-1` with real device keys, returning the
/// signing key's fingerprint.
pub(crate) fn enroll_signing_device(host: &NativeCallbackHost, device_id: &str) -> String {
    let (dev_pub, dev_priv) = ml_dsa87_keygen(&[0x41_u8; 32]).unwrap();
    let (dev_kem_pub, dev_kem_priv) = ml_kem1024_keygen(&[0x42_u8; 64]).unwrap();
    let dev_fp = hex_lower(&sha256_bytes(&dev_pub));
    let row = UserDeviceEnrollment {
        identity_trust_domain: "https://api.example".to_owned(),
        user_id: "u-1".to_owned(),
        status: DeviceEnrollmentStatus::Enrolled,
        device_id: device_id.to_owned(),
        signing_public_key: encode_canonical_base64(&dev_pub),
        signing_private_key: encode_canonical_base64(&dev_priv),
        encapsulation_public_key: encode_canonical_base64(&dev_kem_pub),
        encapsulation_secret_key: encode_canonical_base64(&dev_kem_priv),
        key_epoch_secrets: json!([encode_canonical_base64(&[0x77_u8; 32])]).to_string(),
        chain_version: 1,
        chain_state_hash: "c".repeat(64),
        updated_at: "2026-04-01T00:00:00.000Z".to_owned(),
    };
    let mut storage = HostStoragePort::new(host);
    save_user_device_enrollment(&mut storage, &row, true).unwrap();
    dev_fp
}

#[test]
fn remote_auth_login_with_enrolled_device_key() {
    let (host, mut state) = setup_sync(false);
    let (root_pub, _) = ml_dsa87_keygen(&[0x31_u8; 32]).unwrap();
    let (root_kem_pub, _) = ml_kem1024_keygen(&[0x32_u8; 64]).unwrap();
    let root_fp = hex_lower(&sha256_bytes(&root_pub));

    // Enrolled-device login resolves bound userId by rootSigningKeyFingerprint and signs with device key.
    crate::test_host::set_identity_account_binding_proto(
        &host,
        &mut state,
        "https://api.example",
        "u-1",
        (&root_pub, &root_kem_pub),
        pb::IdentityPinProvenance::Self_,
    );
    let dev_fp = enroll_signing_device(&host, "dev-enrolled-9");

    let mut req = auth_op_req(pb::RemoteAuthWorkflowOperation::Login);
    req.claim_token = Some(CLAIM_TOKEN.to_owned());
    req.root_signing_key_fingerprint = Some(root_fp);
    let dstep1 = remote_auth_proto(&host, &mut state, &req);
    let signed_in = json!({ "authenticated": true, "userId": "u-1", "token": "tok-dev-9" });
    let (device_done, asked) = answer_sign_in(&host, &mut state, &dstep1, &signed_in);
    for body in asked {
        assert_eq!(body["fingerprint"], dev_fp);
    }
    assert!(last_remote_workflow_result(&device_done).ok);
}

#[test]
fn remote_auth_seed_phrase_invalid_refuses_locally_and_pairing_start_cancel() {
    let (host, mut state) = setup_sync(false);

    // Invalid seed phrase must fail locally with zero HTTP requests (and requires claimToken).
    let mut bad_req = auth_op_req(pb::RemoteAuthWorkflowOperation::RecoverWithSeedPhrase);
    bad_req.claim_token = Some(CLAIM_TOKEN.to_owned());
    bad_req.seed_phrase = Some("not a valid bip39 phrase".to_owned());
    let bad = remote_auth_proto(&host, &mut state, &bad_req);
    assert_eq!(bad.effects, [] as [pb::HostEffect; 0]);
    let bad_wf = last_remote_workflow_result(&bad);
    assert!(bad_wf.ok);
    assert_eq!(
        parse_workflow_data_json(bad_wf)["status"],
        "invalid_seed_phrase"
    );

    // Start device pairing requires claimToken and redacts pairingToken from broadcast.
    let mut pair_req = auth_op_req(pb::RemoteAuthWorkflowOperation::StartDevicePairing);
    let no_tok = remote_auth_res_proto(&host, &mut state, &pair_req).unwrap_err();
    assert_proto_err_tag(&no_tok, ErrorCode::InvalidArgument, "invalid_params");

    pair_req.claim_token = Some(CLAIM_TOKEN.to_owned());
    pair_req.descriptor = Some(pb::RemoteDeviceDescriptor {
        platform: pb::RemoteDevicePlatform::Web as i32,
        os: Some("macOS".to_owned()),
    });
    let start = remote_auth_proto(&host, &mut state, &pair_req);
    let pairing_id = "a".repeat(32);
    let status_token = "b".repeat(64);
    let (sreq, sm, su, _) = find_proto_http(&start).unwrap();
    assert_eq!(sm, "POST");
    assert!(su.ends_with("/auth/device-pairing"));
    let started = deliver_http_json_proto(
        &host,
        &mut state,
        sreq,
        200,
        &json!({
            "pairingId": pairing_id,
            "statusToken": status_token,
            "expiresAt": "2026-04-01T01:00:00.000Z"
        }),
    );
    let swf = last_remote_workflow_result(&started);
    assert!(swf.ok);
    assert_eq!(swf.sensitive_result_available, Some(true));
    assert!(parse_workflow_data_json(swf).get("pairingToken").is_none());
    let claimed_data =
        take_remote_data_proto(&host, &mut state, swf.request_id.unwrap(), CLAIM_TOKEN);
    assert!(
        claimed_data["pairingToken"]
            .as_str()
            .unwrap()
            .starts_with("tearleads-pair:v1:")
    );

    // Poll pending then cancel cleanly.
    let poll = remote_auth_proto(
        &host,
        &mut state,
        &auth_pairing_req(
            pb::RemoteAuthWorkflowOperation::PollDevicePairingStatus,
            &pairing_id,
            None,
        ),
    );
    let (preq, pm, _, _) = find_proto_http(&poll).unwrap();
    assert_eq!(pm, "GET");
    let polled = deliver_http_json_proto(
        &host,
        &mut state,
        preq,
        200,
        &json!({ "pairingId": pairing_id, "status": "pending", "expiresAt": "2026-04-01T01:00:00.000Z" }),
    );
    assert_eq!(
        parse_workflow_data_json(last_remote_workflow_result(&polled))["status"],
        "pending"
    );

    let cancel = remote_auth_proto(
        &host,
        &mut state,
        &auth_pairing_req(
            pb::RemoteAuthWorkflowOperation::CancelDevicePairing,
            &pairing_id,
            None,
        ),
    );
    let (creq, cm, _, _) = find_proto_http(&cancel).unwrap();
    assert_eq!(cm, "DELETE");
    let cancelled =
        deliver_http_json_proto(&host, &mut state, creq, 200, &json!({ "cancelled": true }));
    assert_eq!(
        parse_workflow_data_json(last_remote_workflow_result(&cancelled))["cancelled"],
        true
    );
}
