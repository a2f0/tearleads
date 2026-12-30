#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::sync::Arc;

use serde_json::{Value, json};
use tearleads_client::ports::{HttpMethod, HttpRequest, HttpResponse};
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_client::repos::transparency_pins::get_transparency_log_pin;
use tearleads_core::encode_lower_hex;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::document::document_content_key_bundle_hash;
use tearleads_core::keying::enums::ManagedPrincipalKind;
use tearleads_core::keying::{KeyingRefusalKind, KeyingVerificationCode, read_artifact};
use tearleads_core::transparency::{
    AccessManifestHeadLeaf, DocumentContentKeyBundleLeaf, MAX_ENVELOPE_INCLUSIONS,
    PrincipalPolicyHeadLeaf, TransparencyLeaf, TransparencyManifestObjectKind,
    TransparencyProofEnvelope, TransparencyTrustManifest, TransparencyVerificationPolicy,
    UserDeviceStateHeadLeaf,
};
use tearleads_sqlite::NativeSqliteConnection;

use super::transparency_enforce_tests::{
    EngineLogFixture, GLOBAL_LOG, SHARD_LOG, envelope_to_json, make_ctx, make_manifest, open_db,
};
use super::transparency_wire_matrix_tests::{make_genesis_policy_state, make_signed_device_state};
use super::transparency_wire_routes_tests::h;
use super::transparency_wire_tests::{
    API_ORIGIN, FixedClock, NOW_ISO, NOW_MS, NOW_UNIX, ScriptedHttp, build_user_identity_payload,
    json_resp, make_authed_client,
};
use crate::sync::SyncError;
use crate::transparency::{
    WireVerifyMeta, WireVerifyStep, capture_all_manifest_transparency_pins,
    enforce_transparency_proof_and_commit, percent_encode_log_id, prepare_transparency_request_dyn,
    start_transparency_response_verify_dyn,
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

#[test]
fn compact_obligation_refuses_relabelled_wrong_log_and_padded_1024_envelopes() {
    let mut global_fx = EngineLogFixture::new(GLOBAL_LOG, [0x91; 32], "wit-g", [0x92; 32]);
    let mut shard_fx = EngineLogFixture::new(SHARD_LOG, [0x93; 32], "wit-s", [0x94; 32]);
    let manifest = Arc::new(make_manifest(&global_fx, Some(&shard_fx)));
    let (_, pop_leaf) = build_user_identity_payload("alice", [0x95; 32]);
    let pop_idx = global_fx.append(&pop_leaf);
    let mh = "b".repeat(64);
    let doc_leaf = TransparencyLeaf::AccessManifestHead(AccessManifestHeadLeaf {
        object_kind: TransparencyManifestObjectKind::Document,
        object_id: "doc-1".to_owned(),
        organization_id: "org-alpha".to_owned(),
        epoch: 1,
        prev_hash: None,
        manifest_hash: mh.clone(),
    });
    let doc_in_global_idx = global_fx.append(&doc_leaf);
    let doc_canonical = tearleads_core::keying::canonical_text(doc_leaf.draft()).unwrap();

    let run_link = |env_json: Value| -> KeyingVerificationCode {
        let mut db = open_db();
        let mut req = HttpRequest {
            method: HttpMethod::Post,
            url: format!("{API_ORIGIN}/documents/doc-1/link"),
            headers: Vec::new(),
            body: br#"{"event":{"organizationId":"org-alpha"}}"#.to_vec(),
        };
        let fl = prepare_transparency_request_dyn(
            &mut db,
            &manifest,
            &mut req,
            "/documents/doc-1/link",
            None,
        )
        .unwrap()
        .unwrap();
        let resp = json!({ "id": "doc-1", "manifestHash": mh, "transparencyProof": env_json });
        match start_transparency_response_verify_dyn(
            &mut db,
            Arc::clone(&manifest),
            fl,
            &resp,
            test_meta(),
        )
        .unwrap_err()
        {
            SyncError::TransparencyProofRefused(r) => match r.kind {
                KeyingRefusalKind::Verification(c) => c,
                other => panic!("unexpected refusal kind: {other:?}"),
            },
            other => panic!("expected TransparencyProofRefused, got {other:?}"),
        }
    };

    // 1. Relabelled canonicalLeafJson (preimage hash != leafHash) -> HashMismatch.
    let mut forged = global_fx.bundle((2, 2), (0, 0), NOW_UNIX - 5, &[pop_idx], 2);
    forged.inclusions[0].canonical_leaf_json = Some(doc_canonical);
    assert_eq!(
        run_link(envelope_to_json(&TransparencyProofEnvelope {
            logs: vec![forged]
        })),
        KeyingVerificationCode::HashMismatch
    );

    // 2. Genuine canonicalLeafJson of wrong kind/object -> MissingDependency.
    let wrong_kind = global_fx.bundle((2, 2), (0, 0), NOW_UNIX - 5, &[pop_idx], 2);
    assert_eq!(
        run_link(envelope_to_json(&TransparencyProofEnvelope {
            logs: vec![wrong_kind]
        })),
        KeyingVerificationCode::MissingDependency
    );

    // 3. Matching org-alpha leaf under non-authoritative global log -> ObjectMismatch.
    let wrong_log = global_fx.bundle((2, 2), (0, 0), NOW_UNIX - 5, &[doc_in_global_idx], 2);
    assert_eq!(
        run_link(envelope_to_json(&TransparencyProofEnvelope {
            logs: vec![wrong_log]
        })),
        KeyingVerificationCode::ObjectMismatch
    );

    // 4. Padded 1,024-inclusion envelope omitting required compact leaf STILL refuses.
    let pad_indices: Vec<usize> = (0..MAX_ENVELOPE_INCLUSIONS)
        .map(|i| {
            shard_fx.append(&TransparencyLeaf::AccessManifestHead(
                AccessManifestHeadLeaf {
                    object_kind: TransparencyManifestObjectKind::Document,
                    object_id: format!("pad-{i}"),
                    organization_id: "org-alpha".to_owned(),
                    epoch: 1,
                    prev_hash: None,
                    manifest_hash: encode_lower_hex(&sha256_bytes(format!("pad:{i}").as_bytes())),
                },
            ))
        })
        .collect();
    let padded = shard_fx.bundle(
        (MAX_ENVELOPE_INCLUSIONS, MAX_ENVELOPE_INCLUSIONS),
        (0, 0),
        NOW_UNIX - 5,
        &pad_indices,
        MAX_ENVELOPE_INCLUSIONS,
    );
    assert_eq!(
        run_link(envelope_to_json(&TransparencyProofEnvelope {
            logs: vec![padded]
        })),
        KeyingVerificationCode::MissingDependency
    );
}

fn mk_shard_doc_leaf(doc: &str, tag: &str) -> TransparencyLeaf {
    TransparencyLeaf::AccessManifestHead(AccessManifestHeadLeaf {
        object_kind: TransparencyManifestObjectKind::Document,
        object_id: doc.to_owned(),
        organization_id: "org-alpha".to_owned(),
        epoch: 1,
        prev_hash: None,
        manifest_hash: encode_lower_hex(&sha256_bytes(tag.as_bytes())),
    })
}

fn mk_genesis_dev_leaf(user_id: &str, state_hash: String) -> TransparencyLeaf {
    TransparencyLeaf::UserDeviceStateHead(UserDeviceStateHeadLeaf {
        user_id: user_id.to_owned(),
        device_state_version: 1,
        prev_hash: None,
        state_hash,
        key_epoch: 1,
        user_encryption_key_fingerprint: h("uek-1"),
    })
}

fn pin_seen_tree_size(db: &mut NativeSqliteConnection, log_id: &str) -> u64 {
    get_transparency_log_pin(db, log_id)
        .unwrap()
        .unwrap()
        .latest_seen_checkpoint
        .unsigned
        .tree_size
}

fn append_shard_genesis_policies(
    shard_fx: &mut EngineLogFixture,
    org_id: &str,
) -> ([usize; 3], Value, Value, Value) {
    let (org_st, org_pl) = make_genesis_policy_state("organization", org_id, org_id);
    let (adm_st, adm_pl) = make_genesis_policy_state("group", "grp-adm-a", org_id);
    let (mem_st, mem_pl) = make_genesis_policy_state("group", "grp-mem-a", org_id);
    (
        [
            shard_fx.append(&org_pl),
            shard_fx.append(&adm_pl),
            shard_fx.append(&mem_pl),
        ],
        org_st,
        adm_st,
        mem_st,
    )
}

#[test]
fn mixed_global_dominated_and_shard_advancing_concurrency_has_zero_false_incidents() {
    let mut global_fx = EngineLogFixture::new(GLOBAL_LOG, [0xa1; 32], "wit-g", [0xa2; 32]);
    let mut shard_fx = EngineLogFixture::new(SHARD_LOG, [0xa3; 32], "wit-s", [0xa4; 32]);
    let manifest = Arc::new(make_manifest(&global_fx, Some(&shard_fx)));

    let g2_uid = "22222222-2222-4222-8222-222222222222";
    let (_, g1) = build_user_identity_payload("g1", [0xb1; 32]);
    let (g2_body, g2) = build_user_identity_payload(g2_uid, [0xb2; 32]);
    let (g2_dev_state, g2_dev_sh) = make_signed_device_state(g2_uid);
    let g2_dev = mk_genesis_dev_leaf(g2_uid, g2_dev_sh);
    let (_, g3) = build_user_identity_payload("g3", [0xb3; 32]);
    let g_idx = [
        global_fx.append(&g1),
        global_fx.append(&g2),
        global_fx.append(&g2_dev),
        global_fx.append(&g3),
    ];
    let (s1, s2, s3) = (
        mk_shard_doc_leaf("sd-1", "s1"),
        mk_shard_doc_leaf("sd-2", "s2"),
        mk_shard_doc_leaf("sd-3", "s3"),
    );
    let base_s = [
        shard_fx.append(&s1),
        shard_fx.append(&s2),
        shard_fx.append(&s3),
    ];
    let (pol_s, org_st, adm_st, mem_st) = append_shard_genesis_policies(&mut shard_fx, "org-alpha");

    let mut db = open_db();
    seed_pin(&mut db, &global_fx, &manifest, 1, 0, &g1, g_idx[0]);
    seed_pin(&mut db, &shard_fx, &manifest, 1, 0, &s1, base_s[0]);

    let mut req = HttpRequest {
        method: HttpMethod::Post,
        url: format!("{API_ORIGIN}/auth/register"),
        headers: Vec::new(),
        body: serde_json::to_vec(&json!({
            "rootIdentityPop": g2_body["rootIdentityPop"],
            "initialUserDeviceState": { "link": { "state": g2_dev_state } },
            "initialOrganizationPolicy": { "state": org_st },
            "initialAdminGroup": { "groupId": "grp-adm-a", "initialGroupPolicy": { "state": adm_st } },
            "initialMemberGroup": { "groupId": "grp-mem-a", "initialGroupPolicy": { "state": mem_st } },
        }))
        .unwrap(),
    };
    let flight =
        prepare_transparency_request_dyn(&mut db, &manifest, &mut req, "/auth/register", None)
            .unwrap()
            .unwrap();

    // Concurrently advance global to 4 (dominating resp's 3) and shard to 2 (behind resp's 6).
    seed_pin(&mut db, &global_fx, &manifest, 4, 1, &g3, g_idx[3]);
    seed_pin(&mut db, &shard_fx, &manifest, 2, 1, &s2, base_s[1]);

    let resp = json!({
        "organization": { "id": "org-alpha" },
        "rootMetadataDocument": { "id": "sd-3", "manifestHash": encode_lower_hex(&sha256_bytes(b"s3")) },
        "transparencyProof": envelope_to_json(&TransparencyProofEnvelope {
            logs: vec![
                global_fx.bundle((3, 3), (1, 1), NOW_UNIX - 5, &[g_idx[1], g_idx[2]], 3),
                shard_fx.bundle(
                    (6, 6),
                    (1, 1),
                    NOW_UNIX - 5,
                    &[base_s[2], pol_s[0], pol_s[1], pol_s[2]],
                    6,
                ),
            ],
        }),
    });
    let mut step = start_transparency_response_verify_dyn(
        &mut db,
        Arc::clone(&manifest),
        flight,
        &resp,
        test_meta(),
    )
    .unwrap();
    let (global_enc, shard_enc) = (
        percent_encode_log_id(GLOBAL_LOG),
        percent_encode_log_id(SHARD_LOG),
    );
    let mut bridges = 0_usize;
    while let WireVerifyStep::NeedFollowup { request, machine } = step {
        let hashes = if request.url.contains(&shard_enc) {
            shard_fx.consistency_proof_hex(2, 6)
        } else if request.url.contains(&global_enc) {
            global_fx.consistency_proof_hex(3, 4)
        } else {
            panic!("unexpected followup url: {}", request.url);
        };
        bridges += 1;
        step = machine
            .advance(&mut db, &json_resp(200, &json!({ "nodeHashes": hashes })))
            .unwrap();
    }
    assert!(bridges >= 2 && matches!(step, WireVerifyStep::Complete { .. }));
    assert_eq!(list_security_incidents(&mut db, 50).unwrap().len(), 0);
    assert_eq!(
        (
            pin_seen_tree_size(&mut db, GLOBAL_LOG),
            pin_seen_tree_size(&mut db, SHARD_LOG)
        ),
        (4, 6)
    );
}

fn build_dek_overflow_fixture(fx: &mut EngineLogFixture, doc_id: &str, total: usize) -> Vec<Value> {
    let mut bundles_json = Vec::with_capacity(total);
    let mut prev_bh: Option<String> = None;
    for i in 0..total {
        let ep = u64::try_from(i + 1).unwrap();
        let lmh = encode_lower_hex(&sha256_bytes(format!("lmh:{ep}").as_bytes()));
        let comm = encode_lower_hex(&sha256_bytes(format!("comm:{ep}").as_bytes()));
        let th = encode_lower_hex(&sha256_bytes(format!("th:{ep}").as_bytes()));
        let sb = json!({
            "version": 1,
            "documentId": doc_id,
            "organizationId": "org-1",
            "contentKeyEpoch": ep,
            "contentKeyCommitment": comm,
            "linkSetManifestHash": lmh,
            "openingContainerManifestHashes": [th],
            "authorizingManifestHashes": [th],
            "predecessorBridgeHash": if ep == 1 { Value::Null } else { json!("1".repeat(64)) },
            "sealedKeyringHash": if ep == 1 { Value::Null } else { json!("3".repeat(64)) },
            "signerUserId": "alice",
            "signerDeviceId": "dev-1",
            "signerKeyFingerprint": "2".repeat(64),
            "signedAt": NOW_ISO,
            "signature": "c2lnbmF0dXJl",
        });
        let art = crate::sync::artifact_from_json(&sb).unwrap();
        let digest = read_artifact(Some(&art), "signedBundle", document_content_key_bundle_hash)
            .unwrap()
            .unwrap();
        let bh = encode_lower_hex(&digest);
        let leaf = TransparencyLeaf::DocumentContentKeyBundle(DocumentContentKeyBundleLeaf {
            document_id: doc_id.to_owned(),
            organization_id: "org-1".to_owned(),
            content_key_epoch: ep,
            prev_hash: prev_bh.clone(),
            bundle_hash: bh.clone(),
            link_set_manifest_hash: lmh,
            content_key_commitment: comm,
        });
        let _ = fx.append(&leaf);
        let mut entry = json!({ "contentKeyEpoch": ep, "signedBundle": sb });
        if i >= MAX_ENVELOPE_INCLUSIONS {
            entry["previousBundleHash"] = json!(prev_bh);
        }
        bundles_json.push(entry);
        prev_bh = Some(bh);
    }
    bundles_json
}

#[test]
fn dek_pull_overflow_resolves_prev_hash_and_verifies_via_inclusion_followup() {
    let mut fx = EngineLogFixture::new(GLOBAL_LOG, [0xc1; 32], "wit-1", [0xc2; 32]);
    let manifest = Arc::new(make_manifest(&fx, None));
    let total = MAX_ENVELOPE_INCLUSIONS + 2;
    let doc_id = "doc-dek-ov";
    let bundles_json = build_dek_overflow_fixture(&mut fx, doc_id, total);
    let inline_idxs: Vec<usize> = (0..MAX_ENVELOPE_INCLUSIONS).collect();
    let resp = json!({
        "results": [{ "documentId": doc_id, "sync": { "contentKeyBundles": bundles_json } }],
        "transparencyProof": envelope_to_json(&TransparencyProofEnvelope {
            logs: vec![fx.bundle((total, total), (0, 0), NOW_UNIX - 5, &inline_idxs, total)],
        }),
    });
    let mut db = open_db();
    let mut req = HttpRequest {
        method: HttpMethod::Post,
        url: format!("{API_ORIGIN}/documents/pulls/query"),
        headers: Vec::new(),
        body: Vec::new(),
    };
    let flight = prepare_transparency_request_dyn(
        &mut db,
        &manifest,
        &mut req,
        "/documents/pulls/query",
        None,
    )
    .unwrap()
    .unwrap();
    let mut step = start_transparency_response_verify_dyn(
        &mut db,
        Arc::clone(&manifest),
        flight,
        &resp,
        test_meta(),
    )
    .unwrap();
    let mut fetched = 0_usize;
    while let WireVerifyStep::NeedFollowup { request, machine } = step {
        let leaf_hex = request.url.split("leafHash=").nth(1).unwrap();
        let idx = (MAX_ENVELOPE_INCLUSIONS..total)
            .find(|&i| fx.inclusion_proof_hex(total, i).0 == leaf_hex)
            .unwrap();
        let (lh, li, path) = fx.inclusion_proof_hex(total, idx);
        let inc_body = json!({
            "logId": GLOBAL_LOG,
            "treeSize": total,
            "leafHash": lh,
            "leafIndex": li,
            "auditPath": path,
        });
        fetched += 1;
        step = machine
            .advance(&mut db, &json_resp(200, &inc_body))
            .unwrap();
    }
    assert_eq!(fetched, 2);
    let WireVerifyStep::Complete {
        overflow_coords, ..
    } = step
    else {
        panic!("expected Complete after DEK overflow followups");
    };
    assert_eq!(overflow_coords.len(), 2);
}

#[test]
fn empty_2xx_and_unverified_helper_on_wired_routes_fail_closed() {
    let fx = EngineLogFixture::new(GLOBAL_LOG, [0xd1; 32], "wit-1", [0xd2; 32]);
    let manifest = Arc::new(make_manifest(&fx, None));
    let clock = FixedClock(NOW_MS);
    let mut db = open_db();

    // 1. Empty 200 body on a classified route MUST fail closed (never skip enforcement).
    let mut http = ScriptedHttp::new(vec![HttpResponse {
        status: 200,
        headers: Vec::new(),
        body: Vec::new(),
    }]);
    let mut client = make_authed_client(&mut http, &clock, Arc::clone(&manifest));
    let err_empty = client
        .post_json_verified(&mut db, "/documents/doc-1/link", Some(&json!({})), true)
        .unwrap_err();
    assert!(matches!(
        err_empty,
        SyncError::TransparencyProofRefused(r)
            if r.kind == KeyingRefusalKind::Verification(KeyingVerificationCode::MissingDependency)
    ));

    // 2. Unverified SyncHttpClient helper MUST refuse classified routes when manifest is set.
    let mut http2 = ScriptedHttp::new(Vec::new());
    let mut client2 = make_authed_client(&mut http2, &clock, manifest);
    let err_unverified = client2
        .get_json("/auth/user-identity/alice", true)
        .unwrap_err();
    assert!(matches!(err_unverified, SyncError::Protocol(_)));
    assert_eq!(http2.recorded.len(), 0);
}

#[test]
fn truncated_2xx_followup_body_is_wrapped_as_transient_followup_failure() {
    let mut fx = EngineLogFixture::new(GLOBAL_LOG, [0xd1; 32], "wit-1", [0xd2; 32]);
    let manifest = Arc::new(make_manifest(&fx, None));
    let (_, l1) = build_user_identity_payload("u-t1", [0xd3; 32]);
    let (_, l2) = build_user_identity_payload("u-t2", [0xd4; 32]);
    let (mut resp, l3) = build_user_identity_payload("u-t3", [0xd5; 32]);
    let (i1, i2, i3) = (fx.append(&l1), fx.append(&l2), fx.append(&l3));
    let mut db = open_db();
    seed_pin(&mut db, &fx, &manifest, 1, 0, &l1, i1);
    let mut req = HttpRequest {
        method: HttpMethod::Get,
        url: format!("{API_ORIGIN}/auth/user-identity/u-t3"),
        headers: Vec::new(),
        body: Vec::new(),
    };
    let path = "/auth/user-identity/u-t3";
    let flight = prepare_transparency_request_dyn(&mut db, &manifest, &mut req, path, None)
        .unwrap()
        .unwrap();
    seed_pin(&mut db, &fx, &manifest, 2, 1, &l2, i2);
    resp["transparencyProof"] = envelope_to_json(&TransparencyProofEnvelope {
        logs: vec![fx.bundle((3, 3), (1, 1), NOW_UNIX - 5, &[i3], 3)],
    });
    let WireVerifyStep::NeedFollowup { machine, .. } =
        start_transparency_response_verify_dyn(&mut db, manifest, flight, &resp, test_meta())
            .unwrap()
    else {
        panic!("expected consistency follow-up");
    };
    let truncated = HttpResponse {
        status: 200,
        headers: vec![],
        body: b"{\"nodeHashes\":[\"abc".to_vec(),
    };
    let err = machine.advance(&mut db, &truncated).unwrap_err();
    assert!(
        matches!(err, SyncError::TransparencyFollowupFailed(_)),
        "{err:?}"
    );
    assert!(err.is_transient_failure());
    assert!(crate::sync::coordinator::classify_sync_error(&err).is_none());
}
