#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeMap;

use serde_json::{Value, json};
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, PartialVersionRange, append_history_updates,
};
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};

use crate::blobs::PureRustBulkCrypto;
use crate::crdt::document_shape::{initialize_document_kind, set_document_text};
use crate::crdt::{
    create_document_with_peer_id, encode_base64, encode_version_vector, export_updates_since,
};
use crate::sync::SyncError;
use crate::sync::crypto_dek::{
    DocumentDekPredecessorBridgeInput, open_document_dek_keyring,
    open_document_dek_predecessor_bridge, unwrap_document_dek_from_targets,
};
use crate::sync::crypto_dek_wrap::{
    compute_document_content_key_target_hash, compute_document_dek_keyring_hash,
    sign_document_content_key_bundle,
};
use crate::sync::document_push::DocumentPushOutcome;
use crate::sync::document_stale_heal::{
    is_content_key_bundle_stale, plan_stale_document_content_key_heal,
    push_queued_document_updates_with_heal,
};
use crate::sync::document_sync_wire::DocumentPullFrontier;
use crate::sync::mutations::{
    ContainerRotationPlanInput, build_container_rekey_plan, build_metadata_document_create_plan,
};
use crate::sync::projections::verify_signed_document_content_key_bundle;
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync_container_query_helpers::encode_document_query_response;
use crate::sync_container_test_helpers::{
    DynamicMockHttp, SplitMixRng, UserActor, authed_mock_client, make_ctx, make_root_plan,
    signer_keys_for, status_resp,
};
use crate::sync_transport_tests::json_resp;
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db};

#[test]
fn stale_document_dek_heal_roundtrip_dek_log_fallback_and_409_push_recovery() {
    let dir = TempTestDir::new("doc-stale-heal");
    let mut db = open_chacha_db(&dir, "client.db", 6);
    let crypto = PureRustBulkCrypto;
    let mut key_rng = TestRng(67);
    let mut rng = SplitMixRng(0xCAFE_BABE_1234_5678);
    let alice = UserActor::new(&mut key_rng, "org-1", "alice", "dev-a");
    let root = make_root_plan(&mut key_rng, "org-1", "ctr-root", &alice);

    let caller_keys = alice.caller_keys();
    let mut user_targets = BTreeMap::new();
    user_targets.insert("alice".to_owned(), alice.target.clone());
    let group_policies = BTreeMap::new();
    let signer_keys = signer_keys_for(&[&alice]);
    let ctx = make_ctx(
        &alice,
        &caller_keys,
        &user_targets,
        &group_policies,
        &signer_keys,
    );
    let mut known_keks = BTreeMap::new();
    let mut held = HeldProjectionCitations::default();
    let clock = FixedClock(6_000);

    let doc_plan =
        build_metadata_document_create_plan(&mut rng, &root, &alice.author, ctx.now_iso).unwrap();
    let doc_id = doc_plan.document_id.clone();

    // Rotate root v1 -> v2 so the document's epoch-1 contentKeyBundle is STALE!
    let root_v2 = build_container_rekey_plan(
        &crypto,
        &mut rng,
        &ContainerRotationPlanInput {
            projection: &root.writer_projection,
            keyring_entries_override: None,
            author: &alice.author,
            caller_keys: &caller_keys,
            user_targets: &user_targets,
            group_policies: &group_policies,
            known_keks: &known_keks,
            signed_at: ctx.now_iso,
        },
    )
    .unwrap();
    let mut stale_ckb = doc_plan.request["contentKeyBundle"].clone();
    stale_ckb["documentId"] = Value::String(doc_id);
    let (stale_doc_proj, v2_target_hash) =
        make_stale_doc_projection(&doc_plan, &root_v2, 2, &stale_ckb);
    assert!(is_content_key_bundle_stale(&stale_doc_proj).unwrap());

    // Heal stale DEK bundle (epoch 1 -> 2) with empty known_keks:
    // unwraps root_v2 via Alice's ML-KEM secret key and opens root_v2's keyring for root_v1!
    let mut http_noop = DynamicMockHttp::new(|req| panic!("unexpected HTTP {}", req.url));
    let healed2 = {
        let mut c_noop = authed_mock_client(&mut http_noop, &clock);
        plan_stale_document_content_key_heal(
            &mut c_noop,
            &crypto,
            &mut rng,
            &stale_doc_proj,
            &alice.author,
            &caller_keys,
            &known_keks,
            &signer_keys,
            &group_policies,
            ctx.now_iso,
        )
        .unwrap()
    };
    assert_eq!(healed2.content_key_epoch, 2);
    assert_ne!(*healed2.new_dek, *doc_plan.document_dek);

    verify_healed_epoch2_bundle(&alice, &doc_plan, &root_v2, &healed2);
    verify_dek_log_fallback_epoch3(
        &mut rng,
        &clock,
        &alice,
        &doc_plan,
        &root_v2,
        &healed2,
        &ctx,
        &known_keks,
    );
    verify_409_push_heal_recovery(
        &mut db,
        &mut rng,
        &mut held,
        &clock,
        &doc_plan,
        stale_doc_proj,
        &v2_target_hash,
        &ctx,
        &mut known_keks,
    );
}

fn make_stale_doc_projection(
    doc_plan: &crate::sync::mutations::MetadataDocumentCreatePlan,
    root_plan: &crate::sync::mutations::ContainerRotationPlan,
    key_epoch: i64,
    content_key_bundle: &Value,
) -> (Value, String) {
    let targets = json!([{
        "containerId": "ctr-root",
        "containerManifestHash": root_plan.head.manifest_hash,
        "containerKeyEpochId": root_plan.container_key_epoch_id,
        "containerKeyEpoch": key_epoch,
    }]);
    let target_hash = compute_document_content_key_target_hash(&targets).unwrap();
    let proj = json!({
        "documentId": doc_plan.document_id,
        "documentManifest": doc_plan.manifest_bundle,
        "authorizingContainerPaths": [root_plan.writer_projection],
        "linkedContainerPublicPaths": [],
        "contentKeyBundle": content_key_bundle,
        "documentKekTargets": {
            "linkSetManifestHash": doc_plan.manifest_hash,
            "documentKeyTargetHash": target_hash,
            "targets": targets,
        },
    });
    (proj, target_hash)
}

fn verify_healed_epoch2_bundle(
    alice: &UserActor,
    doc_plan: &crate::sync::mutations::MetadataDocumentCreatePlan,
    root_v2: &crate::sync::mutations::ContainerRotationPlan,
    healed2: &crate::sync::document_stale_heal::ResolvedStaleHealMaterial,
) {
    let crypto = &PureRustBulkCrypto;
    let doc_id = &doc_plan.document_id;
    let _ = verify_signed_document_content_key_bundle(
        &healed2.response_bundle,
        &alice.author.signer_public_key,
        "org-1",
        true,
    )
    .unwrap();
    let mut v2_keks = BTreeMap::new();
    v2_keks.insert(
        root_v2.container_key_epoch_id.clone(),
        root_v2.container_kek.clone(),
    );
    let unwrapped_new = unwrap_document_dek_from_targets(
        doc_id,
        2,
        &healed2.content_key_commitment,
        healed2.response_bundle["targets"].as_array(),
        &v2_keks,
    )
    .unwrap()
    .unwrap();
    assert_eq!(*unwrapped_new, *healed2.new_dek);
    let kr = &healed2.response_bundle["sealedKeyring"];
    let opened_kr = open_document_dek_keyring(
        crypto,
        doc_id,
        2,
        &healed2.content_key_commitment,
        kr["iv"].as_str().unwrap(),
        kr["sealed"].as_str().unwrap(),
        &healed2.new_dek,
    )
    .unwrap();
    assert_eq!(*opened_kr[0].key_material, *doc_plan.document_dek);
    let br = &healed2.response_bundle["predecessorBridge"];
    let bridge_dek = open_document_dek_predecessor_bridge(
        crypto,
        &DocumentDekPredecessorBridgeInput {
            document_id: doc_id,
            predecessor_epoch: 1,
            predecessor_commitment: br["predecessorCommitment"].as_str().unwrap(),
            successor_epoch: 2,
            successor_commitment: &healed2.content_key_commitment,
            iv_b64: br["iv"].as_str().unwrap(),
            wrapped_key_b64: br["wrappedKey"].as_str().unwrap(),
        },
        &healed2.new_dek,
    )
    .unwrap();
    assert_eq!(*bridge_dek, *doc_plan.document_dek);
}

#[allow(clippy::too_many_arguments)]
fn verify_dek_log_fallback_epoch3(
    rng: &mut SplitMixRng,
    clock: &FixedClock,
    alice: &UserActor,
    doc_plan: &crate::sync::mutations::MetadataDocumentCreatePlan,
    root_v2: &crate::sync::mutations::ContainerRotationPlan,
    healed2: &crate::sync::document_stale_heal::ResolvedStaleHealMaterial,
    ctx: &crate::sync::mutations::ContainerMutationContext<'_>,
    known_keks: &BTreeMap<String, zeroize::Zeroizing<[u8; 32]>>,
) {
    let crypto = &PureRustBulkCrypto;
    let doc_id = &doc_plan.document_id;
    let root_v3 = build_container_rekey_plan(
        crypto,
        rng,
        &ContainerRotationPlanInput {
            projection: &root_v2.writer_projection,
            keyring_entries_override: None,
            author: &alice.author,
            caller_keys: ctx.caller_keys,
            user_targets: ctx.user_targets,
            group_policies: ctx.group_policies,
            known_keks,
            signed_at: ctx.now_iso,
        },
    )
    .unwrap();
    assert_corrupt_inline_keyring_fails_hard(
        rng, clock, alice, doc_plan, &root_v3, healed2, ctx, known_keks,
    );

    let mut bundle_ep2_no_kr = healed2.response_bundle.clone();
    bundle_ep2_no_kr["sealedKeyring"] = Value::Null;
    let (stale_ep2_proj, _) = make_stale_doc_projection(doc_plan, &root_v3, 3, &bundle_ep2_no_kr);
    let ep1_comm = doc_plan.request["contentKeyBundle"]["contentKeyCommitment"].clone();
    let ep2_comm = healed2.content_key_commitment.clone();
    let ep2_bridge = healed2.response_bundle["predecessorBridge"].clone();
    let did_for_log = doc_id.clone();
    let mut http_log = DynamicMockHttp::new(move |req| {
        assert!(req.url.contains("/dek-log"));
        json_resp(
            200,
            &json!({
                "documentId": did_for_log,
                "hasMore": false,
                "epochs": [
                    {
                        "contentKeyEpoch": 1,
                        "contentKeyCommitment": ep1_comm,
                        "predecessorBridge": Value::Null,
                        "sealedKeyring": Value::Null,
                        "targets": [],
                    },
                    {
                        "contentKeyEpoch": 2,
                        "contentKeyCommitment": ep2_comm,
                        "predecessorBridge": ep2_bridge,
                        "sealedKeyring": Value::Null,
                        "targets": [],
                    },
                ],
            }),
        )
    });
    let healed3 = {
        let mut c_log = authed_mock_client(&mut http_log, clock);
        plan_stale_document_content_key_heal(
            &mut c_log,
            crypto,
            rng,
            &stale_ep2_proj,
            &alice.author,
            ctx.caller_keys,
            known_keks,
            ctx.signer_public_keys,
            ctx.group_policies,
            ctx.now_iso,
        )
        .unwrap()
    };
    assert_eq!(healed3.content_key_epoch, 3);
    assert_eq!(http_log.requests.len(), 1);
    let kr3 = &healed3.response_bundle["sealedKeyring"];
    let opened_kr3 = open_document_dek_keyring(
        crypto,
        doc_id,
        3,
        &healed3.content_key_commitment,
        kr3["iv"].as_str().unwrap(),
        kr3["sealed"].as_str().unwrap(),
        &healed3.new_dek,
    )
    .unwrap();
    assert_eq!(opened_kr3.len(), 2);
    assert_eq!(*opened_kr3[0].key_material, *doc_plan.document_dek);
    assert_eq!(*opened_kr3[1].key_material, *healed2.new_dek);
}

#[allow(clippy::too_many_arguments)]
fn assert_corrupt_inline_keyring_fails_hard(
    rng: &mut SplitMixRng,
    clock: &FixedClock,
    alice: &UserActor,
    doc_plan: &crate::sync::mutations::MetadataDocumentCreatePlan,
    root_v3: &crate::sync::mutations::ContainerRotationPlan,
    healed2: &crate::sync::document_stale_heal::ResolvedStaleHealMaterial,
    ctx: &crate::sync::mutations::ContainerMutationContext<'_>,
    known_keks: &BTreeMap<String, zeroize::Zeroizing<[u8; 32]>>,
) {
    let crypto = &PureRustBulkCrypto;
    // Flip 1 byte of the validly-sized sealedKeyring ciphertext, re-hash, and re-sign with
    // Alice's key so signature verification passes and try_recover_inline_dek_history fails
    // hard with SyncError::Crypto (never falling back to /dek-log).
    let mut bad_kr_bundle = healed2.response_bundle.clone();
    let mut raw_sealed =
        decode_canonical_base64(bad_kr_bundle["sealedKeyring"]["sealed"].as_str().unwrap())
            .unwrap();
    raw_sealed[0] ^= 0xFF;
    bad_kr_bundle["sealedKeyring"]["sealed"] = json!(encode_canonical_base64(&raw_sealed));
    let bad_kr_hash = compute_document_dek_keyring_hash(&bad_kr_bundle["sealedKeyring"]).unwrap();
    let mut unsigned_bad_kr = bad_kr_bundle["signedBundle"].clone();
    unsigned_bad_kr.as_object_mut().unwrap().remove("signature");
    unsigned_bad_kr["sealedKeyringHash"] = json!(bad_kr_hash);
    bad_kr_bundle["signedBundle"] =
        sign_document_content_key_bundle(rng, &unsigned_bad_kr, &alice.author.signer_secret_key)
            .unwrap()
            .signed_bundle;
    let (bad_kr_proj, _) = make_stale_doc_projection(doc_plan, root_v3, 3, &bad_kr_bundle);
    let mut http_forbid = DynamicMockHttp::new(|req| panic!("unexpected HTTP {}", req.url));
    let mut c_forbid = authed_mock_client(&mut http_forbid, clock);
    let err = plan_stale_document_content_key_heal(
        &mut c_forbid,
        crypto,
        rng,
        &bad_kr_proj,
        &alice.author,
        ctx.caller_keys,
        known_keks,
        ctx.signer_public_keys,
        ctx.group_policies,
        ctx.now_iso,
    )
    .unwrap_err();
    assert!(
        matches!(
            &err,
            SyncError::Port(tearleads_client::ports::PortError::CryptoFailed(_))
        ),
        "expected AES-GCM open error without /dek-log fallback, got {err:?}"
    );
}

#[allow(clippy::too_many_arguments)]
fn verify_409_push_heal_recovery(
    db: &mut tearleads_sqlite::NativeSqliteConnection,
    rng: &mut SplitMixRng,
    held: &mut HeldProjectionCitations,
    clock: &FixedClock,
    doc_plan: &crate::sync::mutations::MetadataDocumentCreatePlan,
    stale_doc_proj: Value,
    v2_target_hash: &str,
    ctx: &crate::sync::mutations::ContainerMutationContext<'_>,
    known_keks: &mut BTreeMap<String, zeroize::Zeroizing<[u8; 32]>>,
) {
    let crypto = &PureRustBulkCrypto;
    let loro = create_document_with_peer_id(101).unwrap();
    initialize_document_kind(&loro, "note").unwrap();
    set_document_text(&loro, "Healed note").unwrap();
    let blob = export_updates_since(&loro, None).unwrap();
    let vv = encode_version_vector(&loro);
    let update_id = "22222222-2222-4222-8222-222222222222";
    append_history_updates(
        db,
        &[DocumentHistoryUpdate {
            id: "hist-heal-1".to_owned(),
            app_kind: "note".to_owned(),
            local_id: "local-note-1".to_owned(),
            update_data: encode_base64(&blob),
            created_at: ctx.now_iso.to_owned(),
            state: HistoryUpdateState::QueuedLocal {
                update_id: update_id.to_owned(),
                partial: Some(PartialVersionRange {
                    start_version_vector: String::new(),
                    end_version_vector: vv,
                }),
                rekey_count: 0,
            },
        }],
    )
    .unwrap();

    let proj_for_retry = stale_doc_proj.clone();
    let mut first_sync = true;
    let did_push = doc_plan.document_id.clone();
    let mut http_push = DynamicMockHttp::new(move |req| {
        if req.url.ends_with("/documents/writer-projections/query") {
            return encode_document_query_response(&proj_for_retry);
        }
        assert!(req.url.contains("/sync"));
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        if first_sync {
            first_sync = false;
            return status_resp(
                409,
                &json!({
                    "code": "document_sync_descendant_rekeys_required",
                    "error": "repair stale ancestors",
                }),
            );
        }
        assert_eq!(body["contentKeyBundle"]["contentKeyEpoch"], 2);
        json_resp(
            200,
            &json!({
                "documentId": did_push,
                "acceptedOutgoingUpdateIds": [update_id],
                "commitLsn": "0/100",
                "commitLsnMode": "tracked",
                "contentKeyBundles": [],
                "pullPage": {
                    "hasMore": false,
                    "nextCursor": Value::Null,
                    "throughUpdateCount": 0,
                    "throughUpdateId": Value::Null,
                },
                "updates": [],
            }),
        )
    });
    let mut c_push = authed_mock_client(&mut http_push, clock);
    let frontier = DocumentPullFrontier {
        document_id: doc_plan.document_id.clone(),
        expected_link_set_manifest_hash: doc_plan.manifest_hash.clone(),
        content_key_epoch: 1,
        expected_target_hash: v2_target_hash.to_owned(),
        local_version_vector: None,
        max_page_updates: Some(64),
        min_lsn: None,
        processed_through_update_id: None,
        pull_cursor: None,
    };
    let res = push_queued_document_updates_with_heal(
        db,
        &mut c_push,
        crypto,
        rng,
        held,
        "note",
        "local-note-1",
        &doc_plan.document_id,
        stale_doc_proj,
        &frontier,
        0,
        ctx,
        known_keks,
    )
    .unwrap();
    assert!(res.healed_material.is_some());
    assert!(matches!(
        res.outcome,
        DocumentPushOutcome::Synced {
            settled_count: 1,
            ..
        }
    ));
}
