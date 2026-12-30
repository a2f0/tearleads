#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::pqc::{ml_dsa87_keygen, ml_kem1024_keygen};
use tearleads_engine::sync::hex_lower;
use tearleads_proto::engine::v1 as pb;
use tearleads_proto::v1::ErrorCode;

use crate::session_state::WasmEngineState;
use crate::test_host::{
    NativeCallbackHost, assert_proto_cmd_err_tag, call_proto_err, call_proto_ok,
    deliver_http_json_proto, last_remote_workflow_result, open_identity_proto,
    parse_workflow_data_json, remote_auth_proto, remote_org_proto, require_send_http_effect,
    save_note_proto, setup_migrated_host, setup_sync_host, sync_logout_proto,
    take_remote_result_proto, upsert_container_proto,
};

fn setup_sync(authenticated: bool) -> (NativeCallbackHost, WasmEngineState) {
    setup_sync_host("u-1", "d-1", authenticated.then_some("tok-1"))
}

#[test]
fn local_org_usage_and_policy_journal_commands_work_and_fail_closed() {
    let (host, mut state) = setup_migrated_host();
    upsert_container_proto(&host, &mut state, "ctr-u1", "org-u1", Some("Work"));
    save_note_proto(
        &host,
        &mut state,
        "doc-u1",
        "ctr-u1",
        "seed-u1",
        "hello usage",
    );

    let usage: pb::MeasureOrgDeviceDataUsageResponse = call_proto_ok(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineOrgService/MeasureOrgDeviceDataUsage",
        &pb::MeasureOrgDeviceDataUsageRequest {
            organization_id: "org-u1".to_owned(),
        },
    );
    assert_eq!(usage.organization_id, "org-u1");
    assert!(usage.documents.unwrap().document_count >= 1);
    assert!(usage.total_byte_length > 0);

    let (sign_pk, _) = ml_dsa87_keygen(&[0x11_u8; 32]).unwrap();
    let fp = hex_lower(&sha256_bytes(&sign_pk));
    let scope = pb::PolicyJournalScope {
        identity_trust_domain: "api.example".to_owned(),
        organization_id: "org-u1".to_owned(),
        user_id: "u-1".to_owned(),
        signing_fingerprint: fp,
        device_signer: None,
    };
    let status: pb::GetPolicyJournalStatusResponse = call_proto_ok(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineOrgService/GetPolicyJournalStatus",
        &pb::GetPolicyJournalStatusRequest {
            scope: Some(scope.clone()),
            signing_public_key: sign_pk.clone(),
        },
    );
    assert!(matches!(
        status.outcome,
        Some(pb::get_policy_journal_status_response::Outcome::Empty(_))
    ));

    let expected_mutation = pb::AuthoredPrincipalMutation {
        kind: pb::AuthoredPrincipalMutationKind::GroupCreate.into(),
        group_id: "g-1".to_owned(),
        request_json: "{}".to_owned(),
    };
    // Abandon / discard must fail closed when acknowledgeUnknownOutcome is false.
    assert_proto_cmd_err_tag(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineOrgService/AbandonPolicyJournal",
        &pb::AbandonPolicyJournalRequest {
            scope: Some(scope.clone()),
            signing_public_key: sign_pk.clone(),
            expected_mutation: Some(expected_mutation.clone()),
            acknowledge_unknown_outcome: false,
        },
        ErrorCode::InvalidArgument,
        "policy_journal_error",
    );

    let ok_abandon: pb::AbandonPolicyJournalResponse = call_proto_ok(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineOrgService/AbandonPolicyJournal",
        &pb::AbandonPolicyJournalRequest {
            scope: Some(scope.clone()),
            signing_public_key: sign_pk.clone(),
            expected_mutation: Some(expected_mutation),
            acknowledge_unknown_outcome: true,
        },
    );
    assert!(!ok_abandon.abandoned);

    let ok_discard: pb::DiscardUnreadablePolicyJournalResponse = call_proto_ok(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineOrgService/DiscardUnreadablePolicyJournal",
        &pb::DiscardUnreadablePolicyJournalRequest {
            scope: Some(scope),
            signing_public_key: sign_pk,
            expected_record_id: "rec-1".to_owned(),
            acknowledge_unknown_outcome: true,
        },
    );
    assert!(!ok_discard.discarded);
}

#[test]
fn remote_auth_register_works_unauthenticated_and_surfaces_legal_terms() {
    let (host_unauth, mut state_unauth) = setup_sync(false);
    let (signing_pub, signing_sec) = ml_dsa87_keygen(&[0x10_u8; 32]).unwrap();
    let (recovery_pub, recovery_sec) = ml_kem1024_keygen(&[0x20_u8; 64]).unwrap();
    let opened = open_identity_proto(
        &host_unauth,
        &mut state_unauth,
        &signing_pub,
        &signing_sec,
        &recovery_pub,
        &recovery_sec,
    );
    let mut reg_req = pb::RemoteAuthWorkflowRequest::default();
    reg_req.set_operation(pb::RemoteAuthWorkflowOperation::Register);
    reg_req.accepted_legal_terms_version = Some("2026-01-01".to_owned());
    reg_req.root_signing_key_fingerprint = Some(opened.signing_fingerprint);
    let reg_started = remote_auth_proto(&host_unauth, &mut state_unauth, &reg_req);
    let http = require_send_http_effect(&reg_started);
    assert_eq!(http.method, i32::from(pb::SyncHttpMethod::Post));
    assert!(
        http.url.ends_with("/auth/register"),
        "unexpected url {}",
        http.url
    );

    let reg_err = deliver_http_json_proto(
        &host_unauth,
        &mut state_unauth,
        http.request_id,
        409,
        &json!({ "code": "legal_terms_outdated", "message": "Accept latest terms" }),
    );
    let wf = last_remote_workflow_result(&reg_err);
    assert_eq!(
        wf.kind,
        i32::from(pb::RemoteWorkflowKind::RemoteAuthWorkflow)
    );
    assert_eq!(wf.operation, "register");
    assert!(wf.ok);
    assert_eq!(
        parse_workflow_data_json(wf)["outcome"],
        "legal_terms_outdated"
    );
}

#[test]
fn remote_auth_sessions_work() {
    let (host, mut state) = setup_sync(true);
    let mut list_req = pb::RemoteAuthWorkflowRequest::default();
    list_req.set_operation(pb::RemoteAuthWorkflowOperation::ListSessions);
    let list_start = remote_auth_proto(&host, &mut state, &list_req);
    let list_http = require_send_http_effect(&list_start);
    assert_eq!(list_http.method, i32::from(pb::SyncHttpMethod::Get));
    assert!(list_http.url.ends_with("/auth/sessions"));
    let list_id = list_http.request_id;

    let mut tf_req = pb::RemoteAuthWorkflowRequest::default();
    tf_req.set_operation(pb::RemoteAuthWorkflowOperation::TwoFactorStatus);
    let beside = remote_auth_proto(&host, &mut state, &tf_req);
    assert!(
        require_send_http_effect(&beside)
            .url
            .ends_with("/auth/two-factor")
    );

    let session_hex = "a".repeat(64);
    let fp_hex = "b".repeat(64);
    let list_done = deliver_http_json_proto(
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
    let wf = last_remote_workflow_result(&list_done);
    assert!(wf.ok);
    assert_eq!(
        parse_workflow_data_json(wf)["sessions"][0]["id"],
        session_hex
    );
}

#[test]
fn remote_auth_two_factor_redacts_secrets_and_claims_once() {
    let (signing_pub, signing_sec) = ml_dsa87_keygen(&[0x10_u8; 32]).unwrap();
    let (recovery_pub, recovery_sec) = ml_kem1024_keygen(&[0x20_u8; 64]).unwrap();
    let (host, mut state) = setup_sync(true);
    let opened = open_identity_proto(
        &host,
        &mut state,
        &signing_pub,
        &signing_sec,
        &recovery_pub,
        &recovery_sec,
    );
    let claim_token = "initiator-claim-nonce-0123456789abcdef";
    let mut setup_req = pb::RemoteAuthWorkflowRequest::default();
    setup_req.set_operation(pb::RemoteAuthWorkflowOperation::TwoFactorSetup);
    setup_req.claim_token = Some(claim_token.to_owned());
    setup_req.signing_public_key = Some(signing_pub);
    setup_req.root_signing_key_fingerprint = Some(opened.signing_fingerprint);
    let setup_start = remote_auth_proto(&host, &mut state, &setup_req);
    let ch_http = require_send_http_effect(&setup_start);
    assert!(ch_http.url.ends_with("/auth/challenge"));
    let ch_id = ch_http.request_id;

    let challenge_hex = "c".repeat(64);
    let step2 = deliver_http_json_proto(
        &host,
        &mut state,
        ch_id,
        200,
        &json!({ "challenge": challenge_hex }),
    );
    let setup_http = require_send_http_effect(&step2);
    assert_eq!(setup_http.method, i32::from(pb::SyncHttpMethod::Post));
    assert!(setup_http.url.ends_with("/auth/two-factor/setup"));

    let setup_challenge_hex = "d".repeat(64);
    let setup_done = deliver_http_json_proto(
        &host,
        &mut state,
        setup_http.request_id,
        200,
        &json!({
            "secret": "JBSWY3DPEHPK3PXP",
            "otpauthUri": "otpauth://totp/Tearleads?secret=JBSWY3DPEHPK3PXP",
            "setupChallenge": setup_challenge_hex
        }),
    );
    let wf = last_remote_workflow_result(&setup_done);
    assert!(wf.ok);
    assert_eq!(wf.request_id, Some(ch_id));
    assert_eq!(wf.sensitive_result_available, Some(true));
    let wf_data = parse_workflow_data_json(wf);
    assert_eq!(wf_data["setupChallenge"], setup_challenge_hex);
    assert!(wf_data.get("secret").is_none() && wf_data.get("otpauthUri").is_none());

    // Wrong claimToken cannot steal OR evict the secret.
    let wrong = take_remote_result_proto(
        &host,
        &mut state,
        ch_id,
        "wrong-claim-nonce-0000000000000000",
    );
    assert!(!wrong.found);

    // Legitimate initiator claims the unredacted TOTP secret once.
    let claimed = take_remote_result_proto(&host, &mut state, ch_id, claim_token);
    assert!(claimed.found);
    assert_eq!(claimed.workflow_id, ch_id);
    let claimed_data: serde_json::Value =
        serde_json::from_str(claimed.data_json.as_deref().unwrap()).unwrap();
    assert_eq!(claimed_data["secret"], "JBSWY3DPEHPK3PXP");
    assert_eq!(
        claimed_data["otpauthUri"],
        "otpauth://totp/Tearleads?secret=JBSWY3DPEHPK3PXP"
    );
    // Second claim returns found: false (one-shot zeroized).
    assert!(!take_remote_result_proto(&host, &mut state, ch_id, claim_token).found);
}

#[test]
fn remote_org_read_model_denial_and_logout_cancel() {
    let (host, mut state) = setup_sync(true);

    // Org read-model sync handles 403 organization_presentation_access_denied durably.
    let mut rm_req = pb::RemoteOrgWorkflowRequest::default();
    rm_req.set_operation(pb::RemoteOrgWorkflowOperation::SyncReadModel);
    rm_req.organization_id = Some("org-denied".to_owned());
    rm_req.requester_user_id = Some("u-1".to_owned());
    let rm_start = remote_org_proto(&host, &mut state, &rm_req);
    let rm_http = require_send_http_effect(&rm_start);
    assert!(rm_http.url.contains("/organizations/org-denied/read-model"));

    let rm_done = deliver_http_json_proto(
        &host,
        &mut state,
        rm_http.request_id,
        403,
        &json!({ "code": "organization_presentation_access_denied", "message": "Forbidden" }),
    );
    let rm_wf = last_remote_workflow_result(&rm_done);
    assert!(rm_wf.ok);
    assert_eq!(parse_workflow_data_json(rm_wf)["outcome"], "access_denied");
    assert!(
        rm_done
            .effects
            .iter()
            .any(|e| matches!(e.effect, Some(pb::host_effect::Effect::InvalidateSlices(_)))),
        "access denial must invalidate org slices"
    );

    // Unspecified org workflow operation fails closed with InvalidArgument.
    let bad_org = call_proto_err(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineRemoteWorkflowService/RemoteOrgWorkflow",
        &pb::RemoteOrgWorkflowRequest::default(),
    );
    assert_eq!(bad_org.code, i32::from(ErrorCode::InvalidArgument));

    // SyncLogout cancels an in-flight remote workflow with a terminal error result.
    let mut cancel_req = pb::RemoteAuthWorkflowRequest::default();
    cancel_req.set_operation(pb::RemoteAuthWorkflowOperation::TwoFactorStatus);
    let cancel_start = remote_auth_proto(&host, &mut state, &cancel_req);
    let cancel_id = require_send_http_effect(&cancel_start).request_id;
    let logged_out = sync_logout_proto(&host, &mut state);
    let cancelled_wf = last_remote_workflow_result(&logged_out);
    assert_eq!(
        cancelled_wf.kind,
        i32::from(pb::RemoteWorkflowKind::RemoteAuthWorkflow)
    );
    assert_eq!(cancelled_wf.operation, "twoFactorStatus");
    assert_eq!(cancelled_wf.request_id, Some(cancel_id));
    assert!(!cancelled_wf.ok);

    // Container mutation parameter validation rejects unspecified operations.
    let bad_mut = call_proto_err(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineRemoteWorkflowService/RemoteContainerMutation",
        &pb::RemoteContainerMutationRequest::default(),
    );
    assert_eq!(bad_mut.code, i32::from(ErrorCode::InvalidArgument));
}
