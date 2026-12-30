#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};

use super::sync_container_test_helpers::{
    DynamicMockHttp, SplitMixRng, UserActor, authed_mock_client,
};
use super::sync_document_stale_heal_tests::make_stale_doc_projection;
use super::sync_transport_tests::json_resp;
use crate::blobs::PureRustBulkCrypto;
use crate::sync::SyncError;
use crate::sync::crypto_dek_wrap::{
    compute_document_dek_keyring_hash, sign_document_content_key_bundle,
};
use crate::sync::document_stale_heal::{
    ResolvedStaleHealMaterial, plan_stale_document_content_key_heal,
};
use crate::sync::mutations::{
    ContainerMutationContext, ContainerRotationPlan, MetadataDocumentCreatePlan,
};
use crate::test_support::FixedClock;

#[allow(clippy::too_many_arguments)]
pub(crate) fn assert_corrupt_inline_keyring_fails_hard(
    rng: &mut SplitMixRng,
    clock: &FixedClock,
    alice: &UserActor,
    doc_plan: &MetadataDocumentCreatePlan,
    root_v3: &ContainerRotationPlan,
    healed2: &ResolvedStaleHealMaterial,
    ctx: &ContainerMutationContext<'_>,
    known_keks: &StringMap<zeroize::Zeroizing<[u8; 32]>>,
) {
    let crypto = &PureRustBulkCrypto;
    // 1) Unsigned sealedKeyring tampering must fail hard at verification with zero /dek-log calls.
    let mut bad_kr_bundle = healed2.response_bundle.clone();
    let mut raw_sealed =
        decode_canonical_base64(bad_kr_bundle["sealedKeyring"]["sealed"].as_str().unwrap())
            .unwrap();
    raw_sealed[0] ^= 0xFF;
    bad_kr_bundle["sealedKeyring"]["sealed"] = json!(encode_canonical_base64(&raw_sealed));
    let (unsigned_bad_proj, _) = make_stale_doc_projection(doc_plan, root_v3, 3, &bad_kr_bundle);
    let mut mem_db = tearleads_sqlite::NativeSqliteConnection::open_memory().unwrap();
    let mut http_forbid = DynamicMockHttp::new(|req| panic!("unexpected HTTP {}", req.url));
    let mut c_forbid = authed_mock_client(&mut http_forbid, clock);
    let err_unsigned = plan_stale_document_content_key_heal(
        &mut mem_db,
        &mut c_forbid,
        crypto,
        rng,
        &unsigned_bad_proj,
        &alice.author,
        ctx.caller_keys,
        known_keks,
        ctx.signer_public_keys,
        ctx.group_policies,
        ctx.now_iso,
    )
    .unwrap_err();
    assert!(
        matches!(&err_unsigned, SyncError::Keying(_) | SyncError::Crypto(_)),
        "expected signed keyring hash refusal without HTTP, got {err_unsigned:?}"
    );
    // 2) Re-signed poisoned sealedKeyring (#3588 Option C1): falls back to /dek-log, and fails
    // closed when /dek-log cannot recover prior epochs.
    let bad_kr_hash = compute_document_dek_keyring_hash(&bad_kr_bundle["sealedKeyring"]).unwrap();
    let mut unsigned_bad_kr = bad_kr_bundle["signedBundle"].clone();
    unsigned_bad_kr.as_object_mut().unwrap().remove("signature");
    unsigned_bad_kr["sealedKeyringHash"] = json!(bad_kr_hash);
    bad_kr_bundle["signedBundle"] =
        sign_document_content_key_bundle(rng, &unsigned_bad_kr, &alice.author.signer_secret_key)
            .unwrap()
            .signed_bundle;
    let (bad_kr_proj, _) = make_stale_doc_projection(doc_plan, root_v3, 3, &bad_kr_bundle);
    let did = doc_plan.document_id.clone();
    let ep1_comm = doc_plan.request["contentKeyBundle"]["contentKeyCommitment"].clone();
    let ep2_comm = healed2.content_key_commitment.clone();
    let mut http_empty_log = DynamicMockHttp::new(move |req| {
        assert!(req.url.contains("/dek-log"));
        json_resp(
            200,
            &json!({
                "documentId": did, "hasMore": false,
                "epochs": [
                    { "contentKeyEpoch": 1, "contentKeyCommitment": ep1_comm, "predecessorBridge": Value::Null, "sealedKeyring": Value::Null, "targets": [] },
                    { "contentKeyEpoch": 2, "contentKeyCommitment": ep2_comm, "predecessorBridge": Value::Null, "sealedKeyring": Value::Null, "targets": [] },
                ],
            }),
        )
    });
    let mut c_log = authed_mock_client(&mut http_empty_log, clock);
    let err = plan_stale_document_content_key_heal(
        &mut mem_db,
        &mut c_log,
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
        matches!(&err, SyncError::Crypto(m) if m.contains("missing epoch 1")),
        "got {err:?}"
    );
    assert_eq!(http_empty_log.requests.len(), 1);
}
