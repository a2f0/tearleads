//! A concurrent workflow of several requests, while other work changes the local
//! rows between them.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::PortError;
use tearleads_client::repos::RepoError;
use tearleads_client::repos::checkpoints::advance_principal_policy_checkpoint;
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_engine::admin::policy_mutations::compute_authored_policy_head;
use tearleads_engine::sync::SyncError;

use crate::commands_answered_workflow::{AnsweredFailure, attempts_for, may_start_over};
use crate::host_bridge::HostStoragePort;
use crate::remote_tape::RecordedHttpStep;
use crate::test_host::NativeCallbackHost;
use crate::tests_http_slot_races::{identity_answer, import_user};
use crate::tests_http_slots::{Sync, sends_http};
use crate::tests_remote_auth_ops::first_http;
use crate::tests_remote_org_groups::{
    GroupFixture, MEMBER_GRP, ORG_ID, build_fixture, cache_policy,
};

/// Checks whether the Members group vouches for `u-bob`. The check reads their
/// identity, then the group's policy, then more.
fn check_bob(sync: &mut Sync, fx: &GroupFixture) -> u64 {
    let started = sync.call(
        "remoteOrgWorkflow",
        &json!({
            "operation": "verifyRosterRecipient",
            "organizationId": ORG_ID,
            "userId": "u-bob",
            "membersGroupId": MEMBER_GRP,
            "signers": [{
                "userId": "u-1",
                "publicKeyBase64": encode_canonical_base64(&fx.alice.verify_key),
            }],
        }),
    );
    let (request, _, url, _) = first_http(&started);
    assert!(url.ends_with("/auth/user-identity/u-bob"), "{url}");
    request
}

/// Stores the organization's policy as the newest one that the device verified.
pub(crate) fn hold_directory(host: &NativeCallbackHost, directory: &Value) {
    cache_policy(host, directory);
    let head = compute_authored_policy_head(directory).unwrap();
    let _ = advance_principal_policy_checkpoint(
        &mut HostStoragePort::new(host),
        "organization",
        ORG_ID,
        ORG_ID,
        i64::try_from(head.version).unwrap(),
        &head.state_hash,
        "2026-04-02T00:00:00.000Z",
    )
    .unwrap();
}

pub(crate) fn members_answer(fx: &GroupFixture) -> Value {
    let request = &fx.members.request_json;
    let mut state = request["state"].clone();
    state["stateHash"] = json!(fx.members.head.state_hash);
    json!({
        "currentState": state,
        "currentProjection": request["projection"],
        "currentGrants": request["grants"],
        "currentPayload": {
            "principalType": "group",
            "principalId": MEMBER_GRP,
            "stateHash": fx.members.head.state_hash,
            "ciphertext": request["encryptedPayload"]["ciphertext"],
            "ciphertextHash": request["encryptedPayload"]["ciphertextHash"],
        },
        "currentMemberEnvelopes": {
            "principalType": "group",
            "principalId": MEMBER_GRP,
            "epoch": 1,
            "stateHash": fx.members.head.state_hash,
            "envelopes": request["memberEnvelopes"],
        },
        "previousStates": [],
        "historyPage": { "afterVersion": 0, "nextAfterVersion": Value::Null },
    })
}

/// Returns the request that `status` sends, which must read the group's policy.
fn asks_members_policy(status: &Value) -> u64 {
    let (request, _, url, _) = first_http(status);
    assert!(
        url.contains(&format!("/principals/group/{MEMBER_GRP}/policy")),
        "{url}"
    );
    request
}

fn fixture() -> (Sync, GroupFixture) {
    let (sync, _) = Sync::with_background_request();
    let fx = build_fixture(&sync.host);
    hold_directory(&sync.host, &fx.directory);
    (sync, fx)
}

fn incidents(sync: &Sync) -> usize {
    list_security_incidents(&mut HostStoragePort::new(&sync.host), 10)
        .unwrap()
        .len()
}

#[test]
fn a_row_that_appears_between_two_requests_does_not_stop_the_workflow() {
    let (mut sync, fx) = fixture();
    let check = check_bob(&mut sync, &fx);
    let (bob, _) = identity_answer("u-bob", 0x31);
    let policy = asks_members_policy(&sync.deliver(check, 200, &bob));

    // Another read pins the same user, so the check finds locally what it had
    // asked for, and its first answer is no longer the one it needs first.
    let other = first_http(&sync.call("remoteOrgWorkflow", &import_user("u-bob"))).0;
    let imported = sync.deliver(other, 200, &bob);
    assert_eq!(imported["lastWorkflowResult"]["ok"], true);

    let done = sync.deliver(policy, 200, &members_answer(&fx));
    let result = &done["lastWorkflowResult"];
    assert_eq!(result["requestId"], json!(check), "{done}");
    assert_eq!(result["ok"], true, "{done}");
    // The pin now vouches for the user by itself.
    assert_eq!(result["data"]["status"], "verified");
}

#[test]
fn an_answer_older_than_another_operations_checkpoint_is_asked_for_again() {
    for (moves_later, refused_at) in [(true, 2), (false, 1)] {
        let (mut sync, fx) = fixture();
        let advance = |sync: &Sync| {
            advance_principal_policy_checkpoint(
                &mut HostStoragePort::new(&sync.host),
                "group",
                MEMBER_GRP,
                ORG_ID,
                2,
                &"3".repeat(64),
                "2026-04-02T00:00:00.000Z",
            )
            .unwrap();
        };
        if !moves_later {
            advance(&sync);
        }
        let (bob, _) = identity_answer("u-bob", 0x31);
        let check = check_bob(&mut sync, &fx);
        let mut policy = asks_members_policy(&sync.deliver(check, 200, &bob));
        if moves_later {
            advance(&sync);
            let other = first_http(&sync.call("remoteOrgWorkflow", &import_user("u-eve"))).0;
            let (eve, _) = identity_answer("u-eve", 0x32);
            sync.deliver(other, 200, &eve);
        }
        for attempt in 1..=refused_at {
            let status = sync.deliver(policy, 200, &members_answer(&fx));
            if attempt < refused_at {
                // Starts over from the first request, without a verdict yet.
                let (request, _, url, _) = first_http(&status);
                assert!(url.ends_with("/auth/user-identity/u-bob"), "{url}");
                assert_eq!(incidents(&sync), 0);
                policy = asks_members_policy(&sync.deliver(request, 200, &bob));
                continue;
            }
            assert!(!sends_http(&status), "{status}");
            let result = &status["lastWorkflowResult"];
            assert_eq!(result["requestId"], json!(check));
            assert_eq!(result["data"]["status"], "refused", "{status}");
            assert_eq!(incidents(&sync), 1);
        }
    }
}

#[test]
fn a_server_that_is_still_preparing_is_asked_again() {
    let (mut sync, fx) = fixture();
    let check = check_bob(&mut sync, &fx);
    let pending = json!({ "code": "principal_history_preparation_pending", "committed": false });
    let mut status = sync.deliver(check, 202, &pending);
    let mut attempts = 1;
    while sends_http(&status) {
        let (request, _, url, _) = first_http(&status);
        assert!(url.ends_with("/auth/user-identity/u-bob"), "{url}");
        attempts += 1;
        status = sync.deliver(request, 202, &pending);
    }
    assert_eq!(attempts, 8, "gives up in the end");
    assert_eq!(status["lastWorkflowResult"]["requestId"], json!(check));
    assert_eq!(status["lastWorkflowResult"]["ok"], false, "{status}");
}

#[test]
fn a_workflow_never_answers_another_users_session() {
    let (mut sync, _) = Sync::with_background_request();
    let listed = sync.call(
        "remoteAuthWorkflow",
        &json!({ "operation": "listSessions" }),
    );
    let engine = &mut sync.state.sync.as_mut().unwrap().engine;
    let mut other = engine.session().unwrap().clone();
    other.user_id = "u-2".to_owned();
    engine.replace_session_snapshot(Some(other));
    let settled = sync.deliver(first_http(&listed).0, 200, &json!({ "sessions": [] }));
    let result = &settled["lastWorkflowResult"];
    assert_eq!(result["ok"], false, "{settled}");
    assert!(result["error"].as_str().unwrap().contains("user changed"));
}

#[test]
fn only_a_server_that_says_it_is_preparing_is_asked_again() {
    let (mut sync, fx) = fixture();
    let check = check_bob(&mut sync, &fx);
    let unexpected = sync.deliver(check, 202, &json!({ "status": "accepted" }));
    assert!(!sends_http(&unexpected), "{unexpected}");
    assert_eq!(unexpected["lastWorkflowResult"]["ok"], false);

    // A request that changes the server is never repeated, whatever it answers.
    let pairing = sync.call(
        "remoteAuthWorkflow",
        &json!({ "operation": "startDevicePairing", "claimToken": "claim-pairing-0123456789" }),
    );
    let pending = json!({ "code": "principal_history_preparation_pending", "committed": false });
    let answered = sync.deliver(first_http(&pairing).0, 202, &pending);
    assert!(!sends_http(&answered), "{answered}");
    assert_eq!(answered["lastWorkflowResult"]["ok"], false);
}

#[test]
fn a_workflow_that_changed_the_server_never_starts_over() {
    let answer = |mutating| RecordedHttpStep {
        request_digest: [0; 32],
        mutating,
        response: Err(PortError::Network("offline".to_owned())),
        answered_at_ms: 0,
    };
    assert!(may_start_over(&[]));
    assert!(may_start_over(&[answer(false), answer(false)]));
    assert!(!may_start_over(&[answer(false), answer(true)]));
}

/// Whatever the run wrote is taken back, so its incident is written after that.
#[test]
fn a_false_group_outlives_the_run_that_found_it() {
    let false_group = || {
        SyncError::Repo(RepoError::FalseGroupPolicy {
            organization_id: ORG_ID.to_owned(),
            group_id: MEMBER_GRP.to_owned(),
        })
    };
    let kept = AnsweredFailure::of(false_group(), false);
    assert!(matches!(kept, Some(AnsweredFailure::Incident(_))));
    // Another operation explains the refusal, and the run starts over.
    let overtaken = AnsweredFailure::of(false_group(), true);
    assert!(matches!(overtaken, Some(AnsweredFailure::Overtaken)));
    assert!(AnsweredFailure::of(SyncError::protocol("not what was asked for"), false).is_none());
}

#[test]
fn each_request_has_its_own_count_of_preparation_attempts() {
    assert_eq!(attempts_for([1; 32], [1; 32], 7), 7);
    assert_eq!(attempts_for([1; 32], [2; 32], 7), 1);
}
