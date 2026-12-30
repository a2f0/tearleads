#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::sync::Arc;

use serde_json::{Value, json};
use tearleads_client::ports::{HttpMethod, HttpRequest};
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_client::repos::transparency_pins::get_transparency_log_pin;
use tearleads_core::encode_lower_hex;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::enums::ManagedPrincipalKind;
use tearleads_core::transparency::{
    MAX_ENVELOPE_INCLUSIONS, PrincipalPolicyHeadLeaf, TransparencyLeaf, TransparencyProofEnvelope,
    TransparencyTrustManifest, TransparencyVerificationPolicy,
};
use tearleads_sqlite::NativeSqliteConnection;

use crate::sync::SyncError;
use crate::transparency::{
    WireVerifyMeta, WireVerifyStep, capture_all_manifest_transparency_pins,
    enforce_transparency_proof_and_commit, percent_encode_log_id, prepare_transparency_request_dyn,
    start_transparency_response_verify_dyn,
};
use crate::transparency_enforce_tests::{
    EngineLogFixture, GLOBAL_LOG, envelope_to_json, make_ctx, make_manifest, open_db,
};
use crate::transparency_wire_tests::{
    API_ORIGIN, FixedClock, NOW_ISO, NOW_MS, NOW_UNIX, ScriptedHttp, build_user_identity_payload,
    json_resp, make_authed_client,
};

#[test]
fn overflow_inclusion_followup_passes_honest_and_refuses_tampered() {
    let mut fx = EngineLogFixture::new(GLOBAL_LOG, [0x71; 32], "wit-1", [0x72; 32]);
    let manifest = Arc::new(make_manifest(&fx, None));
    let clock = FixedClock(NOW_MS);

    let total = MAX_ENVELOPE_INCLUSIONS + 2;
    let mut prev_states = Vec::with_capacity(total);
    let mut prev_hash: Option<String> = None;
    for i in 0..total {
        let version = u64::try_from(i + 1).unwrap();
        let state_hash = encode_lower_hex(&sha256_bytes(format!("state:{version}").as_bytes()));
        let key_fp = encode_lower_hex(&sha256_bytes(b"org-key"));
        let leaf = TransparencyLeaf::PrincipalPolicyHead(PrincipalPolicyHeadLeaf {
            organization_id: "org-1".to_owned(),
            principal_type: ManagedPrincipalKind::Organization,
            principal_id: "org-1".to_owned(),
            policy_version: version,
            prev_hash: prev_hash.clone(),
            key_epoch: 1,
            state_hash: state_hash.clone(),
            key_fingerprint: key_fp.clone(),
        });
        let _ = fx.append(&leaf);
        prev_states.push(json!({
            "state": {
                "principalType": "organization",
                "principalId": "org-1",
                "version": version,
                "prevStateHash": prev_hash,
                "keyEpoch": 1,
                "stateHash": state_hash,
                "keyFingerprint": key_fp,
            }
        }));
        prev_hash = Some(state_hash);
    }

    let inline_indices: Vec<usize> = (0..MAX_ENVELOPE_INCLUSIONS).collect();
    let inline_bundle = fx.bundle((total, total), (0, 0), NOW_UNIX - 5, &inline_indices, total);
    let main_resp = json!({
        "previousStates": prev_states,
        "transparencyProof": envelope_to_json(&TransparencyProofEnvelope {
            logs: vec![inline_bundle],
        }),
    });

    let (h_last, idx_last, path_last) = fx.inclusion_proof_hex(total, total - 1);
    let (h_prev, idx_prev, path_prev) = fx.inclusion_proof_hex(total, total - 2);
    let inc_last = json!({
        "logId": GLOBAL_LOG, "treeSize": total, "leafHash": h_last, "leafIndex": idx_last, "auditPath": path_last,
    });
    let inc_prev = json!({
        "logId": GLOBAL_LOG, "treeSize": total, "leafHash": h_prev, "leafIndex": idx_prev, "auditPath": path_prev,
    });

    let mut db = open_db();
    let mut http = ScriptedHttp::new(vec![
        json_resp(200, &main_resp),
        json_resp(200, &inc_last),
        json_resp(200, &inc_prev),
    ]);
    let mut client = make_authed_client(&mut http, &clock, Arc::clone(&manifest));
    let _ = client
        .get_json_verified(&mut db, "/principals/history?organizationId=org-1", true)
        .unwrap();
    assert_eq!(http.recorded.len(), 3);
    let enc_log = percent_encode_log_id(GLOBAL_LOG);
    assert!(
        http.recorded[1]
            .url
            .contains(&format!("/transparency/logs/{enc_log}/proofs/inclusion"))
    );
    assert_eq!(
        get_transparency_log_pin(&mut db, GLOBAL_LOG)
            .unwrap()
            .unwrap()
            .latest_seen_checkpoint
            .unsigned
            .tree_size,
        u64::try_from(total).unwrap()
    );

    let mut db2 = open_db();
    let mut bad_inc = inc_last;
    bad_inc["auditPath"][0] = Value::String("0".repeat(64));
    let mut http2 = ScriptedHttp::new(vec![json_resp(200, &main_resp), json_resp(200, &bad_inc)]);
    let mut client2 = make_authed_client(&mut http2, &clock, manifest);
    let err = client2
        .get_json_verified(&mut db2, "/principals/history?organizationId=org-1", true)
        .unwrap_err();
    assert!(matches!(err, SyncError::TransparencyProofRefused(_)));
    assert!(
        get_transparency_log_pin(&mut db2, GLOBAL_LOG)
            .unwrap()
            .is_none()
    );
}

fn seed_pin(
    db: &mut NativeSqliteConnection,
    fx: &EngineLogFixture,
    manifest: &TransparencyTrustManifest,
    size: usize,
    prev: usize,
    leaf: &TransparencyLeaf,
    idx: usize,
) {
    let cap = capture_all_manifest_transparency_pins(db, manifest).unwrap();
    let env = TransparencyProofEnvelope {
        logs: vec![fx.bundle((size, size), (prev, prev), NOW_UNIX - 30, &[idx], size)],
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

fn test_meta() -> WireVerifyMeta {
    WireVerifyMeta {
        api_origin: API_ORIGIN.to_owned(),
        bearer_token: Some("tok-1".to_owned()),
        now_unix_seconds: NOW_UNIX,
        now_iso: NOW_ISO.to_owned(),
    }
}

fn drive_bridge(
    db: &mut NativeSqliteConnection,
    manifest: &Arc<TransparencyTrustManifest>,
    path: &str,
    resp_body: &Value,
    bridge_body: &Value,
    advance_pin: impl FnOnce(&mut NativeSqliteConnection),
) -> usize {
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
    let mut step = start_transparency_response_verify_dyn(
        db,
        Arc::clone(manifest),
        flight,
        resp_body,
        test_meta(),
    )
    .unwrap();
    let mut calls = 0_usize;
    while let WireVerifyStep::NeedFollowup { request, machine } = step {
        calls += 1;
        assert!(request.url.contains("/proofs/consistency?first=2&second=3"));
        step = machine.advance(db, &json_resp(200, bridge_body)).unwrap();
    }
    assert!(matches!(step, WireVerifyStep::Complete { .. }));
    calls
}

#[test]
fn concurrent_pin_advance_bridge_case_a_and_case_b() {
    let mut fx = EngineLogFixture::new(GLOBAL_LOG, [0x81; 32], "wit-1", [0x82; 32]);
    let manifest = Arc::new(make_manifest(&fx, None));

    let (_, l1) = build_user_identity_payload("u1", [0x91; 32]);
    let (mut u2_body, l2) = build_user_identity_payload("u2", [0x92; 32]);
    let (mut u3_body, l3) = build_user_identity_payload("u3", [0x93; 32]);
    let (idx0, idx1, idx2) = (fx.append(&l1), fx.append(&l2), fx.append(&l3));
    let bridge_2_3 = json!({ "nodeHashes": fx.consistency_proof_hex(2, 3) });

    // Case A: captured=1, concurrent pin -> 2, response -> 3 (advances durable pin to 3).
    u3_body["transparencyProof"] = envelope_to_json(&TransparencyProofEnvelope {
        logs: vec![fx.bundle((3, 3), (1, 1), NOW_UNIX - 5, &[idx2], 3)],
    });
    let mut db_a = open_db();
    seed_pin(&mut db_a, &fx, &manifest, 1, 0, &l1, idx0);
    let calls_a = drive_bridge(
        &mut db_a,
        &manifest,
        "/auth/user-identity/u3",
        &u3_body,
        &bridge_2_3,
        |db| seed_pin(db, &fx, &manifest, 2, 1, &l2, idx1),
    );
    assert!(calls_a >= 1);
    assert_eq!(
        get_transparency_log_pin(&mut db_a, GLOBAL_LOG)
            .unwrap()
            .unwrap()
            .latest_seen_checkpoint
            .unsigned
            .tree_size,
        3
    );

    // Case B: captured=1, concurrent pin -> 3, response -> 2 (accepts consistent prefix, keeps pin at 3).
    u2_body["transparencyProof"] = envelope_to_json(&TransparencyProofEnvelope {
        logs: vec![fx.bundle((2, 2), (1, 1), NOW_UNIX - 5, &[idx1], 2)],
    });
    let mut db_b = open_db();
    seed_pin(&mut db_b, &fx, &manifest, 1, 0, &l1, idx0);
    let calls_b = drive_bridge(
        &mut db_b,
        &manifest,
        "/auth/user-identity/u2",
        &u2_body,
        &bridge_2_3,
        |db| seed_pin(db, &fx, &manifest, 3, 1, &l3, idx2),
    );
    assert!(calls_b >= 1);
    assert_eq!(
        get_transparency_log_pin(&mut db_b, GLOBAL_LOG)
            .unwrap()
            .unwrap()
            .latest_seen_checkpoint
            .unsigned
            .tree_size,
        3
    );
}

#[test]
fn concurrent_pin_advance_tampered_bridge_records_security_incident() {
    let mut fx = EngineLogFixture::new(GLOBAL_LOG, [0x81; 32], "wit-1", [0x82; 32]);
    let manifest = Arc::new(make_manifest(&fx, None));

    let (_, l1) = build_user_identity_payload("u1", [0x91; 32]);
    let (_, l2) = build_user_identity_payload("u2", [0x92; 32]);
    let (mut u3_body, l3) = build_user_identity_payload("u3", [0x93; 32]);
    let (idx0, idx1, idx2) = (fx.append(&l1), fx.append(&l2), fx.append(&l3));
    u3_body["transparencyProof"] = envelope_to_json(&TransparencyProofEnvelope {
        logs: vec![fx.bundle((3, 3), (1, 1), NOW_UNIX - 5, &[idx2], 3)],
    });

    let mut db = open_db();
    seed_pin(&mut db, &fx, &manifest, 1, 0, &l1, idx0);
    let mut req = HttpRequest {
        method: HttpMethod::Get,
        url: format!("{API_ORIGIN}/auth/user-identity/u3"),
        headers: Vec::new(),
        body: Vec::new(),
    };
    let flight = prepare_transparency_request_dyn(
        &mut db,
        &manifest,
        &mut req,
        "/auth/user-identity/u3",
        None,
    )
    .unwrap()
    .unwrap();
    seed_pin(&mut db, &fx, &manifest, 2, 1, &l2, idx1);
    let step = start_transparency_response_verify_dyn(
        &mut db,
        Arc::clone(&manifest),
        flight,
        &u3_body,
        test_meta(),
    )
    .unwrap();
    let WireVerifyStep::NeedFollowup { machine, .. } = step else {
        panic!("expected bridge consistency followup");
    };
    let tampered = json!({ "nodeHashes": ["a".repeat(64)] });
    let err = machine
        .advance(&mut db, &json_resp(200, &tampered))
        .unwrap_err();
    assert!(matches!(
        err,
        SyncError::TransparencySecurityViolation { .. }
    ));
    assert!(
        list_security_incidents(&mut db, 50)
            .unwrap()
            .iter()
            .any(|i| i.code == "equivocation" || i.code == "hash_mismatch")
    );
    assert_eq!(
        get_transparency_log_pin(&mut db, GLOBAL_LOG)
            .unwrap()
            .unwrap()
            .latest_seen_checkpoint
            .unsigned
            .tree_size,
        2
    );
}
