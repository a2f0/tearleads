#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{HttpPort, HttpRequest, HttpResponse, PortError};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::pqc::ml_dsa87_keygen;
use tearleads_engine::admin::policy_journal::{
    AuthoredPrincipalMutation, JournalSigningKeypair, PrincipalMutationJournalScope,
    submit_journaled_principal_mutation,
};
use tearleads_engine::sync::hex_lower;
use tearleads_engine::sync::http::{SessionContext, SyncHttpClient};
use tearleads_proto::engine::v1 as pb;
use tearleads_proto::v1::ErrorCode;

use crate::host_bridge::{FixedClock, HostRng, HostStoragePort};
use crate::session_state::WasmEngineState;
use crate::test_host::{
    NativeCallbackHost, assert_proto_err_tag, call_proto_err, call_proto_ok,
    deliver_http_json_proto, find_send_http_effect, last_remote_workflow_result, remote_org_proto,
    require_send_http_effect, setup_sync_host, sync_status_proto,
};

struct AlwaysFailHttp;

impl HttpPort for AlwaysFailHttp {
    fn send(&mut self, _request: &HttpRequest) -> Result<HttpResponse, PortError> {
        Err(PortError::Io("simulated network outage".to_owned()))
    }
}

fn setup_authed_sync() -> (NativeCallbackHost, WasmEngineState) {
    setup_sync_host("alice", "dev-a", Some("tok-1"))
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
    scope_proto: pb::PolicyJournalScope,
    pub_key: Vec<u8>,
    sec_key: Vec<u8>,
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
        let scope_proto = pb::PolicyJournalScope {
            identity_trust_domain: "api.example".to_owned(),
            organization_id: "org-div".to_owned(),
            user_id: "alice".to_owned(),
            signing_fingerprint: fp,
            device_signer: None,
        };
        Self {
            scope,
            scope_proto,
            pub_key,
            sec_key,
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
        let mut rng = HostRng::new(host);
        let mutation = AuthoredPrincipalMutation::GroupDelete {
            group_id: group_id.to_owned(),
            request: sample_group_delete_request(&self.scope),
        };
        let _ = submit_journaled_principal_mutation(
            &mut storage,
            &mut sync_client,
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

    fn start_recover(&self, host: &NativeCallbackHost, state: &mut WasmEngineState) -> u64 {
        let mut req = pb::RemoteOrgWorkflowRequest::default();
        req.set_operation(pb::RemoteOrgWorkflowOperation::PolicyJournalRecover);
        req.scope = Some(self.scope_proto.clone());
        req.signing_public_key = Some(self.pub_key.clone());
        let start = remote_org_proto(host, state, &req);
        require_send_http_effect(&start).request_id
    }

    /// Starts to recover the pending change of `original`. Before the server answers, that
    /// change is abandoned, and the one of `next` takes its place. Returns the request's ID.
    fn recover_while_replaced(
        &self,
        host: &NativeCallbackHost,
        state: &mut WasmEngineState,
        original: &str,
        next: Option<&str>,
    ) -> u64 {
        self.seed_pending(host, original);
        let request_id = self.start_recover(host, state);
        self.abandon_pending(host, state, original);
        if let Some(next) = next {
            self.seed_pending(host, next);
        }
        request_id
    }

    fn abandon_pending(
        &self,
        host: &NativeCallbackHost,
        state: &mut WasmEngineState,
        group_id: &str,
    ) {
        let _: pb::AbandonPolicyJournalResponse = call_proto_ok(
            host,
            state,
            "tearleads.engine.v1.EngineOrgService/AbandonPolicyJournal",
            &pb::AbandonPolicyJournalRequest {
                scope: Some(self.scope_proto.clone()),
                signing_public_key: self.pub_key.clone(),
                expected_mutation: Some(pb::AuthoredPrincipalMutation {
                    kind: pb::AuthoredPrincipalMutationKind::GroupDelete.into(),
                    group_id: group_id.to_owned(),
                    request_json: sample_group_delete_request(&self.scope).to_string(),
                }),
                acknowledge_unknown_outcome: true,
            },
        );
    }
}

#[track_caller]
fn assert_diverged(status: &pb::SyncStatus, code: &str, may_have_committed: bool) {
    let result = last_remote_workflow_result(status);
    assert!(!result.ok);
    assert_eq!(result.error_code.as_deref(), Some(code));
    assert_eq!(result.server_may_have_committed, Some(may_have_committed));
}

#[track_caller]
fn assert_needs_claim_token<Req: tearleads_proto::Message>(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    method: &str,
    request: &Req,
) {
    let refused = call_proto_err(host, state, method, request);
    assert_proto_err_tag(&refused, ErrorCode::InvalidArgument, "invalid_params");
    assert!(
        refused.message.contains("claimToken"),
        "expected claimToken error, got: {}",
        refused.message
    );
}

#[test]
fn remote_workflow_replay_divergence_aborts_on_request_mismatch() {
    let (host, mut state) = setup_authed_sync();
    let fx = JournalFixture::new(0x71);
    let orig_group = "11111111-1111-4111-8111-111111111111";
    let next_group = "22222222-2222-4222-8222-222222222222";

    // Local SQLite mutates the pending journal entry between HTTP step 1 and delivery,
    // changing the outgoing HTTP request body -> digest mismatch aborts with replay_diverged!
    let req_id = fx.recover_while_replaced(&host, &mut state, orig_group, Some(next_group));

    let res = deliver_http_json_proto(&host, &mut state, req_id, 200, &json!({ "ok": true }));
    assert_diverged(&res, "replay_diverged_outcome_unknown", true);
    assert!(
        find_send_http_effect(&res).is_none(),
        "diverged replay must never emit follow-up HTTP requests"
    );
    // Journal for next_group must remain intact (savepoint rolled back).
    let status: pb::GetPolicyJournalStatusResponse = call_proto_ok(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineOrgService/GetPolicyJournalStatus",
        &pb::GetPolicyJournalStatusRequest {
            scope: Some(fx.scope_proto),
            signing_public_key: fx.pub_key,
        },
    );
    let Some(pb::get_policy_journal_status_response::Outcome::Pending(pending)) = status.outcome
    else {
        panic!("expected pending journal outcome, got {:?}", status.outcome);
    };
    assert_eq!(pending.mutation.unwrap().group_id, next_group);
}

#[test]
fn remote_workflow_replay_divergence_distinguishes_rejected_mutating_post() {
    let (host, mut state) = setup_authed_sync();
    let fx = JournalFixture::new(0x73);
    let orig_group = "33333333-3333-4333-8333-333333333333";
    let next_group = "44444444-4444-4444-8444-444444444444";

    let req_id = fx.recover_while_replaced(&host, &mut state, orig_group, Some(next_group));

    // 400 rejection means the server definitely did NOT commit -> plain replay_diverged.
    let res = deliver_http_json_proto(&host, &mut state, req_id, 400, &json!({ "error": "bad" }));
    assert_diverged(&res, "replay_diverged", false);
}

#[test]
fn remote_workflow_replay_divergence_aborts_on_early_return() {
    let (host, mut state) = setup_authed_sync();
    let fx = JournalFixture::new(0x72);
    let group_id = "22222222-2222-4222-8222-222222222222";

    // Local SQLite clears the pending journal before delivery -> workflow skips
    // request #0 and returns NothingPending early -> caught as replay_diverged_outcome_unknown!
    let req_id = fx.recover_while_replaced(&host, &mut state, group_id, None);

    let res = deliver_http_json_proto(&host, &mut state, req_id, 200, &json!({ "ok": true }));
    assert_diverged(&res, "replay_diverged_outcome_unknown", true);
}

#[test]
fn secret_returning_workflows_reject_missing_claim_token_before_http() {
    let (host, mut state) = setup_authed_sync();
    // 2FA recovery codes and Stripe checkout clientSecret reject missing
    // claimToken BEFORE emitting any HTTP effect!
    let mut tf_req = pb::RemoteAuthWorkflowRequest::default();
    tf_req.set_operation(pb::RemoteAuthWorkflowOperation::TwoFactorRegenerateRecoveryCodes);
    tf_req.two_factor_code = Some("123456".to_owned());
    tf_req.set_two_factor_method(pb::RemoteTwoFactorMethod::Totp);
    assert_needs_claim_token(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineRemoteWorkflowService/RemoteAuthWorkflow",
        &tf_req,
    );

    #[cfg(feature = "billing")]
    {
        use tearleads_proto::engine::billing::v1 as billing_pb;

        let mut bill_req = billing_pb::RemoteBillingWorkflowRequest::default();
        bill_req.organization_id = "org-b1".to_owned();
        bill_req.action = billing_pb::BillingWorkflowAction::CreateStripeCheckout.into();
        bill_req.price_id = Some("price_pro".to_owned());
        assert_needs_claim_token(
            &host,
            &mut state,
            "tearleads.engine.billing.v1.EngineBillingService/RemoteBillingWorkflow",
            &bill_req,
        );
    }

    // No HTTP request was scheduled in the sync runtime!
    assert!(
        sync_status_proto(&host, &mut state)
            .pending_http_request_id
            .is_none()
    );
}
