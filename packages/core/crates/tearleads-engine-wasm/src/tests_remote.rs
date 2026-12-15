#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::pqc::{ml_dsa87_keygen, ml_kem1024_keygen};
use tearleads_engine::sync::hex_lower;

use crate::commands::dispatch_engine_command_with_state;
use crate::session_state::WasmEngineState;
use crate::test_host::NativeCallbackHost;

fn call_state(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    method: &str,
    params: &Value,
) -> Value {
    let req = serde_json::to_vec(&json!({ "method": method, "params": params })).unwrap();
    let resp = dispatch_engine_command_with_state(host, state, &req);
    serde_json::from_slice(&resp).unwrap()
}

fn call_ok(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    method: &str,
    params: &Value,
) -> Value {
    let val = call_state(host, state, method, params);
    assert_eq!(val["ok"], true, "expected {method} ok, got {val}");
    val
}

fn setup_sync(authenticated: bool) -> (NativeCallbackHost, WasmEngineState) {
    let host = NativeCallbackHost::open_memory().unwrap();
    let mut state = WasmEngineState::new();
    let _ = call_ok(&host, &mut state, "migrateSchema", &json!({}));
    let _ = call_ok(
        &host,
        &mut state,
        "syncInit",
        &json!({ "apiOrigin": "https://api.example", "userId": "u-1", "deviceId": "d-1" }),
    );
    if authenticated {
        let _ = call_ok(
            &host,
            &mut state,
            "syncSetSession",
            &json!({
                "userId": "u-1",
                "token": "tok-1",
                "issuedAtMs": 1_775_044_800_000_u64,
                "loginWsTicket": { "ticket": "ws-1", "issuedAtMs": 1_775_044_800_000_u64 }
            }),
        );
    }
    (host, state)
}

fn deliver_json(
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

fn first_send_http(val: &Value) -> (u64, String, String) {
    let eff = val["result"]["effects"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["type"] == "sendHttp")
        .expect("expected sendHttp effect");
    (
        eff["requestId"].as_u64().unwrap(),
        eff["method"].as_str().unwrap().to_owned(),
        eff["url"].as_str().unwrap().to_owned(),
    )
}

#[test]
fn local_org_usage_and_policy_journal_commands_work_and_fail_closed() {
    let host = NativeCallbackHost::open_memory().unwrap();
    let mut state = WasmEngineState::new();
    let _ = call_ok(&host, &mut state, "migrateSchema", &json!({}));
    let _ = call_ok(
        &host,
        &mut state,
        "upsertContainer",
        &json!({ "id": "ctr-u1", "organizationId": "org-u1", "displayName": "Work" }),
    );
    let _ = call_ok(
        &host,
        &mut state,
        "saveDocument",
        &json!({
            "localId": "doc-u1",
            "containerId": "ctr-u1",
            "runtimePeerSeed": "seed-u1",
            "text": "hello usage"
        }),
    );

    let usage = call_ok(
        &host,
        &mut state,
        "measureOrgDeviceDataUsage",
        &json!({ "organizationId": "org-u1" }),
    );
    assert_eq!(usage["result"]["organizationId"], "org-u1");
    assert!(
        usage["result"]["documents"]["documentCount"]
            .as_u64()
            .unwrap()
            >= 1
    );
    assert!(usage["result"]["totalByteLength"].as_u64().unwrap() > 0);

    let (sign_pk, _) = ml_dsa87_keygen(&[0x11_u8; 32]).unwrap();
    let fp = hex_lower(&sha256_bytes(&sign_pk));
    let scope = json!({
        "identityTrustDomain": "api.example",
        "organizationId": "org-u1",
        "userId": "u-1",
        "signingFingerprint": fp,
    });
    let pub_b64 = encode_canonical_base64(&sign_pk);
    let status = call_ok(
        &host,
        &mut state,
        "getPolicyJournalStatus",
        &json!({ "scope": scope, "signingPublicKeyBase64": pub_b64 }),
    );
    assert_eq!(status["result"]["status"], "empty");

    // Abandon / discard must fail closed when acknowledgeUnknownOutcome is false.
    let rejected_abandon = call_state(
        &host,
        &mut state,
        "abandonPolicyJournal",
        &json!({
            "scope": scope,
            "signingPublicKeyBase64": pub_b64,
            "expectedMutation": { "kind": "group-create", "groupId": "g-1", "request": {} },
            "acknowledgeUnknownOutcome": false,
        }),
    );
    assert_eq!(rejected_abandon["ok"], false);

    let ok_abandon = call_ok(
        &host,
        &mut state,
        "abandonPolicyJournal",
        &json!({
            "scope": scope,
            "signingPublicKeyBase64": pub_b64,
            "expectedMutation": { "kind": "group-create", "groupId": "g-1", "request": {} },
            "acknowledgeUnknownOutcome": true,
        }),
    );
    assert_eq!(ok_abandon["result"]["abandoned"], false);

    let ok_discard = call_ok(
        &host,
        &mut state,
        "discardUnreadablePolicyJournal",
        &json!({
            "scope": scope,
            "signingPublicKeyBase64": pub_b64,
            "expectedRecordId": "rec-1",
            "acknowledgeUnknownOutcome": true,
        }),
    );
    assert_eq!(ok_discard["result"]["discarded"], false);
}

#[test]
fn remote_auth_register_works_unauthenticated_and_surfaces_legal_terms() {
    let (host_unauth, mut state_unauth) = setup_sync(false);
    let (signing_pub, signing_sec) = ml_dsa87_keygen(&[0x10_u8; 32]).unwrap();
    let (recovery_pub, recovery_sec) = ml_kem1024_keygen(&[0x20_u8; 64]).unwrap();
    let reg_started = call_ok(
        &host_unauth,
        &mut state_unauth,
        "remoteAuthWorkflow",
        &json!({
            "operation": "register",
            "acceptedLegalTermsVersion": "2026-01-01",
            "rootKeys": {
                "signingPublicKeyBase64": encode_canonical_base64(&signing_pub),
                "signingSecretKeyBase64": encode_canonical_base64(&signing_sec),
                "recoveryPublicKeyBase64": encode_canonical_base64(&recovery_pub),
                "recoverySecretKeyBase64": encode_canonical_base64(&recovery_sec),
            },
        }),
    );
    let (req_id, method, url) = first_send_http(&reg_started);
    assert_eq!(method, "POST");
    assert!(url.ends_with("/auth/register"), "unexpected url {url}");

    let reg_err = deliver_json(
        &host_unauth,
        &mut state_unauth,
        req_id,
        409,
        &json!({ "code": "legal_terms_outdated", "message": "Accept latest terms" }),
    );
    let wf = &reg_err["result"]["lastWorkflowResult"];
    assert_eq!(wf["kind"], "remoteAuthWorkflow");
    assert_eq!(wf["operation"], "register");
    assert_eq!(wf["ok"], true);
    assert_eq!(wf["data"]["outcome"], "legal_terms_outdated");
}

#[test]
fn remote_auth_sessions_work() {
    let (host, mut state) = setup_sync(true);
    let list_start = call_ok(
        &host,
        &mut state,
        "remoteAuthWorkflow",
        &json!({ "operation": "listSessions" }),
    );
    let (list_id, list_method, list_url) = first_send_http(&list_start);
    assert_eq!(list_method, "GET");
    assert!(list_url.ends_with("/auth/sessions"));

    let busy = call_state(
        &host,
        &mut state,
        "remoteAuthWorkflow",
        &json!({ "operation": "twoFactorStatus" }),
    );
    assert_eq!(busy["ok"], false);
    assert_eq!(busy["code"], "sync_http_busy");

    let session_hex = "a".repeat(64);
    let fp_hex = "b".repeat(64);
    let list_done = deliver_json(
        &host,
        &mut state,
        list_id,
        200,
        &json!({
            "sessions": [{
                "id": session_hex,
                "createdAt": "2026-04-01T00:00:00.000Z",
                "lastActiveAt": "2026-04-01T00:05:00.000Z",
                "ipAddresses": ["127.0.0.1"],
                "signingKeyFingerprint": fp_hex,
                "isCurrent": true
            }]
        }),
    );
    assert_eq!(list_done["result"]["lastWorkflowResult"]["ok"], true);
    assert_eq!(
        list_done["result"]["lastWorkflowResult"]["data"]["sessions"][0]["id"],
        session_hex
    );
}

#[test]
fn remote_auth_two_factor_redacts_secrets_and_claims_once() {
    let (signing_pub, signing_sec) = ml_dsa87_keygen(&[0x10_u8; 32]).unwrap();
    let (host, mut state) = setup_sync(true);
    let claim_token = "initiator-claim-nonce-0123456789abcdef";
    let setup_start = call_ok(
        &host,
        &mut state,
        "remoteAuthWorkflow",
        &json!({
            "operation": "twoFactorSetup",
            "claimToken": claim_token,
            "rootSigningPublicKeyBase64": encode_canonical_base64(&signing_pub),
            "rootSigningSecretKeyBase64": encode_canonical_base64(&signing_sec),
        }),
    );
    let (ch_id, _, ch_url) = first_send_http(&setup_start);
    assert!(ch_url.ends_with("/auth/challenge"));
    let challenge_hex = "c".repeat(64);
    let step2 = deliver_json(
        &host,
        &mut state,
        ch_id,
        200,
        &json!({ "challenge": challenge_hex }),
    );
    let (setup_id, setup_method, setup_url) = first_send_http(&step2);
    assert_eq!(setup_method, "POST");
    assert!(setup_url.ends_with("/auth/two-factor/setup"));
    let setup_challenge_hex = "d".repeat(64);
    let setup_done = deliver_json(
        &host,
        &mut state,
        setup_id,
        200,
        &json!({
            "secret": "JBSWY3DPEHPK3PXP",
            "otpauthUri": "otpauth://totp/Tearleads?secret=JBSWY3DPEHPK3PXP",
            "setupChallenge": setup_challenge_hex
        }),
    );
    let wf = &setup_done["result"]["lastWorkflowResult"];
    assert_eq!(wf["ok"], true);
    assert_eq!(wf["requestId"], ch_id);
    assert_eq!(wf["sensitiveResultAvailable"], true);
    assert_eq!(wf["data"]["setupChallenge"], setup_challenge_hex);
    assert!(wf["data"].get("secret").is_none() && wf["data"].get("otpauthUri").is_none());

    // Wrong claimToken cannot steal OR evict the secret.
    let wrong = call_ok(
        &host,
        &mut state,
        "takeRemoteWorkflowResult",
        &json!({ "workflowId": ch_id, "claimToken": "wrong-claim-nonce-0000000000000000" }),
    );
    assert_eq!(wrong["result"]["found"], false);

    // Legitimate initiator claims the unredacted TOTP secret once.
    let claimed = call_ok(
        &host,
        &mut state,
        "takeRemoteWorkflowResult",
        &json!({ "workflowId": ch_id, "claimToken": claim_token }),
    );
    assert_eq!(claimed["result"]["found"], true);
    assert_eq!(claimed["result"]["workflowId"], ch_id);
    assert_eq!(claimed["result"]["data"]["secret"], "JBSWY3DPEHPK3PXP");
    assert_eq!(
        claimed["result"]["data"]["otpauthUri"],
        "otpauth://totp/Tearleads?secret=JBSWY3DPEHPK3PXP"
    );
    // Second claim returns found: false (one-shot zeroized).
    let second = call_ok(
        &host,
        &mut state,
        "takeRemoteWorkflowResult",
        &json!({ "workflowId": ch_id, "claimToken": claim_token }),
    );
    assert_eq!(second["result"]["found"], false);
}

#[test]
fn remote_root_admin_fails_closed_for_non_root_and_dispatches_for_root() {
    let (host, mut state) = setup_sync(true);

    let denied_root = call_ok(
        &host,
        &mut state,
        "remoteRootAdmin",
        &json!({ "isRoot": false, "operation": "listJobs" }),
    );
    assert!(
        denied_root["result"]["effects"]
            .as_array()
            .unwrap()
            .is_empty(),
        "non-root call must emit zero HTTP effects"
    );
    let root_wf = &denied_root["result"]["lastWorkflowResult"];
    assert_eq!(root_wf["kind"], "remoteRootAdmin");
    assert_eq!(root_wf["ok"], false);
    assert_eq!(root_wf["status"], 403);
    assert_eq!(root_wf["errorCode"], "root_access_required");

    let root_start = call_ok(
        &host,
        &mut state,
        "remoteRootAdmin",
        &json!({ "isRoot": true, "operation": "listJobs" }),
    );
    let (jobs_id, jobs_method, jobs_url) = first_send_http(&root_start);
    assert_eq!(jobs_method, "GET");
    assert!(jobs_url.ends_with("/root/jobs"));
    let jobs_done = deliver_json(
        &host,
        &mut state,
        jobs_id,
        200,
        &json!({ "generatedAt": "2026-04-01T00:00:00.000Z", "jobs": [] }),
    );
    assert_eq!(jobs_done["result"]["lastWorkflowResult"]["ok"], true);
    assert_eq!(
        jobs_done["result"]["lastWorkflowResult"]["data"]["jobs"],
        json!([])
    );
}

#[test]
fn remote_org_read_model_denial_billing_and_logout_cancel() {
    let (host, mut state) = setup_sync(true);

    // Org read-model sync handles 403 organization_presentation_access_denied durably.
    let rm_start = call_ok(
        &host,
        &mut state,
        "remoteOrgWorkflow",
        &json!({
            "operation": "syncReadModel",
            "organizationId": "org-denied",
            "requesterUserId": "u-1",
        }),
    );
    let (rm_id, _, rm_url) = first_send_http(&rm_start);
    assert!(rm_url.contains("/organizations/org-denied/read-model"));
    let rm_done = deliver_json(
        &host,
        &mut state,
        rm_id,
        403,
        &json!({ "code": "organization_presentation_access_denied", "message": "Forbidden" }),
    );
    assert_eq!(rm_done["result"]["lastWorkflowResult"]["ok"], true);
    assert_eq!(
        rm_done["result"]["lastWorkflowResult"]["data"]["outcome"],
        "access_denied"
    );
    assert!(
        rm_done["result"]["effects"]
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["type"] == "invalidateSlices"),
        "access denial must invalidate org slices"
    );

    #[cfg(feature = "billing")]
    {
        // Org billing changeStripePlan maps 503 to null cleanly.
        let bill_start = call_ok(
            &host,
            &mut state,
            "remoteOrgWorkflow",
            &json!({
                "operation": "billing",
                "organizationId": "org-b1",
                "action": "changeStripePlan",
                "priceId": "price_pro",
                "currentSeatCount": 2,
            }),
        );
        let (bill_id, _, _) = first_send_http(&bill_start);
        let bill_done = deliver_json(
            &host,
            &mut state,
            bill_id,
            503,
            &json!({ "error": "stripe_unavailable" }),
        );
        assert_eq!(bill_done["result"]["lastWorkflowResult"]["ok"], true);
        assert!(bill_done["result"]["lastWorkflowResult"]["data"]["change"].is_null());
    }

    // syncLogout cancels an in-flight remote workflow with a terminal error result.
    let cancel_start = call_ok(
        &host,
        &mut state,
        "remoteAuthWorkflow",
        &json!({ "operation": "twoFactorStatus" }),
    );
    let (cancel_id, _, _) = first_send_http(&cancel_start);
    let logged_out = call_ok(&host, &mut state, "syncLogout", &json!({}));
    let cancelled_wf = &logged_out["result"]["lastWorkflowResult"];
    assert_eq!(cancelled_wf["kind"], "remoteAuthWorkflow");
    assert_eq!(cancelled_wf["operation"], "twoFactorStatus");
    assert_eq!(cancelled_wf["requestId"], cancel_id);
    assert_eq!(cancelled_wf["ok"], false);

    // Container mutation parameter validation rejects unknown operations.
    let bad_mut = call_state(
        &host,
        &mut state,
        "remoteContainerMutation",
        &json!({ "operation": "bogus" }),
    );
    assert_eq!(bad_mut["ok"], false);
    assert_eq!(bad_mut["code"], "invalid_params");
}
