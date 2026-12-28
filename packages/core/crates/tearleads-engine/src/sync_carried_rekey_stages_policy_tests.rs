//! Unit tests for `run_staged_policy_commit` (`carried_rekey_stages_policy`).
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

use serde_json::{Value, json};
use tearleads_client::ports::{HttpMethod, HttpPort};

use crate::sync::SyncError;
use crate::sync::http::SyncHttpClient;
use crate::sync::mutations::carried_rekey_stages::CarriedRekeyStageConflict;
use crate::sync::mutations::carried_rekey_stages_policy::{
    PolicyStageDriver, StagedPolicySubmitOutcome, run_staged_policy_commit,
};
use crate::sync_container_test_helpers::{DynamicMockHttp, authed_mock_client};
use crate::sync_transport_tests::json_resp;
use crate::test_support::FixedClock;

#[derive(Debug, PartialEq, Eq)]
enum FakeOutcome {
    Committed(String),
    Unknown,
    Refused(&'static str),
}

enum SubmitAction {
    Commit,
    Unknown,
    Refuse(&'static str, Option<CarriedRekeyStageConflict>),
}

struct FakePolicyDriver<'c, H: HttpPort + ?Sized> {
    client: SyncHttpClient<'c, H, FixedClock>,
    actions: std::collections::VecDeque<SubmitAction>,
    entries: BTreeMap<String, Value>,
    resign_result: Option<Vec<String>>,
    resigned_calls: Vec<Vec<String>>,
}

impl<'c, H: HttpPort + ?Sized + 'c> PolicyStageDriver<'c> for FakePolicyDriver<'c, H> {
    type Http = H;
    type Clock = FixedClock;
    type Outcome = FakeOutcome;

    fn sync_client_mut(&mut self) -> &mut SyncHttpClient<'c, H, FixedClock> {
        &mut self.client
    }

    fn resign_stale(
        &mut self,
        stale_ids: &[String],
    ) -> Result<Option<Vec<(String, Value)>>, SyncError> {
        self.resigned_calls.push(stale_ids.to_vec());
        let Some(ref targets) = self.resign_result else {
            return Ok(None);
        };
        let mut out = Vec::new();
        for cid in targets {
            let next = json!({ "cid": cid, "resigned": true });
            let _ = self.entries.insert(cid.clone(), next.clone());
            out.push((cid.clone(), next));
        }
        Ok(Some(out))
    }

    fn collect_missing(&self, missing_ids: &[String]) -> Option<Vec<(String, Value)>> {
        let mut out = Vec::new();
        for cid in missing_ids {
            out.push((cid.clone(), self.entries.get(cid)?.clone()));
        }
        Some(out)
    }

    fn submit(
        &mut self,
        stage_id: &str,
        _inline_requests: &[Value],
    ) -> Result<StagedPolicySubmitOutcome<FakeOutcome>, SyncError> {
        match self.actions.pop_front().unwrap() {
            SubmitAction::Commit => Ok(StagedPolicySubmitOutcome::Committed(
                FakeOutcome::Committed(stage_id.to_owned()),
            )),
            SubmitAction::Unknown => Ok(StagedPolicySubmitOutcome::OutcomeUnknown(
                FakeOutcome::Unknown,
            )),
            SubmitAction::Refuse(label, conflict) => {
                Ok(StagedPolicySubmitOutcome::InitialRefusal {
                    outcome: FakeOutcome::Refused(label),
                    conflict,
                    skip_abandon: label == "unauthorized",
                })
            }
        }
    }
}

#[derive(Default)]
struct StageServerLog {
    uploaded_batches: Vec<Vec<String>>,
    deleted_stages: Vec<String>,
}

fn make_stage_http(log: Arc<Mutex<StageServerLog>>) -> impl HttpPort {
    DynamicMockHttp::new(move |req| {
        let body: Value = if req.body.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&req.body).unwrap()
        };
        if req.method == HttpMethod::Post && req.url.ends_with("/containers/carried-rekey-stages") {
            assert_eq!(body["targetKind"], "principal_policy");
            assert_eq!(body["targetPrincipalId"], "grp-1");
            return json_resp(
                201,
                &json!({
                    "stageId": "stage-pol-1",
                    "expectedContainerIds": ["ctr-a", "ctr-b"],
                    "stagedContainerIds": [],
                    "missingContainerIds": ["ctr-a", "ctr-b"],
                    "staleContainerIds": [],
                    "expiresAt": "2026-12-28T20:15:00.000Z"
                }),
            );
        }
        if req.method == HttpMethod::Put && req.url.ends_with("/stage-pol-1/chunks") {
            let ids: Vec<String> = body["entries"]
                .as_array()
                .unwrap()
                .iter()
                .map(|e| e["containerId"].as_str().unwrap().to_owned())
                .collect();
            log.lock().unwrap().uploaded_batches.push(ids);
            return json_resp(
                200,
                &json!({
                    "stageId": "stage-pol-1",
                    "expectedContainerIds": ["ctr-a", "ctr-b"],
                    "stagedContainerIds": ["ctr-a", "ctr-b"],
                    "missingContainerIds": [],
                    "staleContainerIds": [],
                    "expiresAt": "2026-12-28T20:15:00.000Z"
                }),
            );
        }
        if req.method == HttpMethod::Delete && req.url.ends_with("/stage-pol-1") {
            log.lock()
                .unwrap()
                .deleted_stages
                .push("stage-pol-1".to_owned());
            return json_resp(204, &Value::Null);
        }
        panic!("unexpected request: {:?} {}", req.method, req.url);
    })
}

fn run_fake(
    actions: Vec<SubmitAction>,
    resign_result: Option<Vec<String>>,
) -> (
    Result<FakeOutcome, SyncError>,
    StageServerLog,
    Vec<Vec<String>>,
) {
    let log = Arc::new(Mutex::new(StageServerLog::default()));
    let mut http = make_stage_http(Arc::clone(&log));
    let clock = FixedClock(1_000);
    let carried = vec![
        ("ctr-a".to_owned(), json!({ "cid": "ctr-a" })),
        ("ctr-b".to_owned(), json!({ "cid": "ctr-b" })),
    ];
    let mut driver = FakePolicyDriver {
        client: authed_mock_client(&mut http, &clock),
        actions: actions.into(),
        entries: carried.iter().cloned().collect(),
        resign_result,
        resigned_calls: Vec::new(),
    };
    let res = run_staged_policy_commit(
        &mut driver,
        "org-1",
        "grp-1",
        &[json!({ "d": 1 })],
        &carried,
    );
    let snapshot = std::mem::take(&mut *log.lock().unwrap());
    (res, snapshot, driver.resigned_calls)
}

#[test]
fn run_staged_policy_commit_handles_commit_incomplete_stale_refusal_and_outcome_unknown() {
    // 1. Happy commit: 0 DELETEs.
    let (ok, log, _) = run_fake(vec![SubmitAction::Commit], None);
    assert_eq!(
        ok.unwrap(),
        FakeOutcome::Committed("stage-pol-1".to_owned())
    );
    assert_eq!(log.deleted_stages, Vec::<String>::new());

    // 2. Incomplete -> Stale -> Commit: re-uploads missing, re-signs stale, 0 DELETEs.
    let (ok, log, resigned) = run_fake(
        vec![
            SubmitAction::Refuse(
                "incomplete",
                Some(CarriedRekeyStageConflict::Incomplete {
                    missing_container_ids: vec!["ctr-b".to_owned()],
                }),
            ),
            SubmitAction::Refuse(
                "stale",
                Some(CarriedRekeyStageConflict::Stale {
                    stale_container_ids: vec!["ctr-a".to_owned()],
                }),
            ),
            SubmitAction::Commit,
        ],
        Some(vec!["ctr-a".to_owned(), "ctr-b".to_owned()]),
    );
    assert_eq!(
        ok.unwrap(),
        FakeOutcome::Committed("stage-pol-1".to_owned())
    );
    assert_eq!(log.deleted_stages, Vec::<String>::new());
    assert_eq!(resigned, vec![vec!["ctr-a".to_owned()]]);
    assert_eq!(
        log.uploaded_batches,
        vec![
            vec!["ctr-a".to_owned(), "ctr-b".to_owned()],
            vec!["ctr-b".to_owned()],
            vec!["ctr-a".to_owned(), "ctr-b".to_owned()],
        ]
    );

    // 3. Definite InitialRefusal -> exactly one DELETE abandon; terminal auth skips DELETE.
    let (refused, log, _) = run_fake(vec![SubmitAction::Refuse("policy-conflict", None)], None);
    assert_eq!(refused.unwrap(), FakeOutcome::Refused("policy-conflict"));
    assert_eq!(log.deleted_stages, vec!["stage-pol-1"]);
    let (unauth, log, _) = run_fake(vec![SubmitAction::Refuse("unauthorized", None)], None);
    assert_eq!(unauth.unwrap(), FakeOutcome::Refused("unauthorized"));
    assert_eq!(log.deleted_stages, Vec::<String>::new());

    // 4. OutcomeUnknown -> zero DELETEs so journal replay can recover.
    let (unknown, log, _) = run_fake(vec![SubmitAction::Unknown], None);
    assert_eq!(unknown.unwrap(), FakeOutcome::Unknown);
    assert_eq!(log.deleted_stages, Vec::<String>::new());

    // 5. Inline child invalidated during stale re-sign (Ok(None)) -> one DELETE + retryable 409.
    let (err, log, _) = run_fake(
        vec![SubmitAction::Refuse(
            "stale",
            Some(CarriedRekeyStageConflict::Stale {
                stale_container_ids: vec!["ctr-a".to_owned()],
            }),
        )],
        None,
    );
    let err = err.unwrap_err();
    assert!(
        err.is_conflict_with_code(crate::sync::mutations::CODE_CARRIED_REKEY_STAGE_STALE),
        "expected retryable 409 carried_rekey_stage_stale, got {err:?}"
    );
    assert_eq!(log.deleted_stages, vec!["stage-pol-1"]);
}
