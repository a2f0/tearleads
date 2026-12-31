//! `loadPolicyHistoryPage`: what its request must name, and what it answers.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::checkpoints::advance_principal_policy_checkpoint;
use tearleads_engine::admin::policy_history::PolicyHistorySource;
use tearleads_engine::admin::policy_mutations::{
    InitialOrgPolicyInput, PrincipalSigner, build_initial_organization_policy,
};
use tearleads_engine::admin::policy_types::{PrincipalHeadRef, SignedPrincipalPolicyOutput};
use tearleads_engine::sync::recipient_checkpoints::RecipientCheckpoints;
use tearleads_proto::engine::v1::{RemoteOrgWorkflowOperation, RemoteOrgWorkflowRequest};
use tearleads_proto::v1::ErrorCode;

use crate::auth::tests_remote_auth_ops::{call_ok, deliver_json, first_http, setup_sync};
use crate::containers::tests_remote_container_proto::HEX64_A;
use crate::host_bridge::{HostRng, HostStoragePort};
use crate::org::commands_remote_org_local::OrgWorkflowSpec;
use crate::org::groups::tests_remote_org_groups::cache_policy;
use crate::org::proto_remote_org::decode_remote_org_workflow_request;
use crate::org::tests_remote_org_mutations::{
    BOB_ID, GROUP_ID, ORG_ID, TestKeys, USER_ID, build_two_version_group_chain, gen_keys,
    two_version_history,
};
use crate::org::tests_remote_org_proto::{decode_spec, org_req};
use crate::test_host::NativeCallbackHost;

#[path = "tests_remote_org_history_parallel.rs"]
pub(crate) mod parallel;

fn page_request(build: impl FnOnce(&mut RemoteOrgWorkflowRequest)) -> RemoteOrgWorkflowRequest {
    org_req(RemoteOrgWorkflowOperation::LoadPolicyHistoryPage, |r| {
        r.organization_id = Some("org-1".to_owned());
        r.principal_type = Some("group".to_owned());
        r.principal_id = Some("grp-1".to_owned());
        r.pinned_state_hash = Some(HEX64_A.to_owned());
        build(r);
    })
}

#[test]
fn the_decoder_reads_the_page() {
    let request = page_request(|r| r.before_version = Some(40));
    let OrgWorkflowSpec::LoadPolicyHistoryPage(read) = decode_spec(&request) else {
        panic!("expected LoadPolicyHistoryPage");
    };
    assert_eq!(read.before_version, Some(40));
    assert_eq!(read.history.organization_id, "org-1");
    assert_eq!(read.history.principal_type, "group");
    assert_eq!(read.history.principal_id, "grp-1");
    assert!(matches!(
        &read.history.source,
        PolicyHistorySource::Principal { pinned_state_hash: Some(pin), stage_id: None }
            if pin == HEX64_A
    ));
}

#[test]
fn the_decoder_refuses_an_unpinned_page() {
    let unpinned = page_request(|r| r.pinned_state_hash = None);
    let Err(err) = decode_remote_org_workflow_request(&unpinned, None) else {
        panic!("expected invalid_argument");
    };
    assert_eq!(err.code, ErrorCode::InvalidArgument);
}

/// An organization's policy, in which the group with `head` is Admins, is the newest one
/// that the device verified.
pub(crate) fn hold_directory_with(
    host: &NativeCallbackHost,
    alice: &TestKeys,
    head: &PrincipalHeadRef,
) {
    let members = PrincipalHeadRef {
        principal_id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee".to_owned(),
        ..head.clone()
    };
    let (projection, target) = alice.group_member(USER_ID, "admin");
    let mut storage = HostStoragePort::new(host);
    let directory = build_initial_organization_policy(
        &mut HostRng::new(host),
        &PrincipalSigner {
            user_id: USER_ID,
            device_id: "root",
            signing_public_key: &alice.verify_key,
            signing_secret_key: &alice.sign_key,
            checkpoints: RecipientCheckpoints::load_with_identities(&mut storage).unwrap(),
        },
        &InitialOrgPolicyInput {
            organization_id: ORG_ID,
            admin_group_id: &head.principal_id,
            member_group_id: &members.principal_id,
            group_heads: &[head.clone(), members.clone()],
            founder_projection: &projection,
            founder_target: &target,
            signed_at: "2026-04-01T12:00:00.000Z",
        },
    )
    .unwrap();
    cache_policy(host, &directory.request_json);
    let _ = advance_principal_policy_checkpoint(
        &mut storage,
        "organization",
        ORG_ID,
        ORG_ID,
        i64::try_from(directory.head.version).unwrap(),
        &directory.head.state_hash,
        "2026-04-02T00:00:00.000Z",
    )
    .unwrap();
}

fn read_page(head: &SignedPrincipalPolicyOutput) -> Value {
    json!({
        "operation": "loadPolicyHistoryPage",
        "organizationId": ORG_ID,
        "principalType": "group",
        "principalId": GROUP_ID,
        "pinnedStateHash": head.head.state_hash,
    })
}

#[test]
fn a_page_names_the_signer_and_the_change_of_every_version() {
    let (host, mut state) = setup_sync(true);
    let (alice, bob) = (gen_keys(0x65), gen_keys(0x75));
    let (g1, g2) = build_two_version_group_chain(&host, &alice, &bob);
    hold_directory_with(&host, &alice, &g2.head);
    let read = read_page(&g2);

    // A lost connection is no refusal: the page is only not there yet.
    let started = call_ok(&host, &mut state, "remoteOrgWorkflow", &read);
    let lost = crate::test_host::sync_deliver_http_error_proto(
        &host,
        &mut state,
        first_http(&started).0,
        "connection lost",
    );
    let result = crate::test_host::last_remote_workflow_result(&lost);
    assert!(result.ok, "{lost:?}");
    assert_eq!(
        crate::test_host::parse_workflow_data_json(result)["entries"],
        Value::Null
    );

    let started = call_ok(&host, &mut state, "remoteOrgWorkflow", &read);
    let (request, method, url, _) = first_http(&started);
    assert_eq!(method, "GET");
    assert!(url.contains(&format!("/principals/group/{GROUP_ID}/policy")));
    let answer = two_version_history(&g1, &g2);
    let done = deliver_json(&host, &mut state, request, 200, &answer);

    let result = &done["lastWorkflowResult"];
    assert_eq!(result["ok"], true, "{done}");
    assert_eq!(result["operation"], "loadPolicyHistoryPage");
    let page = &result["data"];
    assert_eq!(page["nextBeforeVersion"], Value::Null);
    let newest = &page["entries"][0];
    assert_eq!(newest["version"], 2);
    assert_eq!(newest["signerUserId"], USER_ID);
    assert_eq!(newest["stateHash"], g2.head.state_hash);
    assert_eq!(
        newest["changes"],
        json!([{
            "changeType": "added",
            "userId": BOB_ID,
            "previousRole": null,
            "nextRole": "member",
        }])
    );
    assert_eq!(page["entries"][1]["version"], 1);
    // Emits only the narrow non-slice org-policy-history progress key (never org-manager).
    let effects = done["effects"].as_array().unwrap();
    let invalidated: Vec<&str> = effects
        .iter()
        .filter(|e| e["type"] == "invalidateSlices")
        .flat_map(|e| e["sliceKeys"].as_array().into_iter().flatten())
        .filter_map(Value::as_str)
        .collect();
    assert_eq!(invalidated, vec!["org-policy-history"]);
}

#[test]
fn a_page_whose_signature_does_not_verify_is_refused() {
    let (host, mut state) = setup_sync(true);
    let (alice, bob) = (gen_keys(0x65), gen_keys(0x75));
    let (g1, g2) = build_two_version_group_chain(&host, &alice, &bob);
    hold_directory_with(&host, &alice, &g2.head);
    let started = call_ok(&host, &mut state, "remoteOrgWorkflow", &read_page(&g2));
    let mut answer = two_version_history(&g1, &g2);
    answer["currentState"]["signature"] = answer["previousStates"][0]["state"]["signature"].clone();
    let request = first_http(&started).0;
    let done = deliver_json(&host, &mut state, request, 200, &answer);
    assert_eq!(done["lastWorkflowResult"]["ok"], false, "{done}");
}

#[test]
fn pump_parallel_policy_reads_tops_up_queued_group_and_guards_restore_and_user_switch() {
    // 1. Positive dispatch via real `deliver_json`: another foreground read
    //    (`importVerifiedUser`) holds slot 4 (so 3 parallel group slots run and
    //    2 remain queued). Completing `importVerifiedUser` via `deliver_json`
    //    returns `workflow_result = Some(...)` AND still tops up 1 queued group
    //    into the newly freed slot (keeping active HTTP at 4).
    let (host, mut state, _fixture, _wf_id, _inflight, other_req) =
        parallel::start_six_group_parallel_fanout(true);
    let other_id = other_req.unwrap();
    let topped = deliver_json(
        &host,
        &mut state,
        other_id,
        404,
        &json!({ "error": "Not found", "code": "not_found" }),
    );
    assert_eq!(
        topped["lastWorkflowResult"]["operation"],
        "importVerifiedUser"
    );
    let sent = parallel::send_http_effects(&topped);
    assert_eq!(
        sent.len(),
        1,
        "deliver_http must top up 1 queued group even when sibling read returned a result: {sent:?}"
    );
    assert_eq!(topped["activeHttpRequestIds"].as_array().unwrap().len(), 4);

    // 2. Unanswered directory 503 fallback completes without emitting "org-policy-history".
    let (h_un, mut st_un, fix_un) = {
        let (h, mut st) = setup_sync(true);
        let alice = crate::org::tests_remote_org_mutations::gen_keys(0x73);
        parallel::install_alice_signer(&h, &mut st, &alice);
        let fix = parallel::build_six_group_org(&h, &alice);
        (h, st, fix)
    };
    let start_un = call_ok(
        &h_un,
        &mut st_un,
        "remoteOrgWorkflow",
        &json!({
            "operation": "loadPolicyHistoryPage",
            "organizationId": ORG_ID,
            "principalType": "organization",
            "principalId": ORG_ID,
            "pinnedStateHash": fix_un.org.head.state_hash,
        }),
    );
    let org_req = first_http(&start_un).0;
    let after_org = deliver_json(
        &h_un,
        &mut st_un,
        org_req,
        200,
        &parallel::single_version_history_json(&fix_un.org),
    );
    let dir_req = first_http(&after_org).0;
    let unanswered = deliver_json(
        &h_un,
        &mut st_un,
        dir_req,
        503,
        &json!({ "error": "Service unavailable" }),
    );
    assert_eq!(unanswered["lastWorkflowResult"]["ok"], true);
    assert!(
        parallel::invalidated_slices(&unanswered).is_empty(),
        "unanswered 503 fallback must not emit org-policy-history invalidation: {unanswered}"
    );

    // 3. Pre-restore guard: with 3 slots in flight + 2 queued, note_restore prevents pumping.
    let (h_r, mut st_r, _fix_r, _wf_r, _inf_r, other_r) =
        parallel::start_six_group_parallel_fanout(true);
    st_r.note_restore(&h_r);
    let sync_r = st_r.sync.as_mut().unwrap();
    let _ = sync_r.driver.take_matching_http(other_r.unwrap());
    let mut restore_effects = Vec::new();
    assert!(
        sync_r
            .pump_parallel_policy_reads(&h_r, &mut restore_effects)
            .is_none()
    );
    assert!(
        restore_effects.is_empty(),
        "pre-restore workflow must not dispatch queued groups: {restore_effects:?}"
    );

    // 4. Mismatched session user guard: with 3 slots in flight + 2 queued, another user is skipped.
    let (h2, mut st2, _fix2, wf_id2, _inf2, other2) =
        parallel::start_six_group_parallel_fanout(true);
    let sync2 = st2.sync.as_mut().unwrap();
    let _ = sync2.driver.take_matching_http(other2.unwrap());
    sync2
        .parallel_policy_reads
        .get_mut(&wf_id2)
        .unwrap()
        .session_user_id = Some("other-user".to_owned());
    let mut user_effects = Vec::new();
    assert!(
        sync2
            .pump_parallel_policy_reads(&h2, &mut user_effects)
            .is_none()
    );
    assert!(
        user_effects.is_empty(),
        "mismatched-user workflow must not dispatch queued groups: {user_effects:?}"
    );
}
