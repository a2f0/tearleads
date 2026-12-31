//! Parallel foreground group-verification, slot-cap, atomic sibling
//! cancellation, `GetLocalPolicyHistoryPage` RPC, and PR 3 polish tests on
//! [`crate::sync::sync_runtime::WasmSyncRuntime`].

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_core::canonical::StringMap;
use tearleads_engine::admin::policy_mutations::{
    InitialGroupPolicyInput, InitialOrgPolicyInput, PrincipalSigner, build_initial_group_policy,
    build_initial_organization_policy,
};
use tearleads_engine::admin::policy_types::SignedPrincipalPolicyOutput;
use tearleads_engine::sync::document_sync_wire::WriterKeyIdentity;
use tearleads_engine::sync::mutations::{CallerUnwrapKeys, ContainerMutationAuthor};
use tearleads_engine::sync::recipient_checkpoints::RecipientCheckpoints;
use tearleads_proto::engine::v1::{
    EngineOrgServiceHandler, GetLocalPolicyHistoryPageRequest, PolicyHistoryGroupDetailsStatus,
    PolicyHistoryPrincipalType,
};
use zeroize::Zeroizing;

use crate::auth::tests_remote_auth_ops::{call_ok, deliver_json, setup_sync};
use crate::host_bridge::{HostRng, HostStoragePort};
use crate::org::tests_remote_org_mutations::{NOW_ISO, ORG_ID, TestKeys, USER_ID, gen_keys};
use crate::proto_dispatch::EngineDispatchCtx;
use crate::session_state::WasmEngineState;
use crate::sync::commands_sync_creds::{
    SyncAuthorInputCore, SyncInstallCredentialsCoreInput, install_credentials_core,
};
use crate::test_host::NativeCallbackHost;

const ADMINS: &str = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
pub(crate) const MEMBERS: &str = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const G1: &str = "22222222-2222-4222-8222-222222222221";
const G2: &str = "22222222-2222-4222-8222-222222222222";
const G3: &str = "22222222-2222-4222-8222-222222222223";
const G4: &str = "22222222-2222-4222-8222-222222222224";

pub(crate) struct SixGroupOrgFixture {
    pub(crate) org: SignedPrincipalPolicyOutput,
    pub(crate) groups: Vec<SignedPrincipalPolicyOutput>,
}

pub(crate) fn build_six_group_org(
    host: &NativeCallbackHost,
    alice: &TestKeys,
) -> SixGroupOrgFixture {
    alice.verify_as(host, USER_ID);
    let mut storage = HostStoragePort::new(host);
    let checkpoints = RecipientCheckpoints::load_with_identities(&mut storage).unwrap();
    let signer = PrincipalSigner {
        user_id: USER_ID,
        device_id: "root",
        signing_public_key: &alice.verify_key,
        signing_secret_key: &alice.sign_key,
        checkpoints,
    };
    let (projection, target) = alice.group_member(USER_ID, "admin");
    let mut groups = Vec::new();
    for gid in [ADMINS, MEMBERS, G1, G2, G3, G4] {
        let input = InitialGroupPolicyInput {
            group_id: gid,
            payload_ciphertext: "e30=",
            initial_projection: std::slice::from_ref(&projection),
            initial_member_targets: std::slice::from_ref(&target),
            initial_grants: &[],
            external_authority: None,
            signed_at: NOW_ISO,
        };
        groups.push(build_initial_group_policy(&mut HostRng::new(host), &signer, &input).unwrap());
    }
    let heads: Vec<_> = groups.iter().map(|g| g.head.clone()).collect();
    let mut rng = HostRng::new(host);
    let org = build_initial_organization_policy(
        &mut rng,
        &signer,
        &InitialOrgPolicyInput {
            organization_id: ORG_ID,
            admin_group_id: ADMINS,
            member_group_id: MEMBERS,
            group_heads: &heads,
            founder_projection: &projection,
            founder_target: &target,
            signed_at: NOW_ISO,
        },
    )
    .unwrap();
    SixGroupOrgFixture { org, groups }
}

pub(crate) fn single_version_history_json(policy: &SignedPrincipalPolicyOutput) -> Value {
    let req = &policy.request_json;
    let mut state = req["state"].clone();
    state["stateHash"] = json!(policy.head.state_hash);
    json!({
        "currentState": state,
        "currentProjection": req["projection"],
        "currentGrants": req["grants"],
        "previousStates": [],
        "historyPage": { "afterVersion": 0, "nextAfterVersion": null },
    })
}

fn directory_page_json(fixture: &SixGroupOrgFixture) -> Value {
    let org = &fixture.org;
    let group_sources: Vec<Value> = fixture
        .groups
        .iter()
        .map(|g| {
            json!({
                "head": g.head.to_json(),
                "grant": g.head.state_hash,
            })
        })
        .collect();
    json!({
        "organizationId": ORG_ID,
        "stateHash": org.head.state_hash,
        "beforeVersion": 2,
        "nextBeforeVersion": null,
        "evidence": {
            "organization": { "head": org.head.to_json(), "grant": org.head.state_hash },
            "organizationPayloads": [{
                "reference": org.head.to_json(),
                "payload": {
                    "ciphertext": org.request_json["encryptedPayload"]["ciphertext"],
                },
            }],
            "groups": group_sources,
        },
    })
}

pub(crate) fn send_http_effects(status: &Value) -> Vec<(u64, String)> {
    status["effects"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|e| e["type"] == "sendHttp")
        .map(|e| {
            (
                e["requestId"].as_u64().unwrap(),
                e["url"].as_str().unwrap().to_owned(),
            )
        })
        .collect()
}

pub(crate) fn invalidated_slices(status: &Value) -> Vec<String> {
    status["effects"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|e| e["type"] == "invalidateSlices")
        .flat_map(|e| e["sliceKeys"].as_array().into_iter().flatten())
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect()
}

pub(crate) fn install_alice_signer(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    alice: &TestKeys,
) {
    let mut signers = tearleads_engine::sync::WriterKeyMap::new();
    let _ = signers.insert(
        WriterKeyIdentity {
            writer_user_id: USER_ID.to_owned(),
            writer_device_id: "root".to_owned(),
            writer_key_fingerprint: alice.signing_fp.clone(),
        },
        alice.verify_key.clone(),
    );
    let _ = install_credentials_core(
        host,
        state,
        SyncInstallCredentialsCoreInput {
            author: SyncAuthorInputCore::Explicit(ContainerMutationAuthor {
                organization_id: ORG_ID.to_owned(),
                signer_user_id: USER_ID.to_owned(),
                signer_device_id: "dev-1".to_owned(),
                signer_public_key: alice.verify_key.clone(),
                signer_secret_key: Zeroizing::new(alice.sign_key.clone()),
            }),
            caller_keys: CallerUnwrapKeys::default(),
            user_targets: StringMap::new(),
            group_policies: StringMap::new(),
            signer_public_keys: signers,
            known_keks: StringMap::new(),
            runtime_peer_seed: "seed".to_owned(),
        },
    )
    .unwrap();
}

pub(crate) type FanoutSlots = Vec<(u64, String)>;
pub(crate) type FanoutState = (
    NativeCallbackHost,
    WasmEngineState,
    SixGroupOrgFixture,
    u64,
    FanoutSlots,
    Option<u64>,
);

pub(crate) fn start_six_group_parallel_fanout(hold_one_slot: bool) -> FanoutState {
    let (host, mut state) = setup_sync(true);
    let alice = gen_keys(0x91);
    install_alice_signer(&host, &mut state, &alice);
    let fixture = build_six_group_org(&host, &alice);

    // 1. Start foreground loadPolicyHistoryPage.
    let started = call_ok(
        &host,
        &mut state,
        "remoteOrgWorkflow",
        &json!({
            "operation": "loadPolicyHistoryPage",
            "organizationId": ORG_ID,
            "principalType": "organization",
            "principalId": ORG_ID,
            "pinnedStateHash": fixture.org.head.state_hash,
        }),
    );
    let reqs = send_http_effects(&started);
    assert_eq!(reqs.len(), 1);
    let wf_id = started["activeForegroundWorkflowIds"][0].as_u64().unwrap();

    // 2. Deliver org history -> requests directory page and emits narrow org-policy-history signal.
    let after_org = deliver_json(
        &host,
        &mut state,
        reqs[0].0,
        200,
        &single_version_history_json(&fixture.org),
    );
    assert_eq!(
        invalidated_slices(&after_org),
        vec!["org-policy-history".to_owned()]
    );
    let dir_reqs = send_http_effects(&after_org);
    assert_eq!(dir_reqs.len(), 1);
    assert!(dir_reqs[0].1.contains("/policy-history?"));

    // 3. Deliver directory page -> emits org-policy-history signal and dispatches Admins ALONE first.
    let after_dirs = deliver_json(
        &host,
        &mut state,
        dir_reqs[0].0,
        200,
        &directory_page_json(&fixture),
    );
    assert_eq!(
        invalidated_slices(&after_dirs),
        vec!["org-policy-history".to_owned()]
    );
    let admin_reqs = send_http_effects(&after_dirs);
    assert_eq!(admin_reqs.len(), 1);
    assert!(admin_reqs[0].1.contains(&fixture.groups[0].head.state_hash));

    let other_req = hold_one_slot.then(|| {
        let extra = call_ok(
            &host,
            &mut state,
            "remoteOrgWorkflow",
            &json!({
                "operation": "importVerifiedUser",
                "userId": "99999999-9999-4999-8999-999999999999",
                "provenance": "link",
                "useCachedPin": true,
            }),
        );
        send_http_effects(&extra)[0].0
    });

    // 4. Deliver Admins -> fans out up to 4 concurrent group reads (3 if another slot is held).
    let after_admins = deliver_json(
        &host,
        &mut state,
        admin_reqs[0].0,
        200,
        &single_version_history_json(&fixture.groups[0]),
    );
    assert_eq!(
        invalidated_slices(&after_admins),
        vec!["org-policy-history".to_owned()]
    );
    let fanout = send_http_effects(&after_admins);
    let expected_fanout = if hold_one_slot { 3 } else { 4 };
    assert_eq!(fanout.len(), expected_fanout, "{fanout:?}");
    assert_eq!(
        after_admins["activeHttpRequestIds"]
            .as_array()
            .unwrap()
            .len(),
        4
    );
    if !hold_one_slot {
        assert_eq!(after_admins["activeForegroundWorkflowIds"], json!([wf_id]));
    }
    assert_eq!(after_admins["canStartForegroundConcurrent"], false);

    (host, state, fixture, wf_id, fanout, other_req)
}

fn find_group<'a>(fixture: &'a SixGroupOrgFixture, url: &str) -> &'a SignedPrincipalPolicyOutput {
    fixture
        .groups
        .iter()
        .find(|g| url.contains(&g.head.state_hash))
        .unwrap()
}

fn deliver_group(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    fixture: &SixGroupOrgFixture,
    slot: &(u64, String),
) -> Value {
    deliver_json(
        host,
        state,
        slot.0,
        200,
        &single_version_history_json(find_group(fixture, &slot.1)),
    )
}

fn read_local_org_page(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    state_hash: &str,
) -> tearleads_proto::engine::v1::LocalPolicyHistoryPage {
    EngineDispatchCtx { host, state }
        .get_local_policy_history_page(GetLocalPolicyHistoryPageRequest {
            organization_id: ORG_ID.to_owned(),
            principal_type: PolicyHistoryPrincipalType::Organization.into(),
            principal_id: ORG_ID.to_owned(),
            pinned_state_hash: state_hash.to_owned(),
            before_version: None,
        })
        .unwrap()
        .page
        .expect("expected local policy history page")
}

#[test]
fn parallel_org_history_caps_at_four_slots_invalidates_progressively_and_serves_local_warm() {
    let (host, mut state, fixture, _wf_id, mut inflight, _) =
        start_six_group_parallel_fanout(false);

    // Local snapshot while 5 groups are still pending shows directories + Admins Ready + others Pending.
    let mid_local = read_local_org_page(&host, &mut state, &fixture.org.head.state_hash);
    assert!(!mid_local.is_complete);
    let mid_g1 = mid_local.entries[0]
        .group_changes
        .iter()
        .find(|g| g.group_id == G1)
        .unwrap();
    assert_eq!(
        mid_g1.group_details_status,
        i32::from(PolicyHistoryGroupDetailsStatus::Pending)
    );
    assert!(!mid_g1.has_details);

    // Deliver all remaining 5 groups (4 in flight + 1 queued).
    let mut final_status = Value::Null;
    while let Some((req_id, url)) = inflight.pop() {
        let group = find_group(&fixture, &url);
        let status = deliver_json(
            &host,
            &mut state,
            req_id,
            200,
            &single_version_history_json(group),
        );
        assert!(
            status["activeHttpRequestIds"].as_array().unwrap().len() <= 4,
            "never exceed MAX_FOREGROUND_CONCURRENT_HTTP = 4"
        );
        inflight.extend(send_http_effects(&status));
        if status["lastWorkflowResult"].is_null() {
            assert_eq!(
                invalidated_slices(&status),
                vec!["org-policy-history".to_owned()]
            );
        } else {
            final_status = status;
        }
    }
    assert_eq!(final_status["lastWorkflowResult"]["ok"], true);
    assert_eq!(
        invalidated_slices(&final_status),
        vec!["org-policy-history".to_owned()]
    );
    assert_eq!(final_status["activeHttpRequestIds"], json!([]));
    assert_eq!(final_status["activeForegroundWorkflowIds"], json!([]));

    // Local snapshot is now complete and every group is Ready.
    let done_local = read_local_org_page(&host, &mut state, &fixture.org.head.state_hash);
    assert!(done_local.is_complete);
    assert_eq!(done_local.entries[0].group_changes.len(), 6);
    assert!(done_local.entries[0].group_changes.iter().all(|g| {
        g.group_details_status == i32::from(PolicyHistoryGroupDetailsStatus::Ready) && g.has_details
    }));

    // Second remote loadPolicyHistoryPage finishes synchronously with ZERO HTTP!
    let warm = call_ok(
        &host,
        &mut state,
        "remoteOrgWorkflow",
        &json!({
            "operation": "loadPolicyHistoryPage",
            "organizationId": ORG_ID,
            "principalType": "organization",
            "principalId": ORG_ID,
            "pinnedStateHash": fixture.org.head.state_hash,
        }),
    );
    assert_eq!(warm["lastWorkflowResult"]["ok"], true);
    assert_eq!(send_http_effects(&warm), Vec::<(u64, String)>::new());
    assert_eq!(invalidated_slices(&warm), Vec::<String>::new());
}

#[test]
fn parallel_org_history_cancels_all_sibling_slots_atomically_on_refusal_offline_and_logout() {
    // 1. Terminal refusal on 1 of 4 parallel slots clears all sibling slots immediately.
    let (host, mut state, fixture, _wf_id, inflight, _) = start_six_group_parallel_fanout(false);
    let (bad_req, bad_url) = inflight[0].clone();
    let group = find_group(&fixture, &bad_url);
    let mut forged = single_version_history_json(group);
    forged["currentState"]["signature"] = json!("AAAA");
    let refused = deliver_json(&host, &mut state, bad_req, 200, &forged);
    assert_eq!(refused["lastWorkflowResult"]["ok"], false);
    assert_eq!(refused["activeHttpRequestIds"], json!([]));
    assert_eq!(refused["activeForegroundWorkflowIds"], json!([]));
    // Late response for dropped sibling slot is ignored cleanly.
    assert!(
        deliver_group(&host, &mut state, &fixture, &inflight[1])["lastWorkflowResult"].is_null()
    );

    // 2 & 3. Offline suspension and logout each emit exactly ONE cancelled result for 4 slots.
    for is_logout in [false, true] {
        let (h, mut st, _fix, wf_id, _inflight, _) = start_six_group_parallel_fanout(false);
        let res = if is_logout {
            crate::test_host::sync_logout_with_revoke_proto(&h, &mut st, Some(false))
        } else {
            crate::test_host::sync_set_online_proto(&h, &mut st, false)
        };
        assert_eq!(
            res.cancelled_workflow_results.len(),
            1,
            "is_logout={is_logout}: expected 1 cancelled result, got {:?}",
            res.cancelled_workflow_results
        );
        let cancelled_id = match res.cancelled_workflow_results[0].result.as_ref() {
            Some(tearleads_proto::engine::v1::sync_workflow_result::Result::RemoteWorkflow(wf)) => {
                wf.request_id
            }
            other => panic!("expected remote workflow result, got {other:?}"),
        };
        assert_eq!(cancelled_id, Some(wf_id));
        assert_eq!(res.active_http_request_ids.len(), 0);
    }
}

#[test]
fn parallel_org_history_cancels_all_sibling_slots_on_session_refusal_and_restore() {
    // 1. Session refusal (401) on 1 of 4 parallel slots fails the workflow once and drops siblings.
    let (host, mut state, fixture, wf_id, inflight, _) = start_six_group_parallel_fanout(false);
    let refused = deliver_json(
        &host,
        &mut state,
        inflight[0].0,
        401,
        &json!({ "error": "Unauthorized", "code": "invalid_session" }),
    );
    assert_eq!(refused["lastWorkflowResult"]["ok"], false);
    assert_eq!(refused["lastWorkflowResult"]["requestId"], wf_id);
    assert_eq!(refused["activeHttpRequestIds"], json!([]));
    assert_eq!(refused["activeForegroundWorkflowIds"], json!([]));
    assert!(
        deliver_group(&host, &mut state, &fixture, &inflight[1])["lastWorkflowResult"].is_null()
    );

    // 2. Backup restore while 4 parallel slots are in flight emits 1 replay_diverged + drops siblings.
    let (h2, mut st2, fix2, wf_id2, inflight2, _) = start_six_group_parallel_fanout(false);
    st2.note_restore(&h2);
    let restored = deliver_group(&h2, &mut st2, &fix2, &inflight2[0]);
    assert_eq!(restored["lastWorkflowResult"]["ok"], false);
    assert_eq!(restored["lastWorkflowResult"]["requestId"], wf_id2);
    assert_eq!(
        restored["lastWorkflowResult"]["errorCode"],
        "replay_diverged"
    );
    let active_after_restore = restored["activeHttpRequestIds"].as_array().unwrap();
    for (req_id, _) in &inflight2 {
        assert!(
            !active_after_restore.contains(&json!(req_id)),
            "stale sibling slot {req_id} must be dropped on restore: {active_after_restore:?}"
        );
    }
    assert_eq!(restored["activeForegroundWorkflowIds"], json!([]));
    assert!(deliver_group(&h2, &mut st2, &fix2, &inflight2[1])["lastWorkflowResult"].is_null());
}
