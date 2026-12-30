#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::pqc::{ml_dsa87_keygen, ml_kem1024_keygen};
use tearleads_proto::engine::v1 as pb;
use tearleads_proto::v1::ErrorCode;

use crate::remote::remote_secrets::{RemoteResultMeta, SensitiveWorkflowStash};
use crate::session_state::WasmEngineState;
use crate::test_host::{
    NativeCallbackHost, assert_proto_cmd_err_tag, deliver_http_json_proto, init_sync_session,
    last_remote_workflow_result, open_identity_proto, remote_auth_proto, require_send_http_effect,
    setup_migrated_host, setup_sync_host, sync_logout_proto, sync_set_session_proto,
    take_remote_result_proto,
};
#[cfg(feature = "billing")]
use crate::test_host::{call_proto_ok, parse_workflow_data_json};

fn setup_authed_sync() -> (NativeCallbackHost, WasmEngineState) {
    setup_sync_host("alice", "dev-a", Some("tok-1"))
}

fn regen_recovery_codes_req(code: &str, claim_token: &str) -> pb::RemoteAuthWorkflowRequest {
    let mut req = pb::RemoteAuthWorkflowRequest::default();
    req.set_operation(pb::RemoteAuthWorkflowOperation::TwoFactorRegenerateRecoveryCodes);
    req.claim_token = Some(claim_token.to_owned());
    req.two_factor_code = Some(code.to_owned());
    req.set_two_factor_method(pb::RemoteTwoFactorMethod::Totp);
    req
}

#[cfg(feature = "billing")]
fn start_stripe_checkout_proto(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    claim_token: &str,
) -> u64 {
    use tearleads_proto::engine::billing::v1 as billing_pb;

    let mut req = billing_pb::RemoteBillingWorkflowRequest::default();
    req.organization_id = "org-b1".to_owned();
    req.action = billing_pb::BillingWorkflowAction::CreateStripeCheckout.into();
    req.price_id = Some("price_pro".to_owned());
    req.claim_token = Some(claim_token.to_owned());
    let resp: billing_pb::RemoteBillingWorkflowResponse = call_proto_ok(
        host,
        state,
        "tearleads.engine.billing.v1.EngineBillingService/RemoteBillingWorkflow",
        &req,
    );
    require_send_http_effect(&resp.status.unwrap()).request_id
}

#[test]
fn stripe_checkout_and_container_kek_redact_secrets_and_flag_logout() {
    let (host, mut state) = setup_authed_sync();

    #[cfg(feature = "billing")]
    {
        let checkout_claim = "stripe-claim-token-0123456789abcdef";
        let co_id = start_stripe_checkout_proto(&host, &mut state, checkout_claim);
        let co_done = deliver_http_json_proto(
            &host,
            &mut state,
            co_id,
            200,
            &json!({ "subscriptionId": "sub_123", "clientSecret": "pi_secret_xyz" }),
        );
        let co_wf = last_remote_workflow_result(&co_done);
        assert!(co_wf.ok);
        assert_eq!(co_wf.sensitive_result_available, Some(true));
        let co_data = parse_workflow_data_json(co_wf);
        assert_eq!(co_data["subscriptionId"], "sub_123");
        assert!(co_data.get("clientSecret").is_none());
        let co_claimed = take_remote_result_proto(&host, &mut state, co_id, checkout_claim);
        assert!(co_claimed.found);
        let claimed_data: Value =
            serde_json::from_str(co_claimed.data_json.as_deref().unwrap()).unwrap();
        assert_eq!(claimed_data["clientSecret"], "pi_secret_xyz");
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
    let start = remote_auth_proto(
        &host,
        &mut state,
        &regen_recovery_codes_req("123456", claim),
    );
    let wf_id = require_send_http_effect(&start).request_id;
    let logged_out = sync_logout_proto(&host, &mut state);
    let wf = last_remote_workflow_result(&logged_out);
    assert!(!wf.ok);
    assert_eq!(wf.request_id, Some(wf_id));
    assert_eq!(
        wf.error_code.as_deref(),
        Some("logout_cancelled_outcome_unknown")
    );
    assert_eq!(wf.server_may_have_committed, Some(true));
}

fn stash_sensitive_result_for_alice(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    claim_token: &str,
) -> u64 {
    #[cfg(feature = "billing")]
    {
        let id = start_stripe_checkout_proto(host, state, claim_token);
        let status = deliver_http_json_proto(
            host,
            state,
            id,
            200,
            &json!({ "subscriptionId": "sub_a", "clientSecret": "pi_alice_secret" }),
        );
        assert_eq!(
            last_remote_workflow_result(&status).sensitive_result_available,
            Some(true)
        );
        id
    }
    #[cfg(not(feature = "billing"))]
    {
        let start = remote_auth_proto(
            host,
            state,
            &regen_recovery_codes_req("123456", claim_token),
        );
        let id = require_send_http_effect(&start).request_id;
        let status = deliver_http_json_proto(
            host,
            state,
            id,
            200,
            &json!({ "recoveryCodes": ["ALICE-SECRET-CODE-1"] }),
        );
        assert_eq!(
            last_remote_workflow_result(&status).sensitive_result_available,
            Some(true)
        );
        id
    }
}

#[test]
fn session_actor_transition_aborts_inflight_workflow_and_reinit_wipes_stashed_secrets() {
    let (host, mut state) = setup_migrated_host();
    init_sync_session(&host, &mut state, "alice", "dev-a", None);

    // 1. Pre-login unauthenticated workflow starts with session_user_id == None.
    let (signing_pub, signing_sec) = ml_dsa87_keygen(&[0x10_u8; 32]).unwrap();
    let (recovery_pub, recovery_sec) = ml_kem1024_keygen(&[0x20_u8; 64]).unwrap();
    let opened = open_identity_proto(
        &host,
        &mut state,
        &signing_pub,
        &signing_sec,
        &recovery_pub,
        &recovery_sec,
    );
    let mut reg_req = pb::RemoteAuthWorkflowRequest::default();
    reg_req.set_operation(pb::RemoteAuthWorkflowOperation::Register);
    reg_req.accepted_legal_terms_version = Some("2026-01-01".to_owned());
    reg_req.root_signing_key_fingerprint = Some(opened.signing_fingerprint);
    let reg_start = remote_auth_proto(&host, &mut state, &reg_req);
    let reg_id = require_send_http_effect(&reg_start).request_id;

    // Installing Alice's session mid-flight changes actor None -> Some("alice").
    sync_set_session_proto(
        &host,
        &mut state,
        "alice",
        "tok-alice",
        1_775_044_800_000_u64,
        Some("ws-alice"),
    );
    let aborted = deliver_http_json_proto(&host, &mut state, reg_id, 200, &json!({}));
    let aborted_wf = last_remote_workflow_result(&aborted);
    assert!(!aborted_wf.ok);
    assert_eq!(
        aborted_wf.error_code.as_deref(),
        Some("replay_diverged_outcome_unknown")
    );
    assert_eq!(aborted_wf.server_may_have_committed, Some(true));

    // 2. Alice stashes a sensitive workflow result; cross-actor SyncSetSession(bob) is rejected.
    let claim_a = "alice-claim-token-0123456789abcdef";
    let wf_a = stash_sensitive_result_for_alice(&host, &mut state, claim_a);
    assert_proto_cmd_err_tag(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineSyncService/SyncSetSession",
        &pb::SyncSetSessionRequest {
            user_id: "bob".to_owned(),
            token: "tok-bob".to_owned(),
            issued_at_ms: 1_775_044_801_000_u64,
            login_ws_ticket: Some(pb::SyncLoginWsTicket {
                ticket: "ws-bob".to_owned(),
                issued_at_ms: 1_775_044_801_000_u64,
            }),
        },
        ErrorCode::Internal,
        "sync_error",
    );

    // 3. Switching user via SyncInit(bob) drops Alice's runtime and wipes stashed secrets.
    init_sync_session(&host, &mut state, "bob", "dev-b", None);
    assert!(!take_remote_result_proto(&host, &mut state, wf_a, claim_a).found);
}

#[test]
fn mutating_post_200_parse_failure_sets_server_may_have_committed_while_400_does_not() {
    let (host, mut state) = setup_authed_sync();
    // 1. Mutating POST returns 200 OK with malformed body (missing recoveryCodes):
    //    local savepoint rolls back and lastWorkflowResult MUST flag serverMayHaveCommitted.
    let s1 = remote_auth_proto(
        &host,
        &mut state,
        &regen_recovery_codes_req("123456", "parse-fail-claim-0123456789abcdef"),
    );
    let wf1 = require_send_http_effect(&s1).request_id;
    let failed_200 =
        deliver_http_json_proto(&host, &mut state, wf1, 200, &json!({ "unexpected": true }));
    let res1 = last_remote_workflow_result(&failed_200);
    assert!(!res1.ok);
    assert_eq!(res1.server_may_have_committed, Some(true));

    // 2. Clean 400 rejection on the same mutating endpoint proves no server commit occurred.
    let s2 = remote_auth_proto(
        &host,
        &mut state,
        &regen_recovery_codes_req("000000", "reject-400-claim-0123456789abcdef"),
    );
    let wf2 = require_send_http_effect(&s2).request_id;
    let rejected_400 = deliver_http_json_proto(
        &host,
        &mut state,
        wf2,
        400,
        &json!({ "code": "invalid_totp", "error": "Invalid code" }),
    );
    let res2 = last_remote_workflow_result(&rejected_400);
    assert!(!res2.ok);
    assert_eq!(res2.status, Some(400));
    assert!(res2.server_may_have_committed.is_none());
}
