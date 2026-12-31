//! End-to-end WASM engine tests for store subscription restore provisioning,
//! durable attempt retention until explicit completion, Protobuf decoding, and
//! non-interference with purged-organization `finalizeReplacement`.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::org_ops::{
    OrganizationProvisioningAttempt, get_org_provisioning_attempt,
    load_or_save_org_provisioning_attempt,
};
use tearleads_proto::engine::v1::{RemoteOrgWorkflowOperation, RemoteOrgWorkflowRequest};

use crate::auth::tests_remote_pairing_fixtures::{
    MockAuthServer, RootKeys, TEST_USER_ID, enroll_root,
};
use crate::host_bridge::HostStoragePort;
use crate::org::commands_remote_org_local::OrgWorkflowSpec;
use crate::org::proto_remote_org::decode_remote_org_workflow_request;
use crate::org::tests_remote_org_proto::{decode_spec, org_req};
use crate::session_state::WasmEngineState;
use crate::test_host::{
    NativeCallbackHost, deliver_http_json_proto, find_proto_http, last_remote_workflow_result,
    org_op_req, parse_workflow_data_json, proto_status_to_test_json, remote_org_proto,
};

fn org_created_answer(body: &Value) -> Value {
    json!({
        "organizationId": body["organizationId"],
        "organizationMetadataContainerId": "12121212-1212-4121-8121-121212121212",
        "rootBundleDigest": "a".repeat(64),
        "rootContainerId": body["rootContainerId"],
        "rootMetadataAccessEpoch": 1,
        "rootMetadataAccessStateHash": "b".repeat(64),
        "rootMetadataDocumentId": body["rootContainerId"],
        "userId": TEST_USER_ID,
    })
}

fn provision_restore_once(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    status: u16,
) -> (Value, Value) {
    let mut req = org_op_req(RemoteOrgWorkflowOperation::ProvisionOrganization);
    req.user_id = Some(TEST_USER_ID.to_owned());
    req.organization_profile_name = Some("Restored Subscription".to_owned());
    req.native_subscription_restore = true;
    let started = remote_org_proto(host, state, &req);
    let (req_id, method, url, req_body) = find_proto_http(&started).unwrap();
    assert_eq!(method, "POST");
    assert!(url.ends_with("/organizations"), "{url}");
    let answer = if status == 200 {
        org_created_answer(&req_body)
    } else {
        json!({ "error": "server unavailable" })
    };
    let done = deliver_http_json_proto(host, state, req_id, u32::from(status), &answer);
    (
        req_body,
        proto_status_to_test_json(&done)["lastWorkflowResult"].clone(),
    )
}

#[test]
fn proto_decoder_handles_native_restore_provision_and_completion() {
    let OrgWorkflowSpec::ProvisionOrganization(prov) = decode_spec(&org_req(
        RemoteOrgWorkflowOperation::ProvisionOrganization,
        |r| {
            r.user_id = Some(TEST_USER_ID.to_owned());
            r.native_subscription_restore = true;
        },
    )) else {
        panic!("expected ProvisionOrganization");
    };
    let crate::org::commands_remote_org_local::ProvisionOrganizationSpec {
        native_subscription_restore,
        replaces_organization_id,
        ..
    } = *prov;
    assert!(native_subscription_restore);
    assert!(replaces_organization_id.is_none());

    assert!(
        decode_remote_org_workflow_request(
            &org_req(RemoteOrgWorkflowOperation::ProvisionOrganization, |r| {
                r.user_id = Some(TEST_USER_ID.to_owned());
                r.replaces_organization_id = Some("org-purged".to_owned());
                r.native_subscription_restore = true;
            }),
            None,
        )
        .is_err()
    );

    let OrgWorkflowSpec::CompleteNativeSubscriptionRestore {
        user_id,
        organization_id,
    } = decode_spec(&org_req(
        RemoteOrgWorkflowOperation::CreateOrganization,
        |r| {
            r.finalize_replacement = true;
            r.native_subscription_restore = true;
            r.user_id = Some(TEST_USER_ID.to_owned());
            r.organization_id = Some("org-restored".to_owned());
        },
    ))
    else {
        panic!("expected CompleteNativeSubscriptionRestore");
    };
    assert_eq!(
        (user_id.as_str(), organization_id.as_str()),
        (TEST_USER_ID, "org-restored")
    );

    // Combining finalizeReplacement + nativeSubscriptionRestore + replacesOrganizationId fails closed.
    let mut bad_complete = RemoteOrgWorkflowRequest::default();
    bad_complete.set_operation(RemoteOrgWorkflowOperation::CreateOrganization);
    bad_complete.finalize_replacement = true;
    bad_complete.native_subscription_restore = true;
    bad_complete.user_id = Some(TEST_USER_ID.to_owned());
    bad_complete.organization_id = Some("org-restored".to_owned());
    bad_complete.replaces_organization_id = Some("org-purged".to_owned());
    assert!(decode_remote_org_workflow_request(&bad_complete, None).is_err());

    // Purged replacement finalizeReplacement (native_subscription_restore = false) is unchanged.
    let OrgWorkflowSpec::FinalizeOrganizationReplacement {
        replaces_organization_id,
        user_id,
        ..
    } = decode_spec(&org_req(
        RemoteOrgWorkflowOperation::CreateOrganization,
        |r| {
            r.finalize_replacement = true;
            r.native_subscription_restore = false;
            r.user_id = Some(TEST_USER_ID.to_owned());
            r.replaces_organization_id = Some("org-purged".to_owned());
        },
    ))
    else {
        panic!("expected FinalizeOrganizationReplacement");
    };
    assert_eq!(
        (replaces_organization_id.as_str(), user_id.as_str()),
        ("org-purged", TEST_USER_ID)
    );
}

fn complete_restore(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    user_id: &str,
    organization_id: &str,
) -> tearleads_proto::engine::v1::SyncStatus {
    let mut req = org_op_req(RemoteOrgWorkflowOperation::CreateOrganization);
    req.finalize_replacement = true;
    req.native_subscription_restore = true;
    req.user_id = Some(user_id.to_owned());
    req.organization_id = Some(organization_id.to_owned());
    remote_org_proto(host, state, &req)
}

#[test]
fn remote_org_native_restore_keeps_attempt_until_explicit_completion() {
    let mut server = MockAuthServer::new(TEST_USER_ID);
    let keys = RootKeys::new();
    let (host, mut state) = enroll_root(&mut server, &keys);
    let attempt_key = format!("native-subscription-restore:{TEST_USER_ID}");
    let stored_attempt =
        || get_org_provisioning_attempt(&mut HostStoragePort::new(&host), &attempt_key).unwrap();

    // 0. Ordinary provisionOrganization never sets nativeSubscriptionRestore.
    let mut ord_req = org_op_req(RemoteOrgWorkflowOperation::ProvisionOrganization);
    ord_req.user_id = Some(TEST_USER_ID.to_owned());
    ord_req.organization_profile_name = Some("Ordinary".to_owned());
    let ordinary_start = remote_org_proto(&host, &mut state, &ord_req);
    let (ord_id, _, _, ord_body) = find_proto_http(&ordinary_start).unwrap();
    assert!(ord_body.get("nativeSubscriptionRestore").is_none());
    let ord_done = deliver_http_json_proto(
        &host,
        &mut state,
        ord_id,
        200,
        &org_created_answer(&ord_body),
    );
    assert_eq!(
        parse_workflow_data_json(last_remote_workflow_result(&ord_done))["outcome"],
        "created"
    );
    assert!(stored_attempt().is_none());

    // 1. Store restore provisionOrganization fails 503 -> attempt committed & kept.
    let (body_1, res_1) = provision_restore_once(&host, &mut state, 503);
    assert_eq!(body_1["nativeSubscriptionRestore"], true);
    assert_eq!(
        (&res_1["ok"], &res_1["data"]["outcome"]),
        (&json!(true), &json!("failed"))
    );
    let first_org_id = body_1["organizationId"].as_str().unwrap().to_owned();
    assert_eq!(
        stored_attempt()
            .expect("attempt must survive 503")
            .organization_id,
        first_org_id
    );

    // 2. Retry succeeds 200 -> replays same orgId and STILL retains attempt until completion.
    let (body_2, res_2) = provision_restore_once(&host, &mut state, 200);
    assert_eq!(body_2["organizationId"], first_org_id);
    assert_eq!(body_2["nativeSubscriptionRestore"], true);
    assert_eq!(res_2["data"]["outcome"], "created");
    assert_eq!(res_2["data"]["organizationId"], first_org_id);
    assert!(
        stored_attempt().is_some(),
        "attempt must remain until completion"
    );

    // 3. Mismatched completion fails closed without sending HTTP or removing attempt.
    let bad_complete = complete_restore(
        &host,
        &mut state,
        TEST_USER_ID,
        "99999999-9999-4999-8999-999999999999",
    );
    assert_eq!(bad_complete.effects.len(), 0);
    assert!(!last_remote_workflow_result(&bad_complete).ok);
    assert!(stored_attempt().is_some());

    // 4. Matching completion sends NO HTTP and removes the stored attempt.
    let completed = complete_restore(&host, &mut state, TEST_USER_ID, &first_org_id);
    assert_eq!(completed.effects.len(), 0);
    let comp_wf = last_remote_workflow_result(&completed);
    assert!(comp_wf.ok);
    let comp_data = parse_workflow_data_json(comp_wf);
    assert_eq!(comp_data["outcome"], "finalized");
    assert_eq!(comp_data["organizationId"], first_org_id);
    assert_eq!(comp_data["removed"], true);
    assert!(stored_attempt().is_none());

    // 5. A later restore after completion starts a fresh organization id.
    let (body_3, res_3) = provision_restore_once(&host, &mut state, 200);
    let next_org_id = body_3["organizationId"].as_str().unwrap();
    assert_ne!(next_org_id, first_org_id);
    assert_eq!(res_3["data"]["organizationId"], next_org_id);
}

#[test]
fn complete_native_restore_rejects_mismatched_session_user() {
    let mut server = MockAuthServer::new(TEST_USER_ID);
    let keys = RootKeys::new();
    let (host, mut state) = enroll_root(&mut server, &keys);

    let other_user_id = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    let other_org_id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    let other_attempt_key = format!("native-subscription-restore:{other_user_id}");
    load_or_save_org_provisioning_attempt(
        &mut HostStoragePort::new(&host),
        &OrganizationProvisioningAttempt {
            replaced_organization_id: other_attempt_key.clone(),
            user_id: other_user_id.to_owned(),
            organization_id: other_org_id.to_owned(),
            root_container_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc".to_owned(),
            identity_bundle_format: 1,
            serialized_artifacts: "{}".to_owned(),
            creation_intent: None,
            created_at: "2026-12-20T00:00:00Z".to_owned(),
        },
    )
    .unwrap();

    let result = complete_restore(&host, &mut state, other_user_id, other_org_id);
    assert_eq!(result.effects.len(), 0);
    let wf = last_remote_workflow_result(&result);
    assert!(!wf.ok);
    assert!(
        wf.error
            .as_deref()
            .unwrap_or_default()
            .contains("session user"),
        "expected session-user mismatch error, got: {wf:?}"
    );
    assert!(
        get_org_provisioning_attempt(&mut HostStoragePort::new(&host), &other_attempt_key)
            .unwrap()
            .is_some(),
        "mismatched session user must not remove another user's attempt"
    );
}
