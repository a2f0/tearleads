//! Integration tests exercising `PersonalPolicyStageDriver` inside
//! `submit_with_carried_rekeys` (commit, definite refusal abandon, and
//! `OutcomeUnknown` stage preservation).
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::ports::HttpResponse;

use self::fixture::{Asked, STAGE_ID, Submitted, carry_folder, plan_folder, submit_staged};
use super::super::personal_org_rotation_remat::RekeyPlanState;
use crate::sync::mutations::{
    CODE_CARRIED_REKEY_STAGE_NOT_FOUND, CODE_CARRIED_REKEY_STAGE_STALE,
    MAX_ROTATION_CONTAINER_REKEYS, is_retryable_stage_conflict, is_stage_overtaken_conflict,
};
use crate::sync::tests::sync_container_test_helpers::status_resp;

/// Rotates with one folder that the group has access to, and one more below it than fits a
/// request. The server answers what is `asked` with `answer`.
fn submit_257(asked: Asked, answer: Option<HttpResponse>) -> Submitted {
    submit_staged(11, |_| {
        let mut state = RekeyPlanState::default();
        plan_folder(&mut state, &["ctr-direct"]);
        for i in 0..=MAX_ROTATION_CONTAINER_REKEYS {
            carry_folder(&mut state, "ctr-direct", format!("ctr-carried-{i:03}"));
        }
        let answer = move |now: Asked, _: &_| answer.clone().filter(|_| now == asked);
        (state, answer)
    })
}

#[test]
fn personal_policy_stage_driver_commits_abandons_on_refusal_and_preserves_on_outcome_unknown() {
    let done = submit_257(Asked::Commit, None);
    assert!(done.result.is_ok(), "{:?}", done.result);
    let sizes: Vec<usize> = done.trace.uploads.iter().map(Vec::len).collect();
    assert_eq!(sizes, [64, 64, 64, 64, 1]);
    let [commit] = done.trace.commits.as_slice() else {
        panic!("expected one commit");
    };
    assert_eq!(commit["carriedRekeyStageId"], STAGE_ID);
    assert_eq!(commit["containerMutations"].as_array().unwrap().len(), 1);
    assert_eq!(done.trace.abandoned, 0);
    let [(request, _)] = done.effects.committed_requests.as_slice() else {
        panic!("expected one committed request");
    };
    assert_eq!(&request["groupPolicy"], commit);

    let conflict = json!({ "code": "principal_policy_conflict", "error": "conflict" });
    let refused = submit_257(Asked::Commit, Some(status_resp(409, &conflict)));
    assert!(refused.result.is_err());
    assert_eq!(refused.trace.abandoned, 1);
    assert_eq!(refused.effects.committed_requests, []);

    // Only the folders of the stage can be stale in it.
    let strange = json!({
        "code": CODE_CARRIED_REKEY_STAGE_STALE,
        "error": "stale",
        "staleContainerIds": ["ctr-direct"]
    });
    let strange = submit_257(Asked::Commit, Some(status_resp(409, &strange)));
    let err = strange.result.unwrap_err().to_string();
    assert!(
        err.contains("unexpected stale containerId ctr-direct"),
        "{err}"
    );
    assert_eq!(strange.trace.commits.len(), 1);
    assert_eq!(strange.trace.abandoned, 1);

    let broken = Some(status_resp(500, &json!({ "error": "server error" })));
    let unknown = submit_257(Asked::Commit, broken.clone());
    assert!(unknown.result.is_err());
    assert_eq!(
        unknown.trace.abandoned, 0,
        "OutcomeUnknown must leave the stage alive for journal replay"
    );

    let not_uploaded = submit_257(Asked::Upload, broken);
    assert!(not_uploaded.result.is_err());
    assert_eq!(
        not_uploaded.trace.abandoned, 1,
        "chunk 500 failure must still abandon the stage"
    );

    let swept = json!({ "code": CODE_CARRIED_REKEY_STAGE_NOT_FOUND, "error": "stage swept" });
    let swept = submit_257(Asked::Upload, Some(status_resp(404, &swept)));
    let err = swept.result.unwrap_err();
    assert!(is_stage_overtaken_conflict(&err));
    assert!(is_retryable_stage_conflict(&err));
}

#[path = "personal_org_rotation_staged_fixture.rs"]
mod fixture;

#[path = "personal_org_rotation_staged_resign_tests.rs"]
mod resign_tests;
