//! Tests for resumable [`crate::sync::steps::repair::step_repair_recite::ReciteDescendantsStep`]
//! wiring inside [`crate::sync::steps::repair::step_repair::RepairDocumentAncestorsStep`].

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::too_many_lines
)]

use std::cell::RefCell;

use serde_json::{Value, json};
use tearleads_client::ports::{HttpPort, HttpRequest, HttpResponse, PortError};
use tearleads_client::repos::checkpoints::get_access_manifest_checkpoint;
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_core::canonical::StringSet;

use crate::blobs::PureRustBulkCrypto;
use crate::editing::move_container as queue_move_container;
use crate::sync::tests::sync_container_query_helpers::encode_container_query_response;
use crate::sync::tests::sync_container_stale_projection_helpers::{NOW, folder_in};
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, SplitMixRng, authed_mock_client, status_resp,
};
use crate::sync::tests::sync_transport_tests::json_resp;
use crate::test_support::{FixedClock, TestRng};

use crate::sync::SyncError;
use crate::sync::mutations::{
    MAX_RECITES_PER_PASS, derive_container_manifest_from_state, rebase_container_writer_projection,
};
use crate::sync::proj::projections_wire::HeldProjectionCitations;
use crate::sync::steps::repair::step_recipient_refresh::MutationPorts;
use crate::sync::steps::repair::step_repair::{
    AfterRecite, RepairDocumentAncestorsStep, RepairPhase,
};
use crate::sync::steps::repair::step_repair_recite::ReciteDescendantsStep;
use crate::sync::steps::step_http::run_step_machine_blocking;
use crate::sync::trust::people_with_newer_keys::{
    RESERVED_WORKFLOW_STEPS_AFTER_REPAIR, SpentOnKeys,
};
use crate::sync::trust::recite_test_fixtures::{
    BudgetedHttp, StaleTreeFixture, assert_denied_leaf_recited_sib,
    handle_leaf_rekey_error_tree_http, handle_tree_http, leaf_bundle, recite_ack_for,
    seed_pinned_projection,
};

fn run_step_with_http<H: HttpPort>(
    fx: &mut StaleTreeFixture,
    exec: &mut crate::sync::runner::executor::DefaultSyncLaneExecutor,
    http: &mut H,
    step: &mut RepairDocumentAncestorsStep,
) -> Result<Value, SyncError> {
    let clock = FixedClock(5_000);
    let mut client = authed_mock_client(http, &clock);
    let (mut rng, mut held, mut warmed) = (
        SplitMixRng(0x57EF),
        HeldProjectionCitations::default(),
        StringSet::new(),
    );
    run_step_machine_blocking(
        exec,
        &mut crate::sync::transport::lane_ports::SyncLanePorts::new(
            &mut fx.world.db,
            &mut client,
            &PureRustBulkCrypto,
            &mut rng,
            &mut held,
        ),
        NOW,
        |deps, incoming| step.step(deps, incoming, &mut warmed),
    )
}

#[test]
fn step_repair_recites_pinned_descendants_and_charges_spent_budget() {
    for skip_leaf_subtree in [false, true] {
        let mut fx = StaleTreeFixture::new();
        let mut exec = fx.alice_lane();
        exec.prime_verified_container_projection("ctr-sib".to_owned(), fx.sib.clone());
        let state = fx.state_cell();
        let mut http = DynamicMockHttp::new(|req| handle_tree_http(&state, false, req));
        let mut step = if skip_leaf_subtree {
            RepairDocumentAncestorsStep::of_unread_folder("ctr-leaf".to_owned())
                .skip_recite_subtree("ctr-leaf".to_owned())
        } else {
            RepairDocumentAncestorsStep::of_folder("ctr-leaf".to_owned(), fx.leaf_stale.clone())
        };
        let spent_before_recite = RefCell::new(None::<SpentOnKeys>);
        let clock = FixedClock(5_000);
        let mut client = authed_mock_client(&mut http, &clock);
        let (mut rng, mut held, mut warmed) = (
            SplitMixRng(0x57EF),
            HeldProjectionCitations::default(),
            StringSet::new(),
        );
        let _ = run_step_machine_blocking(
            &mut exec,
            &mut crate::sync::transport::lane_ports::SyncLanePorts::new(
                &mut fx.world.db,
                &mut client,
                &PureRustBulkCrypto,
                &mut rng,
                &mut held,
            ),
            NOW,
            |deps, incoming| {
                if spent_before_recite.borrow().is_none()
                    && matches!(step.phase, RepairPhase::ReciteDescendants { .. })
                {
                    *spent_before_recite.borrow_mut() = Some(step.spent);
                }
                step.step(deps, incoming, &mut warmed)
            },
        )
        .unwrap();

        let log = state.into_inner().4;
        if skip_leaf_subtree {
            assert_eq!(log, ["rekey:ctr-child", "rekey:ctr-leaf", "recite:ctr-sib"]);
        } else {
            assert_eq!(
                log,
                [
                    "rekey:ctr-child",
                    "rekey:ctr-leaf",
                    "recite:ctr-sib",
                    "recite:ctr-sub",
                ]
            );
            let sibling_cp =
                get_access_manifest_checkpoint(&mut fx.world.db, "container", "org-1", "ctr-sib")
                    .unwrap()
                    .unwrap();
            let child_cp =
                get_access_manifest_checkpoint(&mut fx.world.db, "container", "org-1", "ctr-sub")
                    .unwrap()
                    .unwrap();
            assert_eq!((sibling_cp.epoch, child_cp.epoch), (2, 2));
            assert!(
                exec.cached_verified_container_projection("ctr-sib")
                    .is_none()
            );
            // Recite requests must charge SpentOnKeys (1 request already counted before
            // entering the second ReciteDescendants step, plus 1 more -> 2 total).
            let before_left = spent_before_recite.into_inner().unwrap().left_for_recites();
            assert_eq!(step.spent.left_for_recites(), before_left - 1);
        }
    }

    // Starting near MAX_REQUESTS_FOR_KEYS (50) caps recites so headroom remains for caller.
    let mut fx = StaleTreeFixture::new();
    let mut exec = fx.alice_lane();
    let state = fx.state_cell();
    let mut http = DynamicMockHttp::new(|req| handle_tree_http(&state, false, req));
    let mut step =
        RepairDocumentAncestorsStep::of_folder("ctr-leaf".to_owned(), fx.leaf_stale.clone());
    // Repair itself takes 5 requests (fetch mid, rekey mid, refetch leaf, rekey leaf, refetch leaf).
    step.spent = SpentOnKeys::default().with_at_least_requests(44);
    let _ = run_step_with_http(&mut fx, &mut exec, &mut http, &mut step).unwrap();
    assert_eq!(
        state.into_inner().4,
        ["rekey:ctr-child", "rekey:ctr-leaf", "recite:ctr-sib"]
    );
    assert_eq!(step.spent.left_for_recites(), 0);
}

#[test]
fn step_repair_isolates_forged_recite_ack_and_records_incident() {
    let mut fx = StaleTreeFixture::new();
    let mut exec = fx.alice_lane();
    let state = fx.state_cell();
    let mut http = DynamicMockHttp::new(|req| handle_tree_http(&state, true, req));
    let mut step =
        RepairDocumentAncestorsStep::of_folder("ctr-leaf".to_owned(), fx.leaf_stale.clone());
    let _ = run_step_with_http(&mut fx, &mut exec, &mut http, &mut step).unwrap();
    assert_eq!(
        state.into_inner().4,
        ["rekey:ctr-child", "rekey:ctr-leaf", "recite:ctr-sib"]
    );
    let cp = get_access_manifest_checkpoint(&mut fx.world.db, "container", "org-1", "ctr-sib")
        .unwrap()
        .unwrap();
    assert_eq!(cp.epoch, 1, "forged recite must not advance checkpoint");
    let incidents = list_security_incidents(&mut fx.world.db, 10).unwrap();
    assert!(
        incidents
            .iter()
            .any(|i| i.operation == "container.recite" && i.code == "hash_mismatch"),
        "expected container.recite hash_mismatch incident: {incidents:?}"
    );
}

enum ReciteFault {
    Status(u16, &'static str),
    Network,
}

struct FaultHttp<F: FnMut(&HttpRequest) -> Result<HttpResponse, PortError>> {
    handler: F,
}

impl<F: FnMut(&HttpRequest) -> Result<HttpResponse, PortError>> HttpPort for FaultHttp<F> {
    fn send(&mut self, request: &HttpRequest) -> Result<HttpResponse, PortError> {
        (self.handler)(request)
    }
}

#[test]
fn step_repair_recite_handles_403_continue_and_transient_drop_batch() {
    for (fault, expect_sub) in [
        (ReciteFault::Status(403, "forbidden"), true),
        (ReciteFault::Status(401, "unauthorized"), false),
        (ReciteFault::Status(402, "payment_required"), false),
        (ReciteFault::Status(408, "timeout"), false),
        (ReciteFault::Status(429, "rate_limited"), false),
        (ReciteFault::Status(500, "internal"), false),
        (ReciteFault::Network, false),
    ] {
        let mut fx = StaleTreeFixture::new();
        let mut exec = fx.alice_lane();
        let state = fx.state_cell();
        let mut http = FaultHttp {
            handler: |req: &HttpRequest| {
                if req.url.ends_with("/containers/ctr-sib/recite") {
                    state.borrow_mut().4.push("fault:ctr-sib".to_owned());
                    return match fault {
                        ReciteFault::Status(code, name) => Ok(status_resp(
                            code,
                            &json!({ "error": "refused", "code": name }),
                        )),
                        ReciteFault::Network => Err(PortError::Network("offline".to_owned())),
                    };
                }
                Ok(handle_tree_http(&state, false, req))
            },
        };
        let mut step =
            RepairDocumentAncestorsStep::of_folder("ctr-leaf".to_owned(), fx.leaf_stale.clone());
        let _ = run_step_with_http(&mut fx, &mut exec, &mut http, &mut step).unwrap();
        let expected: Vec<&str> = if expect_sub {
            vec![
                "rekey:ctr-child",
                "rekey:ctr-leaf",
                "fault:ctr-sib",
                "recite:ctr-sub",
            ]
        } else {
            vec!["rekey:ctr-child", "rekey:ctr-leaf", "fault:ctr-sib"]
        };
        assert_eq!(state.into_inner().4, expected);
        assert!(
            list_security_incidents(&mut fx.world.db, 10)
                .unwrap()
                .is_empty(),
            "HTTP/network recite refusals must not record security incidents"
        );
    }
}

#[test]
fn step_repair_recite_respects_eight_attempt_cap() {
    let mut fx = StaleTreeFixture::new();
    let mut extra_leaves = std::collections::BTreeMap::new();
    for i in 0..10_u8 {
        let cid = format!("ctr-s{i:02}");
        let orig = folder_in(
            &mut TestRng(100 + i),
            &fx.world.child_current,
            &cid,
            &fx.world.alice,
        );
        let rebased = rebase_container_writer_projection(&orig, &fx.mid_stale).unwrap();
        seed_pinned_projection(&mut fx.world.db, "org-1", &rebased);
        let _ = extra_leaves.insert(cid, leaf_bundle(&rebased).clone());
    }
    let mut exec = fx.alice_lane();
    let state = fx.state_cell();
    let recite_count = RefCell::new(0_usize);
    let mut http = DynamicMockHttp::new(|req: &HttpRequest| {
        if let Some(rest) = req.url.split("/containers/").nth(1)
            && let Some(cid) = rest.strip_suffix("/recite")
            && let Some(prev) = extra_leaves.get(cid)
        {
            *recite_count.borrow_mut() += 1;
            let body: Value = serde_json::from_slice(&req.body).unwrap();
            return json_resp(200, &recite_ack_for(&body, prev, NOW, false));
        }
        if req.url.ends_with("/recite") {
            *recite_count.borrow_mut() += 1;
        }
        handle_tree_http(&state, false, req)
    });
    let mut step =
        RepairDocumentAncestorsStep::of_folder("ctr-leaf".to_owned(), fx.leaf_stale.clone());
    let _ = run_step_with_http(&mut fx, &mut exec, &mut http, &mut step).unwrap();
    assert_eq!(recite_count.into_inner(), MAX_RECITES_PER_PASS);
}

fn run_step_repair_leaf_error(
    status: u16,
    tag: &str,
    code: &str,
    expected_sib_epoch: i64,
) -> (
    SyncError,
    crate::sync::trust::recite_test_fixtures::TreeHttpState,
) {
    let mut fx = StaleTreeFixture::new();
    let mut exec = fx.alice_lane();
    let state = fx.state_cell();
    let mut http = DynamicMockHttp::new(|req| {
        handle_leaf_rekey_error_tree_http(&state, status, tag, code, req)
    });
    let mut step =
        RepairDocumentAncestorsStep::of_folder("ctr-leaf".to_owned(), fx.leaf_stale.clone());
    let err = run_step_with_http(&mut fx, &mut exec, &mut http, &mut step).unwrap_err();
    let cp = get_access_manifest_checkpoint(&mut fx.world.db, "container", "org-1", "ctr-sib")
        .unwrap()
        .unwrap();
    assert_eq!(cp.epoch, expected_sib_epoch);
    (err, state)
}

#[test]
fn step_repair_recites_committed_ancestor_when_deeper_level_is_inaccessible() {
    let (err, state) = run_step_repair_leaf_error(403, "deny", "forbidden", 2);
    assert_denied_leaf_recited_sib(&err, state);
}

#[test]
fn step_repair_recites_committed_ancestor_when_deeper_level_conflicts_409() {
    let (err, state) = run_step_repair_leaf_error(409, "conflict", "head_mismatch", 2);
    assert!(
        matches!(err, SyncError::HttpStatus(ref http) if http.status == 409),
        "expected HTTP 409 conflict error, got {err:?}"
    );
    assert_eq!(
        state.into_inner().4,
        ["rekey:ctr-child", "conflict:ctr-leaf", "recite:ctr-sib"]
    );
}

#[test]
fn step_repair_skips_recite_when_deeper_level_returns_500() {
    let (err, state) = run_step_repair_leaf_error(500, "err500", "internal", 1);
    assert!(
        matches!(err, SyncError::HttpStatus(ref http) if http.status == 500),
        "expected HTTP 500 error, got {err:?}"
    );
    assert_eq!(state.into_inner().4, ["rekey:ctr-child", "err500:ctr-leaf"]);
}

#[test]
fn step_repair_skips_descendant_with_queued_local_move_and_recites_siblings() {
    let mut fx = StaleTreeFixture::new();
    let moving_orig = folder_in(
        &mut TestRng(94),
        &fx.world.child_current,
        "ctr-aaa-moving",
        &fx.world.alice,
    );
    let moving = rebase_container_writer_projection(&moving_orig, &fx.mid_stale).unwrap();
    seed_pinned_projection(&mut fx.world.db, "org-1", &moving);
    queue_move_container(
        &mut fx.world.db,
        &mut TestRng(95),
        "ctr-aaa-moving",
        "ctr-leaf",
        NOW,
    )
    .unwrap();
    let mut exec = fx.alice_lane();
    let state = fx.state_cell();
    let mut http = DynamicMockHttp::new(|req| handle_tree_http(&state, false, req));
    let mut step =
        RepairDocumentAncestorsStep::of_folder("ctr-leaf".to_owned(), fx.leaf_stale.clone());
    let _ = run_step_with_http(&mut fx, &mut exec, &mut http, &mut step).unwrap();
    assert_eq!(
        state.into_inner().4,
        [
            "rekey:ctr-child",
            "rekey:ctr-leaf",
            "recite:ctr-sib",
            "recite:ctr-sub"
        ]
    );
    assert_eq!(
        list_security_incidents(&mut fx.world.db, 10).unwrap(),
        Vec::new()
    );
}

#[test]
fn folder_for_wrapping_syncs_step_spent_with_tape_budget_floor() {
    let mut fx = StaleTreeFixture::new();
    let mut exec = fx.alice_lane();
    let state = fx.state_cell();
    // 5 repair steps (query+rekey child, refresh leaf, rekey leaf, refresh leaf) + 1 recite = 6;
    // leaving `RESERVED_WORKFLOW_STEPS_AFTER_REPAIR` stops before the second recite (`ctr-sub`).
    let mut http = BudgetedHttp {
        max_steps: 6 + RESERVED_WORKFLOW_STEPS_AFTER_REPAIR,
        inner: DynamicMockHttp::new(|req| handle_tree_http(&state, false, req)),
    };
    let clock = FixedClock(5_000);
    let mut client = authed_mock_client(&mut http, &clock);
    let (mut rng, mut held) = (SplitMixRng(0xF01D), HeldProjectionCitations::default());
    let mut ports = MutationPorts {
        exec: &mut exec,
        storage: &mut fx.world.db,
        client: &mut client,
        crypto: &PureRustBulkCrypto,
        rng: &mut rng,
        held: &mut held,
    };
    let _ = ports
        .folder_for_wrapping(fx.leaf_stale.clone(), NOW)
        .unwrap();
    assert_eq!(http.inner.requests.len(), 6);
    assert_eq!(
        state.into_inner().4,
        ["rekey:ctr-child", "rekey:ctr-leaf", "recite:ctr-sib"]
    );
}

#[test]
fn step_repair_refetches_folder_result_when_path_node_was_recited() {
    let mut fx = StaleTreeFixture::new();
    let mut exec = fx.alice_lane();
    // Skip `ctr-sib` itself and recite `ctr-child` (a middle ancestor on `ctr-sib`'s
    // path) so the test proves any recited path node—not just the leaf—triggers refetch.
    let child_leaf = leaf_bundle(&fx.mid_stale).clone();
    let expected_child_epoch = child_leaf["state"]["epoch"].as_u64().unwrap() + 1;
    let leaf_b = leaf_bundle(&fx.leaf_stale).clone();
    let sub_b = leaf_bundle(&fx.sub).clone();
    let refreshed_sib = RefCell::new(fx.sib.clone());
    let fetched_leaf = RefCell::new(false);
    let mut http = DynamicMockHttp::new(|req: &HttpRequest| {
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        if req.url.ends_with("/containers/ctr-child/recite") {
            let ack = recite_ack_for(&body, &child_leaf, NOW, false);
            let mut next_state = child_leaf["state"].clone();
            next_state["epoch"] = json!(expected_child_epoch);
            next_state["previousManifestHash"] = child_leaf["manifestHash"].clone();
            next_state["eventHash"] = ack["eventHash"].clone();
            let derived = derive_container_manifest_from_state(&next_state).unwrap();
            let recited_child = json!({
                "event": { "body": body["body"], "event": body["event"], "eventHash": ack["eventHash"] },
                "manifest": derived.manifest,
                "manifestHash": derived.manifest_hash,
                "state": derived.state,
            });
            let mut sib = refreshed_sib.borrow_mut();
            let prev = sib["path"][1].clone();
            sib["path"][1] = recited_child;
            sib["containerKeks"][1]["accessManifestHash"] = json!(derived.manifest_hash);
            sib["containerKeks"][1]["containerManifestHistory"]
                .as_array_mut()
                .unwrap()
                .push(prev);
            return json_resp(200, &ack);
        }
        if req.url.ends_with("/containers/ctr-leaf/recite") {
            return json_resp(200, &recite_ack_for(&body, &leaf_b, NOW, false));
        }
        if req.url.ends_with("/containers/ctr-sub/recite") {
            return json_resp(200, &recite_ack_for(&body, &sub_b, NOW, false));
        }
        if req.url.ends_with("/containers/writer-projections/query") {
            assert_eq!(body["containerIds"], json!(["ctr-sib"]));
            *fetched_leaf.borrow_mut() = true;
            return encode_container_query_response(&[&refreshed_sib.borrow()]);
        }
        panic!("unexpected request {}", req.url);
    });
    let recite = ReciteDescendantsStep::start(
        &mut fx.world.db,
        vec![("org-1".to_owned(), "ctr-other".to_owned())],
        Some("ctr-sib"),
        MAX_RECITES_PER_PASS,
        None,
    )
    .unwrap()
    .expect("expected pinned descendants below ctr-other");
    let mut step = RepairDocumentAncestorsStep::of_folder("ctr-sib".to_owned(), fx.sib.clone());
    step.result = Some(fx.sib.clone());
    step.phase = RepairPhase::ReciteDescendants {
        sub: Box::new(recite),
        then: AfterRecite::Continue,
    };
    let out = run_step_with_http(&mut fx, &mut exec, &mut http, &mut step).unwrap();
    assert!(
        fetched_leaf.into_inner(),
        "must refetch folder result when a middle path node was recited"
    );
    assert_eq!(
        out["path"][1]["state"]["epoch"],
        json!(expected_child_epoch)
    );
}
