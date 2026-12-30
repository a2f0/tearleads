#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::pqc::{ml_dsa87_keygen, ml_kem1024_keygen};

use crate::remote::remote_secrets::{RemoteResultMeta, SensitiveWorkflowStash};
use crate::session_state::WasmEngineState;
use crate::test_host::{
    NativeCallbackHost, call_state_ok as call_ok, call_state_raw,
    deliver_json_envelope as deliver_json, first_send_http_id, setup_sync_host,
};

fn setup_authed_sync() -> (NativeCallbackHost, WasmEngineState) {
    setup_sync_host("alice", "dev-a", Some("tok-1"))
}

#[cfg(feature = "billing")]
fn start_stripe_checkout_proto(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    claim_token: &str,
) -> u64 {
    use tearleads_proto::Message as _;
    use tearleads_proto::engine::billing::v1::{
        BillingWorkflowAction, RemoteBillingWorkflowRequest, RemoteBillingWorkflowResponse,
    };
    use tearleads_proto::engine::v1::host_effect;
    use tearleads_proto::v1::{RpcRequest, RpcResponse, rpc_response};

    let mut req = RemoteBillingWorkflowRequest::default();
    req.organization_id = "org-b1".to_owned();
    req.action = BillingWorkflowAction::CreateStripeCheckout.into();
    req.price_id = Some("price_pro".to_owned());
    req.claim_token = Some(claim_token.to_owned());
    let envelope = RpcRequest {
        method: "tearleads.engine.billing.v1.EngineBillingService/RemoteBillingWorkflow".to_owned(),
        payload: req.encode_to_vec(),
    };
    let resp_bytes = crate::proto_dispatch::dispatch_engine_proto_with_state(
        host,
        state,
        &envelope.encode_to_vec(),
    );
    let rpc_resp = RpcResponse::decode(resp_bytes.as_slice()).unwrap();
    let Some(rpc_response::Result::Payload(ref payload)) = rpc_resp.result else {
        panic!("expected RemoteBillingWorkflow payload, got {rpc_resp:?}");
    };
    let billing_resp = RemoteBillingWorkflowResponse::decode(payload.as_slice()).unwrap();
    billing_resp
        .status
        .unwrap()
        .effects
        .iter()
        .find_map(|e| match &e.effect {
            Some(host_effect::Effect::SendHttp(h_eff)) => Some(h_eff.request_id),
            _ => None,
        })
        .expect("expected SendHttp effect")
}

#[test]
fn stripe_checkout_and_container_kek_redact_secrets_and_flag_logout() {
    let (host, mut state) = setup_authed_sync();

    #[cfg(feature = "billing")]
    {
        let checkout_claim = "stripe-claim-token-0123456789abcdef";
        let co_id = start_stripe_checkout_proto(&host, &mut state, checkout_claim);
        let co_done = deliver_json(
            &host,
            &mut state,
            co_id,
            200,
            &json!({ "subscriptionId": "sub_123", "clientSecret": "pi_secret_xyz" }),
        );
        let co_wf = &co_done["result"]["lastWorkflowResult"];
        assert_eq!(co_wf["ok"], true);
        assert_eq!(co_wf["sensitiveResultAvailable"], true);
        assert_eq!(co_wf["data"]["subscriptionId"], "sub_123");
        assert!(co_wf["data"].get("clientSecret").is_none());
        let co_claimed = call_ok(
            &host,
            &mut state,
            "takeRemoteWorkflowResult",
            &json!({ "workflowId": co_id, "claimToken": checkout_claim }),
        );
        assert_eq!(co_claimed["result"]["found"], true);
        assert_eq!(
            co_claimed["result"]["data"]["clientSecret"],
            "pi_secret_xyz"
        );
    }

    let mut stash = SensitiveWorkflowStash::default();
    let kek_digest = sha256_bytes(b"kek-claim-token-0123456789abcdef");
    let broadcast = stash.finalize_result(
        || 99,
        RemoteResultMeta {
            kind: "remoteContainerMutation",
            operation: "revoke",
            workflow_id: Some(42),
            claim_token_digest: Some(kek_digest),
        },
        true,
        json!({
            "containerKeyEpochId": "ep-1",
            "containerKekBase64": "SECRET_KEK",
            "metadataDocumentDekBase64": "SECRET_DEK",
        }),
    );
    assert_eq!(broadcast["sensitiveResultAvailable"], true);
    assert!(broadcast["data"].get("containerKekBase64").is_none());
    assert!(broadcast["data"].get("metadataDocumentDekBase64").is_none());
    let claimed_kek = stash.take(42, &kek_digest).unwrap();
    let parsed_kek: Value = serde_json::from_slice(&claimed_kek.payload_json).unwrap();
    assert_eq!(parsed_kek["containerKekBase64"], "SECRET_KEK");
    assert_eq!(parsed_kek["metadataDocumentDekBase64"], "SECRET_DEK");

    let claim = "logout-claim-token-0123456789abcdef";
    let start = call_ok(
        &host,
        &mut state,
        "remoteAuthWorkflow",
        &json!({
            "operation": "twoFactorRegenerateRecoveryCodes",
            "claimToken": claim,
            "code": "123456",
            "method": "totp",
        }),
    );
    let wf_id = first_send_http_id(&start);
    let logged_out = call_ok(&host, &mut state, "syncLogout", &json!({}));
    let wf = &logged_out["result"]["lastWorkflowResult"];
    assert_eq!(wf["ok"], false);
    assert_eq!(wf["requestId"], wf_id);
    assert_eq!(wf["errorCode"], "logout_cancelled_outcome_unknown");
    assert_eq!(wf["serverMayHaveCommitted"], true);
}

fn stash_sensitive_result_for_alice(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    claim_token: &str,
) -> u64 {
    #[cfg(feature = "billing")]
    {
        let id = start_stripe_checkout_proto(host, state, claim_token);
        let _ = deliver_json(
            host,
            state,
            id,
            200,
            &json!({ "subscriptionId": "sub_a", "clientSecret": "pi_alice_secret" }),
        );
        id
    }
    #[cfg(not(feature = "billing"))]
    {
        let start = call_ok(
            host,
            state,
            "remoteAuthWorkflow",
            &json!({
                "operation": "twoFactorRegenerateRecoveryCodes",
                "code": "123456",
                "method": "totp",
                "claimToken": claim_token,
            }),
        );
        let id = first_send_http_id(&start);
        let _ = deliver_json(
            host,
            state,
            id,
            200,
            &json!({ "recoveryCodes": ["ALICE-SECRET-CODE-1"] }),
        );
        id
    }
}

#[test]
fn session_actor_transition_aborts_inflight_workflow_and_reinit_wipes_stashed_secrets() {
    let host = NativeCallbackHost::open_memory().unwrap();
    let mut state = WasmEngineState::new();
    let _ = call_ok(&host, &mut state, "migrateSchema", &json!({}));
    let _ = call_ok(
        &host,
        &mut state,
        "syncInit",
        &json!({ "apiOrigin": "https://api.example", "userId": "alice", "deviceId": "dev-a" }),
    );
    // 1. Pre-login unauthenticated workflow starts with session_user_id == None.
    let (signing_pub, signing_sec) = ml_dsa87_keygen(&[0x10_u8; 32]).unwrap();
    let (recovery_pub, recovery_sec) = ml_kem1024_keygen(&[0x20_u8; 64]).unwrap();
    let reg_start = call_ok(
        &host,
        &mut state,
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
    let reg_id = first_send_http_id(&reg_start);
    // Installing Alice's session mid-flight changes actor None -> Some("alice").
    let _ = call_ok(
        &host,
        &mut state,
        "syncSetSession",
        &json!({
            "userId": "alice",
            "token": "tok-alice",
            "issuedAtMs": 1_775_044_800_000_u64,
            "loginWsTicket": { "ticket": "ws-alice", "issuedAtMs": 1_775_044_800_000_u64 }
        }),
    );
    let aborted = deliver_json(&host, &mut state, reg_id, 200, &json!({}));
    assert_eq!(aborted["result"]["lastWorkflowResult"]["ok"], false);
    assert_eq!(
        aborted["result"]["lastWorkflowResult"]["errorCode"],
        "replay_diverged_outcome_unknown"
    );
    assert_eq!(
        aborted["result"]["lastWorkflowResult"]["serverMayHaveCommitted"],
        true
    );

    // 2. Alice stashes a sensitive workflow result; cross-actor syncSetSession(bob) is rejected.
    let claim_a = "alice-claim-token-0123456789abcdef";
    let wf_a = stash_sensitive_result_for_alice(&host, &mut state, claim_a);
    let cross_actor = call_state_raw(
        &host,
        &mut state,
        "syncSetSession",
        &json!({
            "userId": "bob",
            "token": "tok-bob",
            "issuedAtMs": 1_775_044_801_000_u64,
            "loginWsTicket": { "ticket": "ws-bob", "issuedAtMs": 1_775_044_801_000_u64 }
        }),
    );
    assert_eq!(cross_actor["ok"], false);
    assert_eq!(cross_actor["code"], "sync_error");

    // 3. Switching user via syncInit(bob) drops Alice's runtime and wipes stashed secrets.
    let _ = call_ok(
        &host,
        &mut state,
        "syncInit",
        &json!({ "apiOrigin": "https://api.example", "userId": "bob", "deviceId": "dev-b" }),
    );
    let stale_claim = call_ok(
        &host,
        &mut state,
        "takeRemoteWorkflowResult",
        &json!({ "workflowId": wf_a, "claimToken": claim_a }),
    );
    assert_eq!(stale_claim["result"]["found"], false);
}

#[test]
fn mutating_post_200_parse_failure_sets_server_may_have_committed_while_400_does_not() {
    let (host, mut state) = setup_authed_sync();
    // 1. Mutating POST returns 200 OK with malformed body (missing recoveryCodes):
    //    local savepoint rolls back and lastWorkflowResult MUST flag serverMayHaveCommitted.
    let s1 = call_ok(
        &host,
        &mut state,
        "remoteAuthWorkflow",
        &json!({
            "operation": "twoFactorRegenerateRecoveryCodes",
            "claimToken": "parse-fail-claim-0123456789abcdef",
            "code": "123456",
            "method": "totp",
        }),
    );
    let wf1 = first_send_http_id(&s1);
    let failed_200 = deliver_json(&host, &mut state, wf1, 200, &json!({ "unexpected": true }));
    let res1 = &failed_200["result"]["lastWorkflowResult"];
    assert_eq!(res1["ok"], false);
    assert_eq!(res1["serverMayHaveCommitted"], true);

    // 2. Clean 400 rejection on the same mutating endpoint proves no server commit occurred.
    let s2 = call_ok(
        &host,
        &mut state,
        "remoteAuthWorkflow",
        &json!({
            "operation": "twoFactorRegenerateRecoveryCodes",
            "claimToken": "reject-400-claim-0123456789abcdef",
            "code": "000000",
            "method": "totp",
        }),
    );
    let wf2 = first_send_http_id(&s2);
    let rejected_400 = deliver_json(
        &host,
        &mut state,
        wf2,
        400,
        &json!({ "code": "invalid_totp", "error": "Invalid code" }),
    );
    let res2 = &rejected_400["result"]["lastWorkflowResult"];
    assert_eq!(res2["ok"], false);
    assert_eq!(res2["status"], 400);
    assert!(res2.get("serverMayHaveCommitted").is_none());
}
