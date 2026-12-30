//! Fixture builder for scripted-HTTP [`super::export::ExportProvenanceBundleStepMachine`] tests.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::similar_names,
    clippy::too_many_lines
)]

use std::collections::BTreeMap;

use loro::LoroDoc;
use serde_json::{Value, json};
use tearleads_core::canonical::KeyingHashDomain;
use tearleads_core::encode_lower_hex;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::identity::user_identity_bundle_fingerprint;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::keying::document::peer_claim::{
    DOCUMENT_PEER_CLAIM_VERSION, DocumentPeerClaimPayload, derive_peer_claim_peer_id,
    encode_signed_document_peer_claim, peer_claim_metadata_key, sign_document_peer_claim,
};
use tearleads_core::pqc::{ml_dsa87_keygen, ml_kem1024_keygen};
use tearleads_core::transparency::{
    AccessManifestHeadLeaf, DocumentContentHeadLeaf, DocumentContentKeyBundleLeaf,
    GenesisSnapshotAnchor, PinnedWitnessKey, TRANSPARENCY_TRUST_MANIFEST_VERSION,
    TransparencyDeploymentTier, TransparencyLeaf, TransparencyManifestObjectKind,
    TransparencyTrustManifest, TrustedTransparencyLog, UnsignedRootIdentityPop,
    WitnessCosignatureAlgorithm, compute_committed_version_vector_hash,
    ed25519_public_key_from_seed, serialize_transparency_trust_manifest, sign_root_identity_pop,
};
use zeroize::Zeroizing;

use super::test_fixture::{
    ALICE_ID, API_ORIGIN, DEV_A_ID, DEV_B_ID, DOC_ID, DeviceLinkInput, LOG_ID, ORG_ID, U1_ID,
    U2_ID, WITNESS_ID, hash_canonical_domain, make_device_link, sign_canonical_domain,
    sign_witnessed_checkpoint,
};
use crate::blobs::PureRustBulkCrypto;
use crate::crdt::document_shape::DOCUMENT_METADATA_MAP_KEY;
use crate::crdt::get_import_blob_metadata;
use crate::sync::crypto_dek_seal::{
    DocumentDekKeyringEntryInput, SealDocumentDekBridgeInput, seal_document_dek_keyring,
    seal_document_dek_predecessor_bridge,
};
use crate::sync::crypto_dek_wrap::{
    DocumentDekWrapTarget, compute_document_content_key_target_hash,
    sign_document_content_key_bundle, wrap_document_dek_for_container,
};
use crate::sync::crypto_kek::{
    compute_container_kek_material_id, derive_container_kek_wrapping_key_pair,
};
use crate::sync::crypto_kek_wrap::{
    compute_container_kek_recipient_target_hash, compute_container_key_epoch_hash,
};
use crate::sync::crypto_records::{
    CONTENT_RECORD_ENCRYPTION_SUITE, DocumentUpdateRecordMeta,
    derive_document_content_key_commitment, encrypt_document_loro_update,
};
use crate::sync::mutations::author::{ContainerMutationAuthor, UserEncryptionTarget};
use crate::sync::mutations::wraps::build_container_user_wrap;
use crate::sync::mutations::{
    AccessEventSignInput, build_container_key_epoch_json, derive_container_manifest_from_state,
    derive_document_link_set_manifest_from_state, sign_access_event,
};
use crate::sync::projections_wire::to_served_access_manifest_bundle;
use crate::test_support::TestRng;

pub(super) const BOB_ID: &str = "88888888-8888-4888-8888-888888888888";
const BOB_DEV_ID: &str = "99999999-9999-4999-8999-999999999999";
const CTR_ID: &str = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
pub(super) const NOW_ISO: &str = "2026-06-01T00:03:05.000Z";
pub(super) const NOW_MS: u64 = 1_780_272_185_000;
pub(super) const WIT_TS: u64 = 1_780_272_180;

pub(super) struct UserWorld {
    pub(super) root_pub: Vec<u8>,
    pub(super) rec_pub: Vec<u8>,
    pub(super) pop_json: String,
    pub(super) links: Vec<String>,
    pub(super) dev_signer_id: String,
    pub(super) dev_pub: Vec<u8>,
    pub(super) dev_sec: Vec<u8>,
    pub(super) dev_fp: String,
    pub(super) enc_pub: Vec<u8>,
    pub(super) enc_sec: Vec<u8>,
    pub(super) enc_fp: String,
    pub(super) head_state_hash: String,
    pub(super) leaves: Vec<TransparencyLeaf>,
}

pub(super) struct ExportTestWorld {
    pub(super) alice: UserWorld,
    pub(super) bob: UserWorld,
    pub(super) author: ContainerMutationAuthor,
    pub(super) manifest: TransparencyTrustManifest,
    pub(super) manifest_json: String,
    pub(super) cp_wire: Value,
    pub(super) leaf_hashes: Vec<[u8; 32]>,
    pub(super) hash_to_idx: BTreeMap<String, usize>,
    pub(super) proj_batch: Value,
    pub(super) ckb1_signed_bundle: Value,
    pub(super) ckb2_signed_bundle: Value,
    pub(super) u1_wire: Value,
    pub(super) u2_wire: Value,
}

fn build_user_world(
    seed: u8,
    user_id: &str,
    dev_id: &str,
    extra_dev_id: Option<&str>,
) -> UserWorld {
    let (root_pub, root_sec) = ml_dsa87_keygen(&[seed; 32]).unwrap();
    let (rec_pub, _) = ml_kem1024_keygen(&[seed.wrapping_add(1); 64]).unwrap();
    let (dev_pub, dev_sec) = ml_dsa87_keygen(&[seed.wrapping_add(2); 32]).unwrap();
    let (dev_kem_pub, _) = ml_kem1024_keygen(&[seed.wrapping_add(3); 64]).unwrap();
    let (enc_pub, enc_sec) = ml_kem1024_keygen(&[seed.wrapping_add(4); 64]).unwrap();
    let root_sig_fp = encode_lower_hex(&sha256_bytes(&root_pub));
    let root_rec_fp = encode_lower_hex(&sha256_bytes(&rec_pub));
    let dev_fp = encode_lower_hex(&sha256_bytes(&dev_pub));
    let enc_fp = encode_lower_hex(&sha256_bytes(&enc_pub));
    let bundle_fp = user_identity_bundle_fingerprint(API_ORIGIN, user_id, &root_pub, &rec_pub);
    let pop = sign_root_identity_pop(
        UnsignedRootIdentityPop {
            user_id: user_id.to_owned(),
            identity_trust_domain: API_ORIGIN.to_owned(),
            root_signing_key_fingerprint: root_sig_fp.clone(),
            root_recovery_key_fingerprint: root_rec_fp.clone(),
            identity_bundle_fingerprint: bundle_fp,
            signed_at: "2026-06-01T00:00:00.000Z".to_owned(),
        },
        &root_sec,
        &[],
        true,
    )
    .unwrap();
    let pop_json = pop.to_canonical_json().unwrap();
    let pop_leaf = tearleads_core::transparency::verify_root_identity_pop(
        &pop_json,
        &root_pub,
        &rec_pub,
        API_ORIGIN,
        Some(user_id),
    )
    .unwrap()
    .to_transparency_leaf();
    let (link1, hash1, leaf1) = make_device_link(&DeviceLinkInput {
        user_id,
        root_sig_fp: &root_sig_fp,
        root_rec_fp: &root_rec_fp,
        root_sk: &root_sec,
        version: 1,
        key_epoch: 1,
        prev_state_hash: None,
        devices: &[(dev_id, &dev_pub, &dev_kem_pub, "2026-06-01T00:00:01.000Z")],
        added_keys: &[(dev_id, &dev_pub, &dev_kem_pub)],
        enc_pk: &enc_pub,
        key_epoch_opened: true,
    });
    let mut links = vec![link1];
    let mut leaves = vec![pop_leaf, leaf1];
    let mut head_state_hash = hash1.clone();
    if let Some(dev2_id) = extra_dev_id {
        let (dev2_pub, _) = ml_dsa87_keygen(&[seed.wrapping_add(5); 32]).unwrap();
        let (dev2_kem, _) = ml_kem1024_keygen(&[seed.wrapping_add(6); 64]).unwrap();
        let (link2, hash2, leaf2) = make_device_link(&DeviceLinkInput {
            user_id,
            root_sig_fp: &root_sig_fp,
            root_rec_fp: &root_rec_fp,
            root_sk: &root_sec,
            version: 2,
            key_epoch: 1,
            prev_state_hash: Some(&hash1),
            devices: &[
                (dev_id, &dev_pub, &dev_kem_pub, "2026-06-01T00:00:01.000Z"),
                (dev2_id, &dev2_pub, &dev2_kem, "2026-06-01T00:00:02.000Z"),
            ],
            added_keys: &[(dev2_id, &dev2_pub, &dev2_kem)],
            enc_pk: &enc_pub,
            key_epoch_opened: false,
        });
        links.push(link2);
        leaves.push(leaf2);
        head_state_hash = hash2;
    }
    UserWorld {
        root_pub,
        rec_pub,
        pop_json,
        links,
        dev_signer_id: format!("device:{dev_id}:{hash1}"),
        dev_pub,
        dev_sec,
        dev_fp,
        enc_pub,
        enc_sec,
        enc_fp,
        head_state_hash,
        leaves,
    }
}

struct EncryptedUpdateWireInput<'a> {
    dek: &'a [u8; 32],
    alice: &'a UserWorld,
    update_id: &'a str,
    sequence: u64,
    prev_wh_hash: Option<&'a str>,
    doc_mh: &'a str,
    target_hash: &'a str,
    loro_bytes: &'a [u8],
    full_frontier: &'a loro::VersionVector,
    signed_at: &'a str,
}

fn build_encrypted_update_wire(
    rng: &mut TestRng,
    input: &EncryptedUpdateWireInput<'_>,
) -> (Value, String, TransparencyLeaf) {
    let meta_blob = get_import_blob_metadata(input.loro_bytes).unwrap();
    let rec_meta = DocumentUpdateRecordMeta {
        organization_id: ORG_ID,
        document_id: DOC_ID,
        content_key_epoch: 2,
        update_id: input.update_id,
        partial_start_vv: &meta_blob.partial_start_version_vector,
        partial_end_vv: &meta_blob.partial_end_version_vector,
        dependency_vv: &meta_blob.dependency_version_vector,
    };
    let enc = encrypt_document_loro_update(
        &PureRustBulkCrypto,
        rng,
        input.dek,
        &rec_meta,
        input.loro_bytes,
    )
    .unwrap();
    let wh_unsigned = json!({
        "accessManifestHash": input.doc_mh,
        "ciphertextHash": enc.ciphertext_hash,
        "contentKeyEpoch": 2,
        "contentRecordId": input.update_id,
        "dependencyManifestHashes": [],
        "encryptionSuite": CONTENT_RECORD_ENCRYPTION_SUITE,
        "metadataHash": enc.metadata_hash,
        "nonceDomainHash": enc.nonce_domain_hash,
        "objectId": DOC_ID,
        "objectKind": "document",
        "organizationId": ORG_ID,
        "signedAt": input.signed_at,
        "targetHash": input.target_hash,
        "version": 1,
        "writerDeviceId": input.alice.dev_signer_id,
        "writerKeyFingerprint": input.alice.dev_fp,
        "writerUserId": ALICE_ID,
    });
    let mut wh_signed = wh_unsigned.clone();
    wh_signed["signature"] = Value::String(sign_canonical_domain(
        KeyingHashDomain::WriteHeaderSigning,
        &wh_unsigned,
        &input.alice.dev_sec,
    ));
    let wh_hash = hash_canonical_domain(KeyingHashDomain::WriteHeader, &wh_signed);
    let owned_vv: Vec<(String, u32)> = input
        .full_frontier
        .iter()
        .map(|(&p, &c)| (p.to_string(), u32::try_from(c).unwrap()))
        .collect();
    let vv_refs: Vec<(&str, u32)> = owned_vv.iter().map(|(p, c)| (p.as_str(), *c)).collect();
    let cvv = compute_committed_version_vector_hash(ORG_ID, DOC_ID, &vv_refs).unwrap();
    let leaf = TransparencyLeaf::DocumentContentHead(DocumentContentHeadLeaf {
        document_id: DOC_ID.to_owned(),
        organization_id: ORG_ID.to_owned(),
        sequence: input.sequence,
        prev_hash: input.prev_wh_hash.map(ToOwned::to_owned),
        write_header_hash: wh_hash.clone(),
        committed_version_vector_hash: cvv.clone(),
    });
    let wire = json!({
        "id": input.update_id,
        "createdAt": input.signed_at,
        "partialStartVersionVector": meta_blob.partial_start_version_vector,
        "partialEndVersionVector": meta_blob.partial_end_version_vector,
        "dependencyVersionVector": meta_blob.dependency_version_vector,
        "plaintextHash": enc.plaintext_hash,
        "encryptedData": enc.encrypted_data,
        "writeHeader": wh_signed,
        "contentHead": {
            "sequence": input.sequence,
            "prevHash": input.prev_wh_hash,
            "committedVersionVectorHash": cvv,
        },
    });
    (wire, wh_hash, leaf)
}

pub(super) fn build_export_test_world(rng: &mut TestRng) -> ExportTestWorld {
    let alice = build_user_world(0x21, ALICE_ID, DEV_A_ID, Some(DEV_B_ID));
    let bob = build_user_world(0x31, BOB_ID, BOB_DEV_ID, None);
    let author = ContainerMutationAuthor {
        organization_id: ORG_ID.to_owned(),
        signer_user_id: ALICE_ID.to_owned(),
        signer_device_id: alice.dev_signer_id.clone(),
        signer_public_key: alice.dev_pub.clone(),
        signer_secret_key: Zeroizing::new(alice.dev_sec.clone()),
    };
    let alice_target = UserEncryptionTarget {
        user_id: ALICE_ID.to_owned(),
        user_device_state_hash: alice.head_state_hash.clone(),
        user_key_epoch: 1,
        public_key: alice.enc_pub.clone(),
        key_fingerprint: alice.enc_fp.clone(),
    };

    let kek = [0x55_u8; 32];
    let kek_pair = derive_container_kek_wrapping_key_pair(CTR_ID, &kek).unwrap();
    let kek_pk_b64 = encode_canonical_base64(&kek_pair.public_key);
    let key_epoch_id = compute_container_kek_material_id(CTR_ID, 1, &kek).unwrap();
    let user_head = alice_target.referenced_user_device_head_json();
    let grants = json!([{
        "subjectType": "user", "subjectId": ALICE_ID, "accessLevel": "admin",
    }]);
    let ctr_body = json!({
        "eventType": "container.create", "parentContainerId": Value::Null,
        "parentManifestHash": Value::Null, "metadataDocumentId": format!("meta-{CTR_ID}"),
        "systemSlot": Value::Null, "containerKeyEpochId": key_epoch_id,
        "containerKeyPublicKey": kek_pk_b64, "directGrants": grants,
        "referencedPrincipalHeads": [], "referencedUserDeviceHeads": [user_head],
    });
    let ctr_ev = sign_access_event(
        rng,
        &AccessEventSignInput {
            object_kind: "container",
            object_id: CTR_ID,
            organization_id: ORG_ID,
            event_type: "container.create",
            previous_manifest_hash: None,
            dependency_manifest_hashes: &[],
            body: &ctr_body,
            event_id: "00000000-0000-4000-8000-000000000501",
            signed_at: "2026-06-01T00:00:03.000Z",
        },
        &author,
    )
    .unwrap();
    let ctr_man = derive_container_manifest_from_state(&json!({
        "version": 1, "containerId": CTR_ID, "organizationId": ORG_ID, "epoch": 1,
        "previousManifestHash": Value::Null, "eventHash": ctr_ev.event_hash,
        "parentContainerId": Value::Null, "parentManifestHash": Value::Null,
        "metadataDocumentId": format!("meta-{CTR_ID}"), "systemSlot": Value::Null,
        "containerKeyEpochId": key_epoch_id, "containerKeyPublicKey": kek_pk_b64,
        "directGrants": grants, "referencedPrincipalHeads": [],
        "referencedUserDeviceHeads": [user_head],
    }))
    .unwrap();
    let key_epoch = build_container_key_epoch_json(
        CTR_ID,
        &key_epoch_id,
        1,
        &ctr_man.manifest_hash,
        &ctr_ev.event_hash,
        None,
    );
    let (u_wrap, _, u_target) = build_container_user_wrap(
        rng,
        &key_epoch_id,
        &ctr_man.manifest_hash,
        &alice_target,
        &kek,
    )
    .unwrap();
    let ctr_bundle = json!({
        "event": { "body": ctr_body, "event": ctr_ev.event, "eventHash": ctr_ev.event_hash },
        "manifest": ctr_man.manifest, "manifestHash": ctr_man.manifest_hash, "state": ctr_man.state,
    });
    let ctr_kek_json = json!({
        "containerId": CTR_ID, "accessManifestHash": ctr_man.manifest_hash,
        "containerKeyEpoch": 1, "containerKeyEpochId": key_epoch_id,
        "containerManifestHistory": [], "keyEpoch": key_epoch,
        "keyEpochHash": compute_container_key_epoch_hash(&key_epoch).unwrap(),
        "keyring": Value::Null,
        "keyTargetHash": compute_container_kek_recipient_target_hash(&json!([u_target])).unwrap(),
        "parentContainerKeyEpochId": Value::Null,
        "recipientTargets": [u_target], "wraps": [u_wrap],
    });

    let doc_body = json!({
        "blobRewraps": [], "eventType": "document.link",
        "containerId": CTR_ID, "containerManifestHash": ctr_man.manifest_hash,
    });
    let doc_ev = sign_access_event(
        rng,
        &AccessEventSignInput {
            object_kind: "document",
            object_id: DOC_ID,
            organization_id: ORG_ID,
            event_type: "document.link",
            previous_manifest_hash: None,
            dependency_manifest_hashes: std::slice::from_ref(&ctr_man.manifest_hash),
            body: &doc_body,
            event_id: "00000000-0000-4000-8000-000000000502",
            signed_at: "2026-06-01T00:00:04.000Z",
        },
        &author,
    )
    .unwrap();
    let doc_man = derive_document_link_set_manifest_from_state(&json!({
        "version": 1, "documentId": DOC_ID, "organizationId": ORG_ID, "epoch": 1,
        "previousManifestHash": Value::Null, "eventHash": doc_ev.event_hash,
        "linkedContainerIds": [CTR_ID],
    }))
    .unwrap();
    let doc_bundle = json!({
        "event": { "body": doc_body, "event": doc_ev.event, "eventHash": doc_ev.event_hash },
        "manifest": doc_man.manifest, "manifestHash": doc_man.manifest_hash, "state": doc_man.state,
    });

    let (dek1, dek2) = ([0x81_u8; 32], [0x92_u8; 32]);
    let comm1 = derive_document_content_key_commitment(DOC_ID, 1, &dek1).unwrap();
    let comm2 = derive_document_content_key_commitment(DOC_ID, 2, &dek2).unwrap();
    let ckb1 = sign_document_content_key_bundle(
        rng,
        &json!({
            "version": 1, "documentId": DOC_ID, "organizationId": ORG_ID,
            "linkSetManifestHash": doc_man.manifest_hash,
            "openingContainerManifestHashes": [ctr_man.manifest_hash],
            "authorizingManifestHashes": [ctr_man.manifest_hash],
            "contentKeyEpoch": 1, "contentKeyCommitment": comm1,
            "predecessorBridgeHash": Value::Null, "sealedKeyringHash": Value::Null,
            "signerUserId": ALICE_ID, "signerDeviceId": alice.dev_signer_id,
            "signerKeyFingerprint": alice.dev_fp, "signedAt": "2026-06-01T00:00:05.000Z",
        }),
        &alice.dev_sec,
    )
    .unwrap();
    let bridge_json = seal_document_dek_predecessor_bridge(
        &PureRustBulkCrypto,
        rng,
        &SealDocumentDekBridgeInput {
            document_id: DOC_ID,
            predecessor_epoch: 1,
            predecessor_commitment: &comm1,
            predecessor_dek: &dek1,
            successor_epoch: 2,
            successor_commitment: &comm2,
            successor_dek: &dek2,
        },
    )
    .unwrap()
    .to_json();
    let bridge_hash = hash_canonical_domain(
        KeyingHashDomain::DocumentContentKeyPredecessorBridge,
        &bridge_json,
    );
    let keyring_json = seal_document_dek_keyring(
        &PureRustBulkCrypto,
        rng,
        DOC_ID,
        2,
        &comm2,
        &dek2,
        &[DocumentDekKeyringEntryInput {
            content_key_epoch: 1,
            content_key_commitment: comm1.clone(),
            key_material: Zeroizing::new(dek1),
        }],
    )
    .unwrap()
    .to_json();
    let keyring_hash =
        hash_canonical_domain(KeyingHashDomain::DocumentContentKeyKeyring, &keyring_json);
    let ckb2 = sign_document_content_key_bundle(
        rng,
        &json!({
            "version": 1, "documentId": DOC_ID, "organizationId": ORG_ID,
            "linkSetManifestHash": doc_man.manifest_hash,
            "openingContainerManifestHashes": [ctr_man.manifest_hash],
            "authorizingManifestHashes": [ctr_man.manifest_hash],
            "contentKeyEpoch": 2, "contentKeyCommitment": comm2,
            "predecessorBridgeHash": bridge_hash, "sealedKeyringHash": keyring_hash,
            "signerUserId": ALICE_ID, "signerDeviceId": alice.dev_signer_id,
            "signerKeyFingerprint": alice.dev_fp, "signedAt": "2026-06-01T00:00:06.000Z",
        }),
        &alice.dev_sec,
    )
    .unwrap();
    let dek2_wrap = wrap_document_dek_for_container(
        rng,
        &DocumentDekWrapTarget {
            document_id: DOC_ID,
            content_key_epoch: 2,
            container_id: CTR_ID,
            container_manifest_hash: &ctr_man.manifest_hash,
            container_key_epoch_id: &key_epoch_id,
            container_key_epoch: 1,
            container_public_key_b64: &kek_pk_b64,
        },
        &dek2,
    )
    .unwrap();
    let target_hash =
        compute_document_content_key_target_hash(&json!([dek2_wrap.target_ref_json()])).unwrap();

    let (u1_wire, u1_leaf, u2_wire, u2_leaf) = build_two_updates(
        rng,
        &dek2,
        &alice,
        &bob,
        &doc_man.manifest_hash,
        &target_hash,
    );

    let mut leaves = Vec::new();
    leaves.extend(alice.leaves.clone());
    leaves.extend(bob.leaves.clone());
    leaves.push(TransparencyLeaf::AccessManifestHead(
        AccessManifestHeadLeaf {
            object_kind: TransparencyManifestObjectKind::Container,
            object_id: CTR_ID.to_owned(),
            organization_id: ORG_ID.to_owned(),
            epoch: 1,
            prev_hash: None,
            manifest_hash: ctr_man.manifest_hash.clone(),
        },
    ));
    leaves.push(TransparencyLeaf::AccessManifestHead(
        AccessManifestHeadLeaf {
            object_kind: TransparencyManifestObjectKind::Document,
            object_id: DOC_ID.to_owned(),
            organization_id: ORG_ID.to_owned(),
            epoch: 1,
            prev_hash: None,
            manifest_hash: doc_man.manifest_hash.clone(),
        },
    ));
    leaves.push(TransparencyLeaf::DocumentContentKeyBundle(
        DocumentContentKeyBundleLeaf {
            document_id: DOC_ID.to_owned(),
            organization_id: ORG_ID.to_owned(),
            content_key_epoch: 1,
            prev_hash: None,
            bundle_hash: ckb1.bundle_hash.clone(),
            link_set_manifest_hash: doc_man.manifest_hash.clone(),
            content_key_commitment: comm1,
        },
    ));
    leaves.push(TransparencyLeaf::DocumentContentKeyBundle(
        DocumentContentKeyBundleLeaf {
            document_id: DOC_ID.to_owned(),
            organization_id: ORG_ID.to_owned(),
            content_key_epoch: 2,
            prev_hash: Some(ckb1.bundle_hash),
            bundle_hash: ckb2.bundle_hash.clone(),
            link_set_manifest_hash: doc_man.manifest_hash.clone(),
            content_key_commitment: comm2.clone(),
        },
    ));
    leaves.push(u1_leaf);
    leaves.push(u2_leaf);

    let (log_pub, log_sec) = ml_dsa87_keygen(&[0x01; 32]).unwrap();
    let wit_seed = [0x02_u8; 32];
    let wit_pub = ed25519_public_key_from_seed(&wit_seed);
    let witnessed_cp = sign_witnessed_checkpoint(
        &leaves,
        leaves.len(),
        &log_pub,
        &log_sec,
        &wit_seed,
        WIT_TS,
        "2026-06-01T00:03:00.000Z",
    );
    let leaf_hashes: Vec<[u8; 32]> = leaves.iter().map(|l| l.leaf_hash().unwrap()).collect();
    let hash_to_idx: BTreeMap<String, usize> = leaf_hashes
        .iter()
        .enumerate()
        .map(|(i, h)| (encode_lower_hex(h), i))
        .collect();
    let manifest = TransparencyTrustManifest {
        version: TRANSPARENCY_TRUST_MANIFEST_VERSION,
        tier: TransparencyDeploymentTier::Local,
        global_log: TrustedTransparencyLog {
            log_id: LOG_ID.to_owned(),
            log_ml_dsa87_public_key: log_pub,
            c2sp_ed25519_public_key: None,
            genesis_anchor: GenesisSnapshotAnchor::greenfield(),
            witnesses: vec![PinnedWitnessKey {
                witness_id: WITNESS_ID.to_owned(),
                algorithm: WitnessCosignatureAlgorithm::Ed25519CosignatureV1,
                public_key: wit_pub.to_vec(),
            }],
            required_witnesses: 1,
            max_colluding_faults: 0,
        },
        org_shards: BTreeMap::new(),
    };
    let manifest_json = serialize_transparency_trust_manifest(&manifest).unwrap();
    let cp_wire: Value = serde_json::from_str(&witnessed_cp.to_canonical_json().unwrap()).unwrap();

    let mut bundles = serde_json::Map::new();
    bundles.insert(
        doc_man.manifest_hash.clone(),
        to_served_access_manifest_bundle(&doc_bundle).unwrap(),
    );
    bundles.insert(
        ctr_man.manifest_hash.clone(),
        to_served_access_manifest_bundle(&ctr_bundle).unwrap(),
    );
    let mut policy_by_org = serde_json::Map::new();
    policy_by_org.insert(ORG_ID.to_owned(), json!({ "organizationPayloads": [] }));
    let proj_batch = json!({
        "bundles": bundles, "omittedBundles": [],
        "policyEvidenceByOrganization": policy_by_org,
        "results": [{
            "documentId": DOC_ID,
            "projection": {
                "documentId": DOC_ID, "organizationId": ORG_ID,
                "documentManifest": doc_man.manifest_hash,
                "documentManifestHistory": [], "documentContainerManifestHistory": [],
                "documentManifestContainerPaths": [[ctr_man.manifest_hash]],
                "authorizingContainerPaths": [{
                    "containerId": CTR_ID, "organizationId": ORG_ID,
                    "parentContainerId": Value::Null,
                    "metadataDocumentId": format!("meta-{CTR_ID}"),
                    "path": [ctr_man.manifest_hash], "containerKeks": [ctr_kek_json],
                }],
                "linkedContainerPublicPaths": [],
                "documentKekTargets": {
                    "documentId": DOC_ID, "linkSetManifestHash": doc_man.manifest_hash,
                    "documentKeyTargetHash": target_hash,
                    "linkedContainerManifestHashes": [ctr_man.manifest_hash],
                    "linkedContainerKeyEpochIds": [key_epoch_id],
                    "targets": [dek2_wrap.target_ref_json()],
                },
                "contentKeyBundle": {
                    "documentId": DOC_ID, "contentKeyEpoch": 2, "contentKeyCommitment": comm2,
                    "linkSetManifestHash": doc_man.manifest_hash, "targetHash": target_hash,
                    "signedBundle": ckb2.signed_bundle, "bundleHash": ckb2.bundle_hash,
                    "predecessorBridge": bridge_json, "sealedKeyring": keyring_json,
                    "targets": [dek2_wrap.to_json()],
                },
            },
        }],
    });

    ExportTestWorld {
        alice,
        bob,
        author,
        manifest,
        manifest_json,
        cp_wire,
        leaf_hashes,
        hash_to_idx,
        proj_batch,
        ckb1_signed_bundle: ckb1.signed_bundle,
        ckb2_signed_bundle: ckb2.signed_bundle,
        u1_wire,
        u2_wire,
    }
}

fn build_two_updates(
    rng: &mut TestRng,
    dek2: &[u8; 32],
    alice: &UserWorld,
    bob: &UserWorld,
    doc_mh: &str,
    target_hash: &str,
) -> (Value, TransparencyLeaf, Value, TransparencyLeaf) {
    let salt_a = encode_lower_hex(&[0xa1; 16]);
    let peer_a = derive_peer_claim_peer_id(&alice.dev_pub, DOC_ID, &salt_a).unwrap();
    let doc_a = LoroDoc::new();
    doc_a.set_peer_id(peer_a).unwrap();
    let claim_a = sign_document_peer_claim(
        DocumentPeerClaimPayload {
            version: DOCUMENT_PEER_CLAIM_VERSION,
            document_id: DOC_ID.to_owned(),
            peer_id: peer_a.to_string(),
            peer_salt: salt_a,
            author_user_id: ALICE_ID.to_owned(),
            author_device_id: alice.dev_signer_id.clone(),
            author_key_fingerprint: alice.dev_fp.clone(),
            signed_at: "2026-06-01T00:01:00.000Z".to_owned(),
        },
        &alice.dev_pub,
        &alice.dev_sec,
        &[],
        true,
    )
    .unwrap();
    doc_a
        .get_map(DOCUMENT_METADATA_MAP_KEY)
        .insert(
            &peer_claim_metadata_key(peer_a),
            encode_signed_document_peer_claim(&claim_a).unwrap(),
        )
        .unwrap();
    doc_a.get_text("body").insert(0, "alice").unwrap();
    doc_a.commit();
    let u1_bytes = doc_a
        .export(loro::ExportMode::updates(&loro::VersionVector::new()))
        .unwrap();
    let u1_vv = doc_a.oplog_vv();
    let (u1_wire, u1_wh_hash, u1_leaf) = build_encrypted_update_wire(
        rng,
        &EncryptedUpdateWireInput {
            dek: dek2,
            alice,
            update_id: U1_ID,
            sequence: 1,
            prev_wh_hash: None,
            doc_mh,
            target_hash,
            loro_bytes: &u1_bytes,
            full_frontier: &u1_vv,
            signed_at: "2026-06-01T00:01:00.000Z",
        },
    );

    let salt_b = encode_lower_hex(&[0xb2; 16]);
    let peer_b = derive_peer_claim_peer_id(&bob.dev_pub, DOC_ID, &salt_b).unwrap();
    let doc_b = LoroDoc::new();
    doc_b.import(&u1_bytes).unwrap();
    doc_b.set_peer_id(peer_b).unwrap();
    let claim_b = sign_document_peer_claim(
        DocumentPeerClaimPayload {
            version: DOCUMENT_PEER_CLAIM_VERSION,
            document_id: DOC_ID.to_owned(),
            peer_id: peer_b.to_string(),
            peer_salt: salt_b,
            author_user_id: BOB_ID.to_owned(),
            author_device_id: bob.dev_signer_id.clone(),
            author_key_fingerprint: bob.dev_fp.clone(),
            signed_at: "2026-06-01T00:02:00.000Z".to_owned(),
        },
        &bob.dev_pub,
        &bob.dev_sec,
        &[],
        true,
    )
    .unwrap();
    doc_b
        .get_map(DOCUMENT_METADATA_MAP_KEY)
        .insert(
            &peer_claim_metadata_key(peer_b),
            encode_signed_document_peer_claim(&claim_b).unwrap(),
        )
        .unwrap();
    doc_b.get_text("body").insert(5, "+bob").unwrap();
    doc_b.commit();
    let u2_bytes = doc_b.export(loro::ExportMode::updates(&u1_vv)).unwrap();
    let (u2_wire, _, u2_leaf) = build_encrypted_update_wire(
        rng,
        &EncryptedUpdateWireInput {
            dek: dek2,
            alice,
            update_id: U2_ID,
            sequence: 2,
            prev_wh_hash: Some(&u1_wh_hash),
            doc_mh,
            target_hash,
            loro_bytes: &u2_bytes,
            full_frontier: &doc_b.oplog_vv(),
            signed_at: "2026-06-01T00:02:00.000Z",
        },
    );
    (u1_wire, u1_leaf, u2_wire, u2_leaf)
}
