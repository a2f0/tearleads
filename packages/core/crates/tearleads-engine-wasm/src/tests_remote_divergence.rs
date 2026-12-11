#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{HttpPort, HttpRequest, HttpResponse, PortError};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_core::pqc::ml_dsa87_keygen;
use tearleads_engine::admin::http::AdminHttpClient;
use tearleads_engine::admin::policy_journal::{
    AuthoredPrincipalMutation, JournalSigningKeypair, PrincipalMutationJournalScope,
    submit_journaled_principal_mutation,
};
use tearleads_engine::sync::hex_lower;
use tearleads_engine::sync::http::{SessionContext, SyncHttpClient};

use crate::commands::dispatch_engine_command_with_state;
use crate::host_bridge::{FixedClock, HostRng, HostStoragePort};
use crate::session_state::WasmEngineState;
use crate::test_host::NativeCallbackHost;

struct AlwaysFailHttp;

impl HttpPort for AlwaysFailHttp {
    fn send(&mut self, _request: &HttpRequest) -> Result<HttpResponse, PortError> {
        Err(PortError::Io("simulated network outage".to_owned()))
    }
}

fn call_ok(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    method: &str,
    params: &Value,
) -> Value {
    let req = serde_json::to_vec(&json!({ "method": method, "params": params })).unwrap();
    let resp = dispatch_engine_command_with_state(host, state, &req);
    let val: Value = serde_json::from_slice(&resp).unwrap();
    assert_eq!(val["ok"], true, "expected {method} ok, got {val}");
    val
}

fn setup_authed_sync() -> (NativeCallbackHost, WasmEngineState) {
    let host = NativeCallbackHost::open_memory().unwrap();
    let mut state = WasmEngineState::new();
    let _ = call_ok(&host, &mut state, "migrateSchema", &json!({}));
    let _ = call_ok(
        &host,
        &mut state,
        "syncInit",
        &json!({ "apiOrigin": "https://api.example", "userId": "alice", "deviceId": "dev-a" }),
    );
    let _ = call_ok(
        &host,
        &mut state,
        "syncSetSession",
        &json!({
            "userId": "alice",
            "token": "tok-1",
            "issuedAtMs": 1_775_044_800_000_u64,
            "loginWsTicket": { "ticket": "ws-1", "issuedAtMs": 1_775_044_800_000_u64 }
        }),
    );
    (host, state)
}

fn first_send_http_id(val: &Value) -> u64 {
    let eff = val["result"]["effects"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["type"] == "sendHttp")
        .expect("expected sendHttp effect");
    if let Some(b64) = eff["bodyBase64"].as_str() {
        let _ = decode_canonical_base64(b64).unwrap();
    }
    eff["requestId"].as_u64().unwrap()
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

fn sample_group_delete_request(scope: &PrincipalMutationJournalScope) -> Value {
    json!({
        "organizationPolicy": {
            "state": {
                "principalType": "organization",
                "principalId": scope.organization_id,
                "signerUserId": scope.user_id,
                "signerDeviceId": "root",
                "signerUserKeyFingerprint": scope.signing_fingerprint,
            }
        }
    })
}

struct JournalFixture {
    scope: PrincipalMutationJournalScope,
    scope_json: Value,
    pub_key: Vec<u8>,
    sec_key: Vec<u8>,
    pub_b64: String,
}

impl JournalFixture {
    fn new(seed: u8) -> Self {
        let (pub_key, sec_key) = ml_dsa87_keygen(&[seed; 32]).unwrap();
        let fp = hex_lower(&sha256_bytes(&pub_key));
        let scope = PrincipalMutationJournalScope {
            identity_trust_domain: "api.example".to_owned(),
            organization_id: "org-div".to_owned(),
            user_id: "alice".to_owned(),
            signing_fingerprint: fp.clone(),
            device_signer: None,
        };
        let scope_json = json!({
            "identityTrustDomain": "api.example",
            "organizationId": "org-div",
            "userId": "alice",
            "signingFingerprint": fp,
        });
        let pub_b64 = encode_canonical_base64(&pub_key);
        Self {
            scope,
            scope_json,
            pub_key,
            sec_key,
            pub_b64,
        }
    }

    fn seed_pending(&self, host: &NativeCallbackHost, group_id: &str) {
        let mut storage = HostStoragePort::new(host);
        let mut http = AlwaysFailHttp;
        let clock = FixedClock(1_775_044_800_000);
        let mut sync_client =
            SyncHttpClient::new("https://api.example", &mut http, &clock).unwrap();
        sync_client
            .set_session(SessionContext {
                user_id: "alice".to_owned(),
                token: "tok-1".to_owned(),
                issued_at_ms: 1_775_044_800_000,
                login_ws_ticket: None,
            })
            .unwrap();
        let mut admin = AdminHttpClient::from_sync_client(sync_client);
        let mut rng = HostRng::new(host);
        let mutation = AuthoredPrincipalMutation::GroupDelete {
            group_id: group_id.to_owned(),
            request: sample_group_delete_request(&self.scope),
        };
        let _ = submit_journaled_principal_mutation(
            &mut storage,
            &mut admin,
            &mut rng,
            &self.scope,
            &mutation,
            JournalSigningKeypair {
                public_key: &self.pub_key,
                secret_key: &self.sec_key,
            },
            None,
        )
        .unwrap();
    }

    fn abandon_pending(
        &self,
        host: &NativeCallbackHost,
        state: &mut WasmEngineState,
        group_id: &str,
    ) {
        let _ = call_ok(
            host,
            state,
            "abandonPolicyJournal",
            &json!({
                "scope": self.scope_json,
                "signingPublicKeyBase64": self.pub_b64,
                "expectedMutation": {
                    "kind": "group-delete",
                    "groupId": group_id,
                    "request": sample_group_delete_request(&self.scope),
                },
                "acknowledgeUnknownOutcome": true,
            }),
        );
    }
}

#[test]
fn remote_workflow_replay_divergence_aborts_on_request_mismatch() {
    let (host, mut state) = setup_authed_sync();
    let fx = JournalFixture::new(0x71);
    let orig_group = "11111111-1111-4111-8111-111111111111";
    let next_group = "22222222-2222-4222-8222-222222222222";

    // Local SQLite mutates the pending journal entry between HTTP step 1 and delivery,
    // changing the outgoing HTTP request body -> digest mismatch aborts with replay_diverged!
    fx.seed_pending(&host, orig_group);
    let start = call_ok(
        &host,
        &mut state,
        "remoteOrgWorkflow",
        &json!({
            "operation": "policyJournalRecover",
            "scope": fx.scope_json,
            "signingPublicKeyBase64": fx.pub_b64,
        }),
    );
    let req_id = first_send_http_id(&start);

    fx.abandon_pending(&host, &mut state, orig_group);
    fx.seed_pending(&host, next_group);

    let res = deliver_json(&host, &mut state, req_id, 200, &json!({ "ok": true }));
    let wf = &res["result"]["lastWorkflowResult"];
    assert_eq!(wf["ok"], false);
    assert_eq!(wf["errorCode"], "replay_diverged_outcome_unknown");
    assert_eq!(wf["serverMayHaveCommitted"], true);
    assert!(
        !res["result"]["effects"]
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["type"] == "sendHttp"),
        "diverged replay must never emit follow-up HTTP requests"
    );
    // Journal for next_group must remain intact (savepoint rolled back).
    let status = call_ok(
        &host,
        &mut state,
        "getPolicyJournalStatus",
        &json!({ "scope": fx.scope_json, "signingPublicKeyBase64": fx.pub_b64 }),
    );
    assert_eq!(status["result"]["status"], "pending");
    assert_eq!(status["result"]["mutation"]["groupId"], next_group);
}

#[test]
fn remote_workflow_replay_divergence_distinguishes_rejected_mutating_post() {
    let (host, mut state) = setup_authed_sync();
    let fx = JournalFixture::new(0x73);
    let orig_group = "33333333-3333-4333-8333-333333333333";
    let next_group = "44444444-4444-4444-8444-444444444444";

    fx.seed_pending(&host, orig_group);
    let start = call_ok(
        &host,
        &mut state,
        "remoteOrgWorkflow",
        &json!({
            "operation": "policyJournalRecover",
            "scope": fx.scope_json,
            "signingPublicKeyBase64": fx.pub_b64,
        }),
    );
    let req_id = first_send_http_id(&start);
    fx.abandon_pending(&host, &mut state, orig_group);
    fx.seed_pending(&host, next_group);

    // 400 rejection means the server definitely did NOT commit -> plain replay_diverged.
    let res = deliver_json(&host, &mut state, req_id, 400, &json!({ "error": "bad" }));
    let wf = &res["result"]["lastWorkflowResult"];
    assert_eq!(wf["ok"], false);
    assert_eq!(wf["errorCode"], "replay_diverged");
    assert_eq!(wf["serverMayHaveCommitted"], false);
}

#[test]
fn remote_workflow_replay_divergence_aborts_on_early_return() {
    let (host, mut state) = setup_authed_sync();
    let fx = JournalFixture::new(0x72);
    let group_id = "22222222-2222-4222-8222-222222222222";

    // Local SQLite clears the pending journal before delivery -> workflow skips
    // request #0 and returns NothingPending early -> caught as replay_diverged_outcome_unknown!
    fx.seed_pending(&host, group_id);
    let start = call_ok(
        &host,
        &mut state,
        "remoteOrgWorkflow",
        &json!({
            "operation": "policyJournalRecover",
            "scope": fx.scope_json,
            "signingPublicKeyBase64": fx.pub_b64,
        }),
    );
    let req_id = first_send_http_id(&start);
    fx.abandon_pending(&host, &mut state, group_id);

    let res = deliver_json(&host, &mut state, req_id, 200, &json!({ "ok": true }));
    let wf = &res["result"]["lastWorkflowResult"];
    assert_eq!(wf["ok"], false);
    assert_eq!(wf["errorCode"], "replay_diverged_outcome_unknown");
    assert_eq!(wf["serverMayHaveCommitted"], true);
}

#[test]
fn secret_returning_workflows_reject_missing_claim_token_before_http() {
    let (host, mut state) = setup_authed_sync();
    // 2FA recovery codes, Stripe checkout clientSecret, and container create all
    // reject missing claimToken BEFORE emitting any HTTP effect!
    let (sig_pub, sig_sec) = ml_dsa87_keygen(&[0x55_u8; 32]).unwrap();
    for (method, params) in [
        (
            "remoteAuthWorkflow",
            json!({
                "operation": "twoFactorRegenerateRecoveryCodes",
                "code": "123456",
                "method": "totp",
            }),
        ),
        (
            "remoteOrgWorkflow",
            json!({
                "operation": "billing",
                "action": "createStripeCheckout",
                "organizationId": "org-b1",
                "priceId": "price_pro",
            }),
        ),
        (
            "remoteContainerMutation",
            json!({
                "operation": "create",
                "parentProjection": {},
                "author": {
                    "organizationId": "org-1",
                    "signerUserId": "alice",
                    "signerDeviceId": "dev-a",
                    "signerPublicKeyBase64": encode_canonical_base64(&sig_pub),
                    "signerSecretKeyBase64": encode_canonical_base64(&sig_sec),
                },
                "callerKeys": {},
            }),
        ),
    ] {
        let req = serde_json::to_vec(&json!({ "method": method, "params": params })).unwrap();
        let resp: Value =
            serde_json::from_slice(&dispatch_engine_command_with_state(&host, &mut state, &req))
                .unwrap();
        assert_eq!(resp["ok"], false, "expected {method} to require claimToken");
        assert_eq!(resp["code"], "invalid_params");
    }

    // No HTTP request was scheduled in the sync runtime!
    let status = call_ok(&host, &mut state, "syncStatus", &json!({}));
    assert!(status["result"]["pendingHttpRequestId"].is_null());
}

#[test]
fn stripe_checkout_and_container_kek_redact_secrets_and_flag_logout() {
    let (host, mut state) = setup_authed_sync();

    // Stripe createStripeCheckout WITH claimToken redacts clientSecret and claims once.
    let checkout_claim = "stripe-claim-token-0123456789abcdef";
    let co_start = call_ok(
        &host,
        &mut state,
        "remoteOrgWorkflow",
        &json!({
            "operation": "billing",
            "action": "createStripeCheckout",
            "organizationId": "org-b1",
            "priceId": "price_pro",
            "claimToken": checkout_claim,
        }),
    );
    let co_id = first_send_http_id(&co_start);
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

    // KEK and DEK fields are redacted from broadcast status and stashed under claimToken.
    let mut stash = crate::remote_secrets::SensitiveWorkflowStash::default();
    let kek_digest = sha256_bytes(b"kek-claim-token-0123456789abcdef");
    let broadcast = stash.finalize_result(
        || 99,
        crate::remote_secrets::RemoteResultMeta {
            kind: "remoteContainerMutation",
            operation: "create",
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

    // Logout while a mutating POST is in flight reports logout_cancelled_outcome_unknown!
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
