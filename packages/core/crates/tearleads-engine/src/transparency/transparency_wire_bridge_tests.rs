#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

//! Mixed-axis concurrent pin advance reconciliation regression tests for
//! [`super::wire_followup`] (equal on one axis while advancing on the other,
//! opposite-direction seen/witnessed advances, and equal-size equivocation).

use std::sync::Arc;

use serde_json::{Value, json};
use tearleads_client::ports::{HttpMethod, HttpRequest};
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_client::repos::transparency_pins::get_transparency_log_pin;
use tearleads_core::transparency::{
    TransparencyLeaf, TransparencyProofEnvelope, TransparencyTrustManifest,
    TransparencyVerificationPolicy,
};
use tearleads_sqlite::NativeSqliteConnection;

use super::transparency_enforce_tests::{
    EngineLogFixture, GLOBAL_LOG, envelope_to_json, make_ctx, make_manifest, open_db,
};
use super::transparency_wire_tests::{
    API_ORIGIN, NOW_ISO, NOW_UNIX, build_user_identity_payload, json_resp,
};
use crate::sync::SyncError;
use crate::transparency::{
    WireVerifyMeta, WireVerifyStep, capture_all_manifest_transparency_pins,
    enforce_transparency_proof_and_commit, prepare_transparency_request_dyn,
    start_transparency_response_verify_dyn,
};

struct MixedBridgeCase {
    pin_sizes: (usize, usize),
    resp_sizes: (usize, usize),
    expected_bridges: &'static [(usize, usize)],
    expected_durable: (u64, u64),
    label: &'static str,
}

fn seed_pin_pair(
    db: &mut NativeSqliteConnection,
    fx: &EngineLogFixture,
    manifest: &TransparencyTrustManifest,
    sizes: (usize, usize),
    prev: (usize, usize),
    leaf: &TransparencyLeaf,
    idx: usize,
) {
    let cap = capture_all_manifest_transparency_pins(db, manifest).unwrap();
    let env = TransparencyProofEnvelope {
        logs: vec![fx.bundle(sizes, prev, NOW_UNIX - 30, &[idx], sizes.0)],
    };
    let ctx = make_ctx(
        manifest,
        &cap,
        &env,
        std::slice::from_ref(leaf),
        TransparencyVerificationPolicy::default(),
        NOW_UNIX,
    );
    let _ = enforce_transparency_proof_and_commit(db, &ctx).unwrap();
}

fn parse_consistency_pair(url: &str) -> (usize, usize) {
    let query = url.split_once('?').expect("expected query string").1;
    let mut first = None;
    let mut second = None;
    for pair in query.split('&') {
        if let Some(v) = pair.strip_prefix("first=") {
            first = Some(v.parse::<usize>().unwrap());
        } else if let Some(v) = pair.strip_prefix("second=") {
            second = Some(v.parse::<usize>().unwrap());
        }
    }
    (first.unwrap(), second.unwrap())
}

fn drive_consistency_bridges(
    db: &mut NativeSqliteConnection,
    fx: &EngineLogFixture,
    manifest: &Arc<TransparencyTrustManifest>,
    path: &str,
    resp_body: &Value,
    advance_pin: impl FnOnce(&mut NativeSqliteConnection),
) -> Result<Vec<(usize, usize)>, SyncError> {
    let mut req = HttpRequest {
        method: HttpMethod::Get,
        url: format!("{API_ORIGIN}{path}"),
        headers: Vec::new(),
        body: Vec::new(),
    };
    let flight = prepare_transparency_request_dyn(db, manifest, &mut req, path, None)
        .unwrap()
        .unwrap();
    advance_pin(db);
    let meta = WireVerifyMeta {
        api_origin: API_ORIGIN.to_owned(),
        bearer_token: Some("tok-bridge".to_owned()),
        now_unix_seconds: NOW_UNIX,
        now_iso: NOW_ISO.to_owned(),
    };
    let mut step =
        start_transparency_response_verify_dyn(db, Arc::clone(manifest), flight, resp_body, meta)?;
    let mut fetched = Vec::new();
    while let WireVerifyStep::NeedFollowup { request, machine } = step {
        let (first, second) = parse_consistency_pair(&request.url);
        fetched.push((first, second));
        let bridge_body = json!({ "nodeHashes": fx.consistency_proof_hex(first, second) });
        step = machine.advance(db, &json_resp(200, &bridge_body))?;
    }
    assert!(matches!(step, WireVerifyStep::Complete { .. }));
    Ok(fetched)
}

fn build_six_leaf_fixture() -> (
    EngineLogFixture,
    Arc<TransparencyTrustManifest>,
    Vec<(Value, TransparencyLeaf, usize)>,
) {
    let mut fx = EngineLogFixture::new(GLOBAL_LOG, [0xa1; 32], "wit-1", [0xa2; 32]);
    let manifest = Arc::new(make_manifest(&fx, None));
    let mut items = Vec::new();
    for i in 1_u8..=6 {
        let (body, leaf) = build_user_identity_payload(&format!("u-mix-{i}"), [0xb0 + i; 32]);
        let idx = fx.append(&leaf);
        items.push((body, leaf, idx));
    }
    (fx, manifest, items)
}

fn durable_sizes(db: &mut NativeSqliteConnection) -> (u64, u64) {
    let pin = get_transparency_log_pin(db, GLOBAL_LOG).unwrap().unwrap();
    (
        pin.latest_seen_checkpoint.unsigned.tree_size,
        pin.latest_witnessed_checkpoint
            .as_ref()
            .unwrap()
            .unsigned
            .tree_size,
    )
}

fn run_honest_mixed_case(case: &MixedBridgeCase) {
    let (fx, manifest, mut items) = build_six_leaf_fixture();
    let mut db = open_db();
    seed_pin_pair(
        &mut db,
        &fx,
        &manifest,
        (1, 1),
        (0, 0),
        &items[0].1,
        items[0].2,
    );
    let resp_slot = case.resp_sizes.0 - 1;
    let pin_slot = case.pin_sizes.0 - 1;
    let resp_idx = items[resp_slot].2;
    let path = format!("/auth/user-identity/u-mix-{}", case.resp_sizes.0);
    items[resp_slot].0["transparencyProof"] = envelope_to_json(&TransparencyProofEnvelope {
        logs: vec![fx.bundle(
            case.resp_sizes,
            (1, 1),
            NOW_UNIX - 5,
            &[resp_idx],
            case.resp_sizes.0,
        )],
    });
    let (pin_leaf, pin_idx) = (items[pin_slot].1.clone(), items[pin_slot].2);
    let mut fetched =
        drive_consistency_bridges(&mut db, &fx, &manifest, &path, &items[resp_slot].0, |db| {
            seed_pin_pair(
                db,
                &fx,
                &manifest,
                case.pin_sizes,
                (1, 1),
                &pin_leaf,
                pin_idx,
            );
        })
        .unwrap_or_else(|err| panic!("{}: unexpected error: {err:?}", case.label));
    fetched.sort_unstable();
    assert_eq!(fetched, case.expected_bridges, "{}", case.label);
    assert_eq!(
        durable_sizes(&mut db),
        case.expected_durable,
        "{}",
        case.label
    );
    assert_eq!(
        list_security_incidents(&mut db, 10).unwrap().len(),
        0,
        "{}",
        case.label
    );
}

#[test]
fn mixed_axis_concurrent_pin_advances_reconcile_without_false_refusal() {
    const CASES: &[MixedBridgeCase] = &[
        MixedBridgeCase {
            pin_sizes: (3, 2),
            resp_sizes: (4, 2),
            expected_bridges: &[(3, 4)],
            expected_durable: (4, 2),
            label: "witnessed equal + seen newer",
        },
        MixedBridgeCase {
            pin_sizes: (3, 2),
            resp_sizes: (3, 3),
            expected_bridges: &[(2, 3)],
            expected_durable: (3, 3),
            label: "seen equal + witnessed newer",
        },
        MixedBridgeCase {
            pin_sizes: (3, 3),
            resp_sizes: (4, 2),
            expected_bridges: &[(2, 3), (3, 4)],
            expected_durable: (4, 3),
            label: "seen newer + witnessed older (pin seen == wit)",
        },
        MixedBridgeCase {
            pin_sizes: (5, 3),
            resp_sizes: (6, 2),
            expected_bridges: &[(2, 3), (3, 6), (5, 6)],
            expected_durable: (6, 3),
            label: "seen newer + witnessed older (pin seen > wit)",
        },
        MixedBridgeCase {
            pin_sizes: (4, 2),
            resp_sizes: (3, 3),
            expected_bridges: &[(2, 3), (3, 4)],
            expected_durable: (4, 3),
            label: "seen older + witnessed newer",
        },
    ];
    for case in CASES {
        run_honest_mixed_case(case);
    }
}

#[test]
fn equal_size_witness_equivocation_on_advancing_seen_records_security_violation() {
    let (fx, manifest, mut items) = build_six_leaf_fixture();
    let mut db = open_db();
    seed_pin_pair(
        &mut db,
        &fx,
        &manifest,
        (1, 1),
        (0, 0),
        &items[0].1,
        items[0].2,
    );
    let idx4 = items[3].2;
    let mut bundle = fx.bundle((4, 2), (1, 1), NOW_UNIX - 5, &[idx4], 4);
    // Signed equivocating witnessed checkpoint at treeSize=2 with differing mapRoot.
    bundle.witnessed_checkpoint = fx.checkpoint(2, Some("f".repeat(64)), Some(NOW_UNIX - 5));
    items[3].0["transparencyProof"] =
        envelope_to_json(&TransparencyProofEnvelope { logs: vec![bundle] });
    let (leaf3, idx3) = (items[2].1.clone(), items[2].2);
    let err = drive_consistency_bridges(
        &mut db,
        &fx,
        &manifest,
        "/auth/user-identity/u-mix-4",
        &items[3].0,
        |db| seed_pin_pair(db, &fx, &manifest, (3, 2), (1, 1), &leaf3, idx3),
    )
    .unwrap_err();
    assert!(
        matches!(err, SyncError::TransparencySecurityViolation { .. }),
        "equal-size witness mapRoot equivocation must fire security violation: {err:?}"
    );
    assert_eq!(durable_sizes(&mut db), (3, 2));
    assert_eq!(list_security_incidents(&mut db, 10).unwrap().len(), 1);
}

#[test]
fn dominated_log_with_stale_witness_returns_transient_freshness_expired() {
    let (fx, manifest, mut items) = build_six_leaf_fixture();
    let mut db = open_db();
    seed_pin_pair(
        &mut db,
        &fx,
        &manifest,
        (1, 1),
        (0, 0),
        &items[0].1,
        items[0].2,
    );
    let idx2 = items[1].2;
    // Dominated response (2, 2) whose witness cosignature is >24h stale (90,000s old).
    items[1].0["transparencyProof"] = envelope_to_json(&TransparencyProofEnvelope {
        logs: vec![fx.bundle((2, 2), (1, 1), NOW_UNIX - 90_000, &[idx2], 2)],
    });
    let (leaf3, idx3) = (items[2].1.clone(), items[2].2);
    let err = drive_consistency_bridges(
        &mut db,
        &fx,
        &manifest,
        "/auth/user-identity/u-mix-2",
        &items[1].0,
        |db| seed_pin_pair(db, &fx, &manifest, (3, 3), (1, 1), &leaf3, idx3),
    )
    .unwrap_err();
    assert!(
        matches!(err, SyncError::TransparencyWitnessFreshnessExpired(_)),
        "dominated log with stale witness must classify as transient TransparencyWitnessFreshnessExpired, got {err:?}"
    );
    assert!(err.is_transient_failure());
    assert_eq!(list_security_incidents(&mut db, 10).unwrap().len(), 0);
}
