#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::Cell;
use std::rc::Rc;

use serde_json::{Value, json};
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::KeyingVerificationCode;

use super::sync_container_query_helpers::encode_document_query_response;
use super::sync_container_stale_projection_helpers::assert_refused;
use super::sync_container_test_helpers::{
    ContainerCtxBundle, ContainerTestEnv, DynamicMockHttp, SplitMixRng, UserActor,
    authed_mock_client, make_root_plan, status_resp,
};
use super::sync_document_stale_heal_keyring_helpers::{
    CapturedHealedBundle, assert_corrupt_inline_keyring_fails_hard, dek_log_reply,
    push_note_with_heal, push_stale_heal_bundle, push_stale_heal_bundle_with_http,
    queue_local_note_update, sync_ok_resp,
};
use crate::blobs::PureRustBulkCrypto;
use crate::sync::SyncError;
use crate::sync::coordinator::SyncLanePorts;
use crate::sync::crypto_dek::{
    DocumentDekPredecessorBridgeInput, open_document_dek_keyring,
    open_document_dek_predecessor_bridge, unwrap_document_dek_from_targets,
};
use crate::sync::crypto_dek_wrap::compute_document_content_key_target_hash;
use crate::sync::document_push::DocumentPushOutcome;
use crate::sync::document_stale_heal::is_content_key_bundle_stale;
use crate::sync::document_sync_wire::DocumentPullFrontier;
use crate::sync::ids::OrganizationId;
use crate::sync::mutations::{
    ContainerRotationPlanInput, build_container_rekey_plan, build_metadata_document_create_plan,
};
use crate::sync::projections::{
    parse_document_content_key_bundle_wire, verify_signed_document_content_key_bundle,
};
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::recipient_checkpoints::RecipientCheckpoints;
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db};

#[test]
fn stale_document_dek_heal_roundtrip_dek_log_fallback_and_409_push_recovery() {
    let dir = TempTestDir::new("doc-stale-heal");
    let crypto = PureRustBulkCrypto;
    let mut key_rng = TestRng(67);
    let mut rng = SplitMixRng(0xCAFE_BABE_1234_5678);
    let alice = UserActor::new(&mut key_rng, "org-1", "alice", "dev-a");
    let root = make_root_plan(&mut key_rng, "org-1", "ctr-root", &alice);
    let bundle = ContainerCtxBundle::alice_only(alice);
    let (alice, ctx) = (&bundle.alice, bundle.ctx());
    let mut known_keks = StringMap::new();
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
            caller_keys: ctx.caller_keys,
            user_targets: ctx.user_targets,
            group_policies: ctx.group_policies,
            known_keks: &known_keks,
            signed_at: ctx.now_iso,
            checkpoints: &RecipientCheckpoints::none(),
        },
    )
    .unwrap();
    let mut stale_ckb = doc_plan.request["contentKeyBundle"].clone();
    stale_ckb["documentId"] = Value::String(doc_id);
    let (stale_doc_proj, v2_target_hash) =
        make_stale_doc_projection(&doc_plan, &root_v2, 2, &stale_ckb);
    assert!(is_content_key_bundle_stale(&stale_doc_proj).unwrap());

    // Heal stale DEK bundle (epoch 1 -> 2) with empty known_keks through the
    // blocking push path: unwraps root_v2 via Alice's ML-KEM secret key and
    // opens root_v2's keyring for root_v1!
    let healed2 =
        push_stale_heal_bundle(&mut rng, &clock, &stale_doc_proj, &ctx, &known_keks, None).unwrap();
    assert_eq!(healed2.content_key_epoch, 2);

    let healed2_dek = verify_healed_epoch2_bundle(alice, &doc_plan, &root_v2, &healed2);
    assert_ne!(*healed2_dek, *doc_plan.document_dek);
    verify_dek_log_fallback_epoch3(
        &mut rng,
        &clock,
        alice,
        (&doc_plan, &root_v2),
        (&healed2, &healed2_dek),
        (&ctx, &known_keks),
    );
    let mut push = |db_name: &str, refreshed: &Value| {
        push_again_after_409(
            ContainerTestEnv::new(
                &mut open_chacha_db(&dir, db_name, 7),
                &mut rng,
                &mut held,
                &clock,
            ),
            &doc_plan,
            &stale_doc_proj,
            (refreshed, &v2_target_hash),
            &ctx,
            &mut known_keks,
        )
    };
    let refused = push("older.db", &before_the_rekey(&stale_doc_proj, &root)).map(drop);
    assert_refused("document", refused, KeyingVerificationCode::Rollback);

    let outcome = push("client.db", &stale_doc_proj).unwrap();
    assert!(matches!(
        outcome,
        DocumentPushOutcome::Synced {
            settled_count: 1,
            ..
        }
    ));
}

/// The document as it was before `root` got a new key: it still names the key
/// that the rekey replaced.
fn before_the_rekey(
    doc_projection: &Value,
    root: &crate::sync::mutations::ContainerCreatePlan,
) -> Value {
    let targets = json!([{
        "containerId": "ctr-root",
        "containerManifestHash": root.head.manifest_hash,
        "containerKeyEpochId": root.container_key_epoch_id,
        "containerKeyEpoch": 1,
    }]);
    let mut older = doc_projection.clone();
    older["authorizingContainerPaths"] = json!([root.writer_projection]);
    older["documentKekTargets"]["documentKeyTargetHash"] =
        json!(compute_document_content_key_target_hash(&targets).unwrap());
    older["documentKekTargets"]["targets"] = targets;
    older
}

pub(crate) fn make_stale_doc_projection(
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

/// The healed document key, opened with the key of the one folder it is sealed to.
fn healed_dek(
    document_id: &str,
    epoch: u32,
    healed: &CapturedHealedBundle,
    folder: &crate::sync::mutations::ContainerRotationPlan,
) -> zeroize::Zeroizing<[u8; 32]> {
    let keks = StringMap::from([(
        folder.container_key_epoch_id.clone(),
        folder.container_kek.clone(),
    )]);
    unwrap_document_dek_from_targets(
        document_id,
        epoch,
        &healed.content_key_commitment,
        healed.response_bundle["targets"].as_array(),
        &keks,
    )
    .unwrap()
    .unwrap()
}

fn verify_healed_epoch2_bundle(
    alice: &UserActor,
    doc_plan: &crate::sync::mutations::MetadataDocumentCreatePlan,
    root_v2: &crate::sync::mutations::ContainerRotationPlan,
    healed2: &CapturedHealedBundle,
) -> zeroize::Zeroizing<[u8; 32]> {
    let crypto = &PureRustBulkCrypto;
    let doc_id = &doc_plan.document_id;
    let bundle_wire = parse_document_content_key_bundle_wire(&healed2.response_bundle).unwrap();
    let _ = verify_signed_document_content_key_bundle(
        &bundle_wire,
        &alice.author.signer_public_key,
        OrganizationId::new("org-1"),
        true,
    )
    .unwrap();
    let unwrapped_new = healed_dek(doc_id, 2, healed2, root_v2);
    let kr = &healed2.response_bundle["sealedKeyring"];
    let opened_kr = open_document_dek_keyring(
        crypto,
        doc_id,
        2,
        &healed2.content_key_commitment,
        kr["iv"].as_str().unwrap(),
        kr["sealed"].as_str().unwrap(),
        &unwrapped_new,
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
        &unwrapped_new,
    )
    .unwrap();
    assert_eq!(*bridge_dek, *doc_plan.document_dek);
    unwrapped_new
}

fn verify_dek_log_fallback_epoch3(
    rng: &mut SplitMixRng,
    clock: &FixedClock,
    alice: &UserActor,
    (doc_plan, root_v2): (
        &crate::sync::mutations::MetadataDocumentCreatePlan,
        &crate::sync::mutations::ContainerRotationPlan,
    ),
    (healed2, healed2_dek): (&CapturedHealedBundle, &zeroize::Zeroizing<[u8; 32]>),
    (ctx, known_keks): (
        &crate::sync::mutations::ContainerMutationContext<'_>,
        &StringMap<zeroize::Zeroizing<[u8; 32]>>,
    ),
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
            checkpoints: &RecipientCheckpoints::none(),
        },
    )
    .unwrap();
    assert_corrupt_inline_keyring_fails_hard(
        rng,
        clock,
        alice,
        (doc_plan, &root_v3, healed2),
        ctx,
        known_keks,
    );

    let mut bundle_ep2_no_kr = healed2.response_bundle.clone();
    bundle_ep2_no_kr["sealedKeyring"] = Value::Null;
    let (stale_ep2_proj, _) = make_stale_doc_projection(doc_plan, &root_v3, 3, &bundle_ep2_no_kr);
    let ep1_comm = doc_plan.request["contentKeyBundle"]["contentKeyCommitment"].clone();
    let ep2_comm = healed2.content_key_commitment.clone();
    let ep2_bridge = healed2.response_bundle["predecessorBridge"].clone();
    let did_for_log = doc_id.clone();
    let dek_log_calls = Rc::new(Cell::new(0_usize));
    let dek_log_calls_ref = Rc::clone(&dek_log_calls);
    let healed3 = push_stale_heal_bundle_with_http(
        rng,
        clock,
        &stale_ep2_proj,
        ctx,
        known_keks,
        None,
        move |req| {
            dek_log_reply(
                &dek_log_calls_ref,
                req,
                &did_for_log,
                (&ep1_comm, &ep2_comm, &ep2_bridge),
            )
        },
    )
    .unwrap();
    assert_eq!(healed3.content_key_epoch, 3);
    assert_eq!(dek_log_calls.get(), 1);
    let healed3_dek = healed_dek(doc_id, 3, &healed3, &root_v3);
    let kr3 = &healed3.response_bundle["sealedKeyring"];
    let opened_kr3 = open_document_dek_keyring(
        crypto,
        doc_id,
        3,
        &healed3.content_key_commitment,
        kr3["iv"].as_str().unwrap(),
        kr3["sealed"].as_str().unwrap(),
        &healed3_dek,
    )
    .unwrap();
    assert_eq!(opened_kr3.len(), 2);
    assert_eq!(*opened_kr3[0].key_material, *doc_plan.document_dek);
    assert_eq!(*opened_kr3[1].key_material, **healed2_dek);
}

fn push_again_after_409(
    env: ContainerTestEnv<'_, SplitMixRng>,
    doc_plan: &crate::sync::mutations::MetadataDocumentCreatePlan,
    stale_doc_proj: &Value,
    (refreshed, v2_target_hash): (&Value, &str),
    ctx: &crate::sync::mutations::ContainerMutationContext<'_>,
    known_keks: &mut StringMap<zeroize::Zeroizing<[u8; 32]>>,
) -> Result<DocumentPushOutcome, SyncError> {
    let (db, rng, held, clock) = env.parts();
    let crypto = &PureRustBulkCrypto;
    let update_id = "22222222-2222-4222-8222-222222222222";
    queue_local_note_update(db, "local-note-1", update_id, ctx.now_iso);

    let proj_for_retry = refreshed.clone();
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
        sync_ok_resp(&did_push, update_id, "0/100")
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
    let mut ports = SyncLanePorts::new(db, &mut c_push, crypto, rng, held);
    push_note_with_heal(
        &mut ports,
        "local-note-1",
        &frontier,
        stale_doc_proj.clone(),
        ctx,
        known_keks,
    )
}
