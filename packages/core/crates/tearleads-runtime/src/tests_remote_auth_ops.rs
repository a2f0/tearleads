#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, UserDeviceEnrollment, save_user_device_enrollment,
};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_core::pqc::{ml_dsa87_keygen, ml_kem1024_keygen};
use tearleads_engine::sync::hex_lower;

use crate::commands::dispatch_engine_command_with_state;
use crate::host_bridge::HostStoragePort;
use crate::session_state::WasmEngineState;
use crate::test_host::NativeCallbackHost;

const CLAIM_TOKEN: &str = "claim-nonce-auth-ops-0123456789abcdef";

pub(super) fn call_raw(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    method: &str,
    params: &Value,
) -> Value {
    let req = serde_json::to_vec(&json!({ "method": method, "params": params })).unwrap();
    let resp = dispatch_engine_command_with_state(host, state, &req);
    serde_json::from_slice(&resp).unwrap()
}

pub(super) fn call_ok(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    method: &str,
    params: &Value,
) -> Value {
    let val = call_raw(host, state, method, params);
    assert_eq!(val["ok"], true, "expected {method} ok, got {val}");
    val["result"].clone()
}

pub(super) fn setup_sync(authenticated: bool) -> (NativeCallbackHost, WasmEngineState) {
    let host = NativeCallbackHost::open_memory().unwrap();
    let state = start_app(&host, "u-1", authenticated);
    (host, state)
}

/// Starts the app of `user_id` on what `host` has stored.
pub(super) fn start_app(
    host: &NativeCallbackHost,
    user_id: &str,
    authenticated: bool,
) -> WasmEngineState {
    let mut state = WasmEngineState::new();
    let _ = call_ok(host, &mut state, "migrateSchema", &json!({}));
    let _ = call_ok(
        host,
        &mut state,
        "syncInit",
        &json!({ "apiOrigin": "https://api.example", "userId": user_id, "deviceId": "dev-1" }),
    );
    if authenticated {
        let _ = call_ok(
            host,
            &mut state,
            "syncSetSession",
            &json!({
                "userId": user_id,
                "token": "tok-initial",
                "issuedAtMs": 1_775_044_800_000_u64,
                "loginWsTicket": { "ticket": "ws-1", "issuedAtMs": 1_775_044_800_000_u64 },
            }),
        );
    }
    state
}

pub(super) fn first_http(result: &Value) -> (u64, String, String, Value) {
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

pub(super) fn deliver_json(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    request_id: u64,
    status: u16,
    body: &Value,
) -> Value {
    let bytes = serde_json::to_vec(body).unwrap();
    call_ok(
        host,
        state,
        "syncDeliverHttpResponse",
        &json!({
            "requestId": request_id,
            "status": status,
            "headers": [{ "name": "content-type", "value": "application/json" }],
            "bodyBase64": encode_canonical_base64(&bytes),
        }),
    )
}

#[test]
fn remote_auth_login_enforces_claim_token_redacts_secrets_and_supports_enrolled_device() {
    let (host, mut state) = setup_sync(false);
    let (root_pub, root_priv) = ml_dsa87_keygen(&[0x31_u8; 32]).unwrap();
    let (recovery_pub, recovery_priv) = ml_kem1024_keygen(&[0x32_u8; 64]).unwrap();
    let root_fp = hex_lower(&sha256_bytes(&root_pub));

    // Security check: login MUST reject missing claimToken before emitting HTTP.
    let no_token = call_raw(
        &host,
        &mut state,
        "remoteAuthWorkflow",
        &json!({
            "operation": "login",
            "signingPublicKeyBase64": encode_canonical_base64(&root_pub),
            "signingSecretKeyBase64": encode_canonical_base64(&root_priv),
            "recoveryPublicKeyBase64": encode_canonical_base64(&recovery_pub),
            "recoverySecretKeyBase64": encode_canonical_base64(&recovery_priv),
        }),
    );
    assert_eq!(no_token["ok"], false);
    assert_eq!(no_token["code"], "invalid_params");

    // 1) Root key login with claimToken redacts token/wsTicket/twoFactorDeviceToken in broadcast.
    let step1 = call_ok(
        &host,
        &mut state,
        "remoteAuthWorkflow",
        &json!({
            "operation": "login",
            "addDevice": true,
            "claimToken": CLAIM_TOKEN,
            "signingPublicKeyBase64": encode_canonical_base64(&root_pub),
            "signingSecretKeyBase64": encode_canonical_base64(&root_priv),
            "recoveryPublicKeyBase64": encode_canonical_base64(&recovery_pub),
            "recoverySecretKeyBase64": encode_canonical_base64(&recovery_priv),
        }),
    );
    let (req1, m1, u1, _) = first_http(&step1);
    assert_eq!(m1, "POST");
    assert!(u1.ends_with("/auth/challenge"));
    let step2 = deliver_json(
        &host,
        &mut state,
        req1,
        200,
        &json!({ "challenge": "a".repeat(64) }),
    );
    let (req2, m2, u2, verify_body) = first_http(&step2);
    assert_eq!(m2, "POST");
    assert!(u2.ends_with("/auth/verify"));
    assert_eq!(verify_body["fingerprint"], root_fp);

    let done = deliver_json(
        &host,
        &mut state,
        req2,
        200,
        &json!({
            "authenticated": true,
            "userId": "u-1",
            "token": "secret-session-tok-1",
            "wsTicket": "secret-ws-ticket-1",
            "twoFactorDeviceToken": "secret-tf-dev-1",
            "organizationId": "org-1",
            "rootContainerId": "ctr-1",
            "isRoot": false
        }),
    );
    let done = refuse_enrollment(&host, &mut state, &done);
    assert_eq!(done["authenticated"], true);
    let wf = &done["lastWorkflowResult"];
    assert_eq!(wf["ok"], true);
    assert_eq!(wf["sensitiveResultAvailable"], true);
    assert!(wf["data"].get("token").is_none());
    assert!(wf["data"].get("wsTicket").is_none());
    assert!(wf["data"].get("twoFactorDeviceToken").is_none());

    let wf_id = wf["requestId"].as_u64().unwrap();
    let claimed = call_ok(
        &host,
        &mut state,
        "takeRemoteWorkflowResult",
        &json!({ "workflowId": wf_id, "claimToken": CLAIM_TOKEN }),
    );
    assert_eq!(claimed["data"]["token"], "secret-session-tok-1");
    assert_eq!(claimed["data"]["wsTicket"], "secret-ws-ticket-1");
    assert_eq!(claimed["data"]["twoFactorDeviceToken"], "secret-tf-dev-1");

    // 2) Logout clears session on runtime.
    let logout_step = call_ok(
        &host,
        &mut state,
        "remoteAuthWorkflow",
        &json!({ "operation": "logout" }),
    );
    let (lreq, lm, lu, _) = first_http(&logout_step);
    assert_eq!(lm, "POST");
    assert!(lu.ends_with("/auth/logout"));
    let logout_done = deliver_json(&host, &mut state, lreq, 200, &json!({ "loggedOut": true }));
    assert_eq!(logout_done["authenticated"], false);
    assert_eq!(logout_done["lastWorkflowResult"]["data"]["loggedOut"], true);
}

/// Refuses to add the install to the account that the root key has just opened. The sign-in
/// stands without that.
pub(super) fn refuse_enrollment(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    signed_in: &Value,
) -> Value {
    let (request_id, _, url, _) = first_http(signed_in);
    assert!(url.contains("/auth/device-states/"), "{url}");
    let refusal = json!({ "error": "refused" });
    deliver_json(host, state, request_id, 403, &refusal)
}

/// Saves an active enrollment for `u-1` with real device keys, returning the
/// signing key's fingerprint.
pub(super) fn enroll_signing_device(host: &NativeCallbackHost, device_id: &str) -> String {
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
    let _ = call_ok(
        &host,
        &mut state,
        "setIdentityAccountBinding",
        &json!({
            "identityTrustDomain": "https://api.example",
            "userId": "u-1",
            "signingPublicKeyBase64": encode_canonical_base64(&root_pub),
            "encapsulationPublicKeyBase64": encode_canonical_base64(&root_kem_pub),
        }),
    );
    let dev_fp = enroll_signing_device(&host, "dev-enrolled-9");

    let dstep1 = call_ok(
        &host,
        &mut state,
        "remoteAuthWorkflow",
        &json!({
            "operation": "login",
            "claimToken": CLAIM_TOKEN,
            "rootSigningKeyFingerprint": root_fp,
        }),
    );
    let (dreq1, _, _, dbody1) = first_http(&dstep1);
    assert_eq!(dbody1["fingerprint"], dev_fp);
    let dstep2 = deliver_json(
        &host,
        &mut state,
        dreq1,
        200,
        &json!({ "challenge": "b".repeat(64) }),
    );
    let (dreq2, _, _, dbody2) = first_http(&dstep2);
    assert_eq!(dbody2["fingerprint"], dev_fp);
    let device_done = deliver_json(
        &host,
        &mut state,
        dreq2,
        200,
        &json!({ "authenticated": true, "userId": "u-1", "token": "tok-dev-9" }),
    );
    assert_eq!(device_done["lastWorkflowResult"]["ok"], true);
}

#[test]
fn remote_auth_seed_phrase_invalid_refuses_locally_and_pairing_start_cancel() {
    let (host, mut state) = setup_sync(false);

    // Invalid seed phrase must fail locally with zero HTTP requests (and requires claimToken).
    let bad = call_ok(
        &host,
        &mut state,
        "remoteAuthWorkflow",
        &json!({
            "operation": "recoverWithSeedPhrase",
            "claimToken": CLAIM_TOKEN,
            "seedPhrase": "not a valid bip39 phrase"
        }),
    );
    assert_eq!(
        bad["effects"].as_array().unwrap().as_slice(),
        &[] as &[Value]
    );
    assert_eq!(bad["lastWorkflowResult"]["ok"], true);
    assert_eq!(
        bad["lastWorkflowResult"]["data"]["status"],
        "invalid_seed_phrase"
    );

    // Start device pairing requires claimToken and redacts pairingToken from broadcast.
    let no_tok = call_raw(
        &host,
        &mut state,
        "remoteAuthWorkflow",
        &json!({ "operation": "startDevicePairing" }),
    );
    assert_eq!(no_tok["ok"], false);
    assert_eq!(no_tok["code"], "invalid_params");

    let start = call_ok(
        &host,
        &mut state,
        "remoteAuthWorkflow",
        &json!({
            "operation": "startDevicePairing",
            "claimToken": CLAIM_TOKEN,
            "descriptor": { "platform": "web", "os": "macOS" }
        }),
    );
    let pairing_id = "a".repeat(32);
    let status_token = "b".repeat(64);
    let (sreq, sm, su, _) = first_http(&start);
    assert_eq!(sm, "POST");
    assert!(su.ends_with("/auth/device-pairing"));
    let started = deliver_json(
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
    let swf = &started["lastWorkflowResult"];
    assert_eq!(swf["ok"], true);
    assert_eq!(swf["sensitiveResultAvailable"], true);
    assert!(swf["data"].get("pairingToken").is_none());
    let claimed = call_ok(
        &host,
        &mut state,
        "takeRemoteWorkflowResult",
        &json!({ "workflowId": swf["requestId"].as_u64().unwrap(), "claimToken": CLAIM_TOKEN }),
    );
    assert!(
        claimed["data"]["pairingToken"]
            .as_str()
            .unwrap()
            .starts_with("tearleads-pair:v1:")
    );

    // Poll pending then cancel cleanly.
    let poll = call_ok(
        &host,
        &mut state,
        "remoteAuthWorkflow",
        &json!({ "operation": "pollDevicePairingStatus", "pairingId": pairing_id }),
    );
    let (preq, pm, _, _) = first_http(&poll);
    assert_eq!(pm, "GET");
    let polled = deliver_json(
        &host,
        &mut state,
        preq,
        200,
        &json!({ "pairingId": pairing_id, "status": "pending", "expiresAt": "2026-04-01T01:00:00.000Z" }),
    );
    assert_eq!(polled["lastWorkflowResult"]["data"]["status"], "pending");

    let cancel = call_ok(
        &host,
        &mut state,
        "remoteAuthWorkflow",
        &json!({ "operation": "cancelDevicePairing", "pairingId": pairing_id }),
    );
    let (creq, cm, _, _) = first_http(&cancel);
    assert_eq!(cm, "DELETE");
    let cancelled = deliver_json(&host, &mut state, creq, 200, &json!({ "cancelled": true }));
    assert_eq!(cancelled["lastWorkflowResult"]["data"]["cancelled"], true);
}
