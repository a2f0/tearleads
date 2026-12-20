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

use crate::commands_remote_org_local::OrgWorkflowSpec;
use crate::commands_remote_org_parse::parse_extended_org_workflow_spec;
use crate::host_bridge::HostStoragePort;
use crate::proto_remote_org::decode_remote_org_workflow_request;
use crate::session_state::WasmEngineState;
use crate::test_host::NativeCallbackHost;
use crate::tests_remote_auth_ops::{call_ok, deliver_json, first_http};
use crate::tests_remote_org_proto::{decode_spec, org_req};
use crate::tests_remote_pairing_fixtures::{MockAuthServer, RootKeys, TEST_USER_ID, enroll_root};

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
    let started = call_ok(
        host,
        state,
        "remoteOrgWorkflow",
        &json!({
            "operation": "provisionOrganization",
            "userId": TEST_USER_ID,
            "organizationProfileName": "Restored Subscription",
            "nativeSubscriptionRestore": true,
        }),
    );
    let (req_id, method, url, req_body) = first_http(&started);
    assert_eq!(method, "POST");
    assert!(url.ends_with("/organizations"), "{url}");
    let answer = if status == 200 {
        org_created_answer(&req_body)
    } else {
        json!({ "error": "server unavailable" })
    };
    let done = deliver_json(host, state, req_id, status, &answer);
    (req_body, done["lastWorkflowResult"].clone())
}

#[test]
fn proto_decoder_handles_native_restore_provision_and_completion() {
    let OrgWorkflowSpec::ProvisionOrganization {
        native_subscription_restore,
        replaces_organization_id,
        ..
    } = decode_spec(&org_req(
        RemoteOrgWorkflowOperation::ProvisionOrganization,
        |r| {
            r.user_id = Some(TEST_USER_ID.to_owned());
            r.native_subscription_restore = true;
        },
    ))
    else {
        panic!("expected ProvisionOrganization");
    };
    assert!(native_subscription_restore);
    assert!(replaces_organization_id.is_none());

    assert!(
        decode_remote_org_workflow_request(&org_req(
            RemoteOrgWorkflowOperation::ProvisionOrganization,
            |r| {
                r.user_id = Some(TEST_USER_ID.to_owned());
                r.replaces_organization_id = Some("org-purged".to_owned());
                r.native_subscription_restore = true;
            },
        ))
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
    assert!(decode_remote_org_workflow_request(&bad_complete).is_err());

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
    organization_id: &str,
) -> Value {
    call_ok(
        host,
        state,
        "remoteOrgWorkflow",
        &json!({
            "operation": "createOrganization",
            "finalizeReplacement": true,
            "nativeSubscriptionRestore": true,
            "userId": TEST_USER_ID,
            "organizationId": organization_id,
        }),
    )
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
    let ordinary_start = call_ok(
        &host,
        &mut state,
        "remoteOrgWorkflow",
        &json!({
            "operation": "provisionOrganization",
            "userId": TEST_USER_ID,
            "organizationProfileName": "Ordinary",
        }),
    );
    let (ord_id, _, _, ord_body) = first_http(&ordinary_start);
    assert!(ord_body.get("nativeSubscriptionRestore").is_none());
    let ord_done = deliver_json(
        &host,
        &mut state,
        ord_id,
        200,
        &org_created_answer(&ord_body),
    );
    assert_eq!(ord_done["lastWorkflowResult"]["data"]["outcome"], "created");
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
    let bad_complete = complete_restore(&host, &mut state, "99999999-9999-4999-8999-999999999999");
    assert_eq!(bad_complete["effects"], json!([]));
    assert_eq!(bad_complete["lastWorkflowResult"]["ok"], false);
    assert!(stored_attempt().is_some());

    // 4. Matching completion sends NO HTTP and removes the stored attempt.
    let completed = complete_restore(&host, &mut state, &first_org_id);
    assert_eq!(completed["effects"], json!([]));
    assert_eq!(completed["lastWorkflowResult"]["ok"], true);
    assert_eq!(
        completed["lastWorkflowResult"]["data"]["outcome"],
        "finalized"
    );
    assert_eq!(
        completed["lastWorkflowResult"]["data"]["organizationId"],
        first_org_id
    );
    assert_eq!(completed["lastWorkflowResult"]["data"]["removed"], true);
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

    let result = call_ok(
        &host,
        &mut state,
        "remoteOrgWorkflow",
        &json!({
            "operation": "createOrganization",
            "finalizeReplacement": true,
            "nativeSubscriptionRestore": true,
            "userId": other_user_id,
            "organizationId": other_org_id,
        }),
    );
    assert_eq!(result["effects"], json!([]));
    assert_eq!(result["lastWorkflowResult"]["ok"], false);
    assert!(
        result["lastWorkflowResult"]["error"]
            .as_str()
            .unwrap_or_default()
            .contains("session user"),
        "expected session-user mismatch error, got: {}",
        result["lastWorkflowResult"]
    );
    assert!(
        get_org_provisioning_attempt(&mut HostStoragePort::new(&host), &other_attempt_key)
            .unwrap()
            .is_some(),
        "mismatched session user must not remove another user's attempt"
    );
}

#[test]
fn non_finalize_create_org_rejects_restore_with_replaces_org_id() {
    let mut bad_proto = RemoteOrgWorkflowRequest::default();
    bad_proto.set_operation(RemoteOrgWorkflowOperation::CreateOrganization);
    bad_proto.finalize_replacement = false;
    bad_proto.native_subscription_restore = true;
    bad_proto.user_id = Some(TEST_USER_ID.to_owned());
    bad_proto.organization_id = Some("org-restored".to_owned());
    bad_proto.root_container_id = Some("root-restored".to_owned());
    bad_proto.request_body_json = Some("{}".to_owned());
    bad_proto.replaces_organization_id = Some("org-purged".to_owned());
    let proto_err = decode_remote_org_workflow_request(&bad_proto)
        .err()
        .expect("non-finalize proto createOrganization must reject combining flags");
    assert!(
        proto_err
            .message
            .contains("nativeSubscriptionRestore cannot be combined"),
        "unexpected proto error: {}",
        proto_err.message
    );

    let json_err = parse_extended_org_workflow_spec(
        "createOrganization",
        &json!({
            "finalizeReplacement": false,
            "nativeSubscriptionRestore": true,
            "userId": TEST_USER_ID,
            "organizationId": "org-restored",
            "rootContainerId": "root-restored",
            "requestBody": {},
            "replacesOrganizationId": "org-purged",
        }),
    )
    .err()
    .expect("non-finalize createOrganization must reject combining flags");
    assert!(
        json_err
            .1
            .contains("nativeSubscriptionRestore cannot be combined"),
        "unexpected json error: {}",
        json_err.1
    );
}
