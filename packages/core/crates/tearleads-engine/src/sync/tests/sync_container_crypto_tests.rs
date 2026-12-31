#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::ports::RngPort;
use tearleads_core::canonical::StringMap;
use tearleads_core::canonical::StringSet;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::keying::{KeyingRefusalKind, KeyingVerificationCode};
use zeroize::Zeroizing;

use super::sync_container_test_helpers::{
    DynamicMockHttp, UserActor, authed_mock_client, make_ctx, make_root_plan, signer_keys_for,
};
use crate::blobs::PureRustBulkCrypto;
use crate::sync::SyncError;
use crate::sync::crypto_dek::{
    DocumentDekPredecessorBridgeInput, derive_document_content_key_commitment,
    open_document_dek_keyring, open_document_dek_predecessor_bridge,
    unwrap_document_dek_from_targets,
};
use crate::sync::crypto_dek_seal::{
    DocumentDekKeyringEntryInput, SealDocumentDekBridgeInput, seal_document_dek_keyring,
    seal_document_dek_predecessor_bridge,
};
use crate::sync::crypto_dek_wrap::{
    DocumentDekWrapTarget, compute_document_content_key_target_hash,
    compute_document_dek_bridge_hash, compute_document_dek_keyring_hash,
    sign_document_content_key_bundle, wrap_document_dek_for_container,
};
use crate::sync::crypto_kek::{
    ContainerKekPredecessorBridgeInput, compute_container_kek_material_id,
    derive_container_kek_wrapping_key_pair, open_container_kek_keyring,
    open_container_kek_predecessor_bridge,
};
use crate::sync::crypto_kek_seal::{
    ContainerKekKeyringEntryInput, SealContainerKekBridgeInput,
    assert_override_matches_signed_lineage, seal_container_kek_keyring,
    seal_container_kek_predecessor_bridge, verify_container_kek_keyring_entries_for_seal,
};
use crate::sync::crypto_kek_wrap::{
    compute_container_kek_keyring_hash, compute_container_kek_predecessor_bridge_hash,
    unwrap_container_kek_from_wrap, wrap_container_kek_for_recipient,
};
use crate::sync::ids::{DocumentId, OrganizationId};
use crate::sync::mutations::{ChildContainerCreateInput, recite_held_descendants};
use crate::sync::proj::projections_bundle_parse::parse_document_content_key_bundle_wire;
use crate::sync::proj::projections_logs_parse::parse_optional_document_dek_keyring;
use crate::sync::projections::{
    DocumentDekRecoveryInput, recover_document_dek_epochs,
    verify_signed_document_content_key_bundle,
};
use crate::sync::recipient_checkpoints::RecipientCheckpoints;
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db};

#[test]
fn container_kek_keyring_bridge_and_recipient_wrap_roundtrip() {
    let crypto = PureRustBulkCrypto;
    let mut rng = TestRng(3);
    let cid = "ctr-crypto-1";
    let kek1 = Zeroizing::new([0x11_u8; 32]);
    let kek2 = Zeroizing::new([0x22_u8; 32]);
    let kek3 = Zeroizing::new([0x33_u8; 32]);
    let ep1 = compute_container_kek_material_id(cid, 1, &kek1).unwrap();
    let ep2 = compute_container_kek_material_id(cid, 2, &kek2).unwrap();
    let ep3 = compute_container_kek_material_id(cid, 3, &kek3).unwrap();

    let bridge12 = seal_container_kek_predecessor_bridge(
        &crypto,
        &mut rng,
        &SealContainerKekBridgeInput {
            container_id: cid,
            predecessor_key_epoch: 1,
            predecessor_epoch_id: &ep1,
            predecessor_kek: &kek1,
            successor_key_epoch: 2,
            successor_epoch_id: &ep2,
            successor_kek: &kek2,
        },
    )
    .unwrap();
    let opened_pred = open_container_kek_predecessor_bridge(
        &crypto,
        &ContainerKekPredecessorBridgeInput {
            container_id: cid,
            predecessor_key_epoch: 1,
            predecessor_epoch_id: &ep1,
            successor_key_epoch: 2,
            successor_epoch_id: &ep2,
            iv_b64: &bridge12.iv,
            wrapped_key_b64: &bridge12.wrapped_key,
        },
        &kek2,
    )
    .unwrap();
    assert_eq!(*opened_pred, *kek1);
    assert_eq!(
        compute_container_kek_predecessor_bridge_hash(&bridge12.to_json())
            .unwrap()
            .len(),
        64
    );

    let entries = vec![
        ContainerKekKeyringEntryInput {
            container_key_epoch_id: ep1.clone(),
            key_material: kek1.clone(),
        },
        ContainerKekKeyringEntryInput {
            container_key_epoch_id: ep2.clone(),
            key_material: kek2.clone(),
        },
    ];
    let keyring =
        seal_container_kek_keyring(&crypto, &mut rng, cid, 3, &kek3, &ep3, &entries).unwrap();
    let reopened = open_container_kek_keyring(&crypto, &keyring, 3, &kek3).unwrap();
    assert_eq!(reopened.len(), 2);
    assert_eq!(reopened[0].container_key_epoch_id, ep1);
    assert_eq!(*reopened[0].key_material, *kek1);
    assert_eq!(reopened[1].container_key_epoch_id, ep2);
    assert_eq!(*reopened[1].key_material, *kek2);
    assert_eq!(
        compute_container_kek_keyring_hash(&keyring.to_json())
            .unwrap()
            .len(),
        64
    );

    let alice = UserActor::new(&mut rng, "org-1", "alice", "dev-1");
    let wrapped =
        wrap_container_kek_for_recipient(&mut rng, &alice.target.public_key, &kek3).unwrap();
    assert_eq!(wrapped.key_fingerprint, alice.target.key_fingerprint);
    let unwrapped = unwrap_container_kek_from_wrap(
        &alice.kem_sk,
        &wrapped.key_fingerprint,
        &wrapped.kem_ciphertext_b64,
        &wrapped.wrapped_key_b64,
    )
    .unwrap();
    assert_eq!(*unwrapped, *kek3);
}

#[test]
fn container_kek_seal_and_override_lineage_refusals() {
    let crypto = PureRustBulkCrypto;
    let mut rng = TestRng(7);
    let cid = "ctr-refusal-1";
    let kek1 = Zeroizing::new([0x41_u8; 32]);
    let kek2 = Zeroizing::new([0x42_u8; 32]);
    let ep1 = compute_container_kek_material_id(cid, 1, &kek1).unwrap();
    let ep2 = compute_container_kek_material_id(cid, 2, &kek2).unwrap();

    // Key reuse in predecessor bridge MUST be refused with KeyEpochReuse.
    let reuse_err = seal_container_kek_predecessor_bridge(
        &crypto,
        &mut rng,
        &SealContainerKekBridgeInput {
            container_id: cid,
            predecessor_key_epoch: 1,
            predecessor_epoch_id: &ep1,
            predecessor_kek: &kek1,
            successor_key_epoch: 2,
            successor_epoch_id: &ep1,
            successor_kek: &kek1,
        },
    )
    .unwrap_err();
    assert!(matches!(
        reuse_err,
        SyncError::Keying(r) if matches!(r.kind, KeyingRefusalKind::Verification(KeyingVerificationCode::KeyEpochReuse))
    ));

    // Override omitting a signed-lineage epoch -> ContainerKeyringOverrideStale (retryable, NOT Keying).
    let signed_lineage: StringSet = [ep1.clone(), ep2.clone()].into_iter().collect();
    let stale_entries = vec![ContainerKekKeyringEntryInput {
        container_key_epoch_id: ep1.clone(),
        key_material: kek1.clone(),
    }];
    assert!(matches!(
        assert_override_matches_signed_lineage(&stale_entries, &signed_lineage),
        Err(SyncError::ContainerKeyringOverrideStale)
    ));

    // Override naming an outside-lineage epoch -> Keying(ObjectMismatch) tampering refusal.
    let rogue_kek = Zeroizing::new([0x99_u8; 32]);
    let rogue_ep = compute_container_kek_material_id(cid, 2, &rogue_kek).unwrap();
    let forged_entries = vec![
        ContainerKekKeyringEntryInput {
            container_key_epoch_id: ep1.clone(),
            key_material: kek1.clone(),
        },
        ContainerKekKeyringEntryInput {
            container_key_epoch_id: rogue_ep,
            key_material: rogue_kek,
        },
    ];
    let forged_err =
        assert_override_matches_signed_lineage(&forged_entries, &signed_lineage).unwrap_err();
    assert!(matches!(
        forged_err,
        SyncError::Keying(r) if matches!(r.kind, KeyingRefusalKind::Verification(KeyingVerificationCode::ObjectMismatch))
    ));

    // Corrupt material commitment in keyring entries -> Keying(HashMismatch).
    let bad_material = vec![ContainerKekKeyringEntryInput {
        container_key_epoch_id: ep1,
        key_material: kek2,
    }];
    let hash_err =
        verify_container_kek_keyring_entries_for_seal(cid, &bad_material, &StringSet::new())
            .unwrap_err();
    assert!(matches!(
        hash_err,
        SyncError::Keying(r) if matches!(r.kind, KeyingRefusalKind::Verification(KeyingVerificationCode::HashMismatch))
    ));
}

#[test]
fn document_dek_wrap_bridge_keyring_signed_bundle_and_recovery_roundtrip() {
    let crypto = PureRustBulkCrypto;
    let mut rng = TestRng(19);
    let alice = UserActor::new(&mut rng, "org-1", "alice", "dev-1");
    let doc_id = "doc-crypto-1";
    let ctr_id = "ctr-doc-1";
    let ctr_mh = "a".repeat(64);
    let ls_mh = "b".repeat(64);
    let ctr_kek = Zeroizing::new([0x55_u8; 32]);
    let ctr_ep_id = compute_container_kek_material_id(ctr_id, 1, &ctr_kek).unwrap();
    let ctr_pair = derive_container_kek_wrapping_key_pair(ctr_id, &ctr_kek).unwrap();
    let ctr_pk_b64 = encode_canonical_base64(&ctr_pair.public_key);

    let dek1 = Zeroizing::new([0x61_u8; 32]);
    let dek2 = Zeroizing::new([0x62_u8; 32]);
    let comm1 = derive_document_content_key_commitment(doc_id, 1, &dek1).unwrap();
    let comm2 = derive_document_content_key_commitment(doc_id, 2, &dek2).unwrap();

    let env2 = wrap_document_dek_for_container(
        &mut rng,
        &DocumentDekWrapTarget {
            document_id: doc_id,
            content_key_epoch: 2,
            container_id: ctr_id,
            container_manifest_hash: &ctr_mh,
            container_key_epoch_id: &ctr_ep_id,
            container_key_epoch: 1,
            container_public_key_b64: &ctr_pk_b64,
        },
        &dek2,
    )
    .unwrap();
    // Strict schema check: wrappingMetadata has ONLY { suite, kemCipherText } (no version).
    let wm_obj = env2.wrapping_metadata.as_object().unwrap();
    assert_eq!(wm_obj.len(), 2);
    assert!(wm_obj.contains_key("suite"));
    assert!(wm_obj.contains_key("kemCipherText"));

    let mut keks_map = StringMap::new();
    keks_map.insert(ctr_ep_id, ctr_kek);
    let targets_vec = vec![env2.to_json()];
    let unwrapped_dek2 =
        unwrap_document_dek_from_targets(doc_id, 2, &comm2, Some(&targets_vec), &keks_map)
            .unwrap()
            .unwrap();
    assert_eq!(*unwrapped_dek2, *dek2);

    let bridge = seal_document_dek_predecessor_bridge(
        &crypto,
        &mut rng,
        &SealDocumentDekBridgeInput {
            document_id: doc_id,
            predecessor_epoch: 1,
            predecessor_commitment: &comm1,
            predecessor_dek: &dek1,
            successor_epoch: 2,
            successor_commitment: &comm2,
            successor_dek: &dek2,
        },
    )
    .unwrap();
    let opened_bridge = open_document_dek_predecessor_bridge(
        &crypto,
        &DocumentDekPredecessorBridgeInput {
            document_id: doc_id,
            predecessor_epoch: 1,
            predecessor_commitment: &comm1,
            successor_epoch: 2,
            successor_commitment: &comm2,
            iv_b64: &bridge.iv,
            wrapped_key_b64: &bridge.wrapped_key,
        },
        &dek2,
    )
    .unwrap();
    assert_eq!(*opened_bridge, *dek1);

    verify_dek_keyring_signed_bundle_and_recovery(
        &mut rng,
        &alice,
        doc_id,
        &ctr_mh,
        &ls_mh,
        &dek1,
        &dek2,
        &comm1,
        &comm2,
        &env2,
        &bridge.to_json(),
        &keks_map,
    );
}

#[allow(clippy::too_many_arguments)]
fn verify_dek_keyring_signed_bundle_and_recovery(
    rng: &mut TestRng,
    alice: &UserActor,
    doc_id: &str,
    ctr_mh: &str,
    ls_mh: &str,
    dek1: &Zeroizing<[u8; 32]>,
    dek2: &Zeroizing<[u8; 32]>,
    comm1: &str,
    comm2: &str,
    env2: &crate::sync::crypto_dek_wrap::DocumentContentKeyTargetEnvelopeWire,
    bridge_json: &serde_json::Value,
    keks_map: &StringMap<Zeroizing<[u8; 32]>>,
) {
    let crypto = &PureRustBulkCrypto;
    let keyring = seal_document_dek_keyring(
        crypto,
        rng,
        doc_id,
        2,
        comm2,
        dek2,
        &[DocumentDekKeyringEntryInput {
            content_key_epoch: 1,
            content_key_commitment: comm1.to_owned(),
            key_material: dek1.clone(),
        }],
    )
    .unwrap();
    let reopened =
        open_document_dek_keyring(crypto, doc_id, 2, comm2, &keyring.iv, &keyring.sealed, dek2)
            .unwrap();
    assert_eq!(reopened.len(), 1);
    assert_eq!(*reopened[0].key_material, **dek1);

    let keyring_json = keyring.to_json();
    let signed = sign_document_content_key_bundle(
        rng,
        &json!({
            "version": 1,
            "documentId": doc_id,
            "organizationId": "org-1",
            "linkSetManifestHash": ls_mh,
            "openingContainerManifestHashes": [ctr_mh],
            "authorizingManifestHashes": [ctr_mh],
            "contentKeyEpoch": 2,
            "contentKeyCommitment": comm2,
            "predecessorBridgeHash": compute_document_dek_bridge_hash(bridge_json).unwrap(),
            "sealedKeyringHash": compute_document_dek_keyring_hash(&keyring_json).unwrap(),
            "signerUserId": alice.author.signer_user_id,
            "signerDeviceId": alice.author.signer_device_id,
            "signerKeyFingerprint": alice.author.signer_key_fingerprint(),
            "signedAt": "2026-04-01T00:00:00.000Z",
        }),
        &alice.author.signer_secret_key,
    )
    .unwrap();
    let target_hash =
        compute_document_content_key_target_hash(&json!([env2.target_ref_json()])).unwrap();
    let bundle_resp = json!({
        "documentId": doc_id,
        "contentKeyEpoch": 2,
        "contentKeyCommitment": comm2,
        "linkSetManifestHash": ls_mh,
        "targetHash": target_hash,
        "targets": [env2.to_json()],
        "predecessorBridge": bridge_json,
        "sealedKeyring": keyring_json,
        "signedBundle": signed.signed_bundle,
    });
    let bundle_wire = parse_document_content_key_bundle_wire(&bundle_resp).unwrap();
    let verified = verify_signed_document_content_key_bundle(
        &bundle_wire,
        &alice.author.signer_public_key,
        OrganizationId::new("org-1"),
        true,
    )
    .unwrap();
    assert_eq!(verified.content_key_epoch, 2);
    assert_eq!(verified.bundle_hash, signed.bundle_hash);

    let keyring = parse_optional_document_dek_keyring(Some(&keyring_json));
    let recovered = recover_document_dek_epochs(
        crypto,
        &DocumentDekRecoveryInput {
            document_id: DocumentId::new(doc_id),
            current_epoch: 2,
            current_dek: dek2,
            current_commitment: comm2,
            current_keyring: keyring.as_ref(),
            log_epochs: &[],
            container_keks_by_epoch_id: keks_map,
        },
    )
    .unwrap();
    assert_eq!(**recovered.by_epoch.get(&1).unwrap(), **dek1);
    assert_eq!(**recovered.by_epoch.get(&2).unwrap(), **dek2);

    let mut rnd = [0_u8; 32];
    rng.fill_bytes(&mut rnd).unwrap();
    let entry = ContainerKekKeyringEntryInput {
        container_key_epoch_id: "ep".to_owned(),
        key_material: Zeroizing::new(rnd),
    };
    assert!(format!("{entry:?}").contains("[REDACTED]"));
    assert!(format!("{:?}", alice.author).contains("[REDACTED]"));
}

#[test]
fn child_create_input_debug_redacts_known_keks_and_recite_rejects_malformed() {
    let dir = TempTestDir::new("ctr-r8-redaction");
    let mut db = open_chacha_db(&dir, "client.db", 18);
    let mut rng = TestRng(141);
    let alice = UserActor::new(&mut rng, "org-1", "alice", "dev-a");
    let root = make_root_plan(&mut rng, "org-1", "ctr-root", &alice);
    let caller_keys = alice.caller_keys();
    let group_policies = StringMap::new();
    let known_keks = StringMap::from([("ep-canary".to_owned(), Zeroizing::new([0xDE_u8; 32]))]);
    let child_input = ChildContainerCreateInput {
        container_id: Some("ctr-child"),
        metadata_document_id: Some("meta-child"),
        system_slot: None,
        parent_projection: &root.writer_projection,
        initial_group_grants: &[],
        author: &alice.author,
        caller_keys: &caller_keys,
        group_policies: &group_policies,
        known_keks: &known_keks,
        signed_at: "2026-04-01T00:00:00.000Z",
        checkpoints: &RecipientCheckpoints::none(),
    };
    let debug_str = format!("{child_input:?}");
    assert!(debug_str.contains("known_keks_count: 1"));
    assert!(!debug_str.contains("222, 222, 222"));

    let user_targets = StringMap::new();
    let signer_keys = signer_keys_for(&[&alice]);
    let ctx = make_ctx(
        &alice,
        &caller_keys,
        &user_targets,
        &group_policies,
        &signer_keys,
    );
    let clock = FixedClock(18_000);
    let mut http_noop = DynamicMockHttp::new(|req| panic!("unexpected HTTP {}", req.url));
    let mut client = authed_mock_client(&mut http_noop, &clock);

    // Malformed candidate missing containerId or path MUST fail hard (never silently skipped).
    let mut no_cid = root.writer_projection;
    no_cid.as_object_mut().unwrap().remove("containerId");
    assert!(matches!(
        recite_held_descendants(
            &mut db,
            &mut client,
            &mut rng,
            crate::sync::mutations::ContainerProjectionSliceWire::from_slice(&[no_cid]),
            &ctx,
        ),
        Err(SyncError::Protocol(_))
    ));
    assert!(matches!(
        recite_held_descendants(
            &mut db,
            &mut client,
            &mut rng,
            crate::sync::mutations::ContainerProjectionSliceWire::from_slice(&[json!({})]),
            &ctx,
        ),
        Err(SyncError::Protocol(_))
    ));
}
