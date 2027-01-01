//! Fixture builder for scripted-HTTP [`super::export::ExportProvenanceBundleStepMachine`] tests.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::similar_names
)]

use std::collections::BTreeMap;

use loro::LoroDoc;
use serde_json::{Value, json};
use tearleads_core::canonical::{KeyingHashDomain, StringMap};
use tearleads_core::encode_lower_hex;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::identity::user_identity_bundle_fingerprint;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::keying::enums::ManagedPrincipalKind;
use tearleads_core::pqc::{ml_dsa87_keygen, ml_kem1024_keygen};
use tearleads_core::transparency::{
    DocumentContentKeyBundleLeaf, TransparencyLeaf, TransparencyManifestObjectKind,
    TransparencyTrustManifest, ed25519_public_key_from_seed,
};
use zeroize::Zeroizing;

use super::test_fixture::{
    ALICE_ID, API_ORIGIN, DEV_A_ID, DEV_B_ID, DOC_ID, DeviceLinkInput, ORG_ID, U1_ID, U2_ID,
    build_root_pop_part_for_user, hash_canonical_domain, make_device_link,
    sign_witnessed_checkpoint,
};
use super::test_fixture_updates::{
    EncryptedUpdateWireInput, PeerClaimInsertInput, PolicyStateFixtureInput,
    SignedPolicyStateFixture, access_manifest_head_leaf, build_encrypted_update_wire,
    build_signed_policy_state, sign_and_insert_peer_claim,
};
use super::witness_bound_tests::build_local_trust_manifest;
use crate::blobs::PureRustBulkCrypto;
use crate::sync::crypto_dek_seal::{
    DocumentDekKeyringEntryInput, SealDocumentDekBridgeInput, seal_document_dek_keyring,
    seal_document_dek_predecessor_bridge,
};
use crate::sync::crypto_dek_wrap::{
    DocumentDekWrapTarget, SignedDocumentContentKeyBundleResult,
    compute_document_content_key_target_hash, sign_document_content_key_bundle,
    wrap_document_dek_for_container,
};
use crate::sync::crypto_kek::{
    compute_container_kek_material_id, derive_container_kek_wrapping_key_pair,
};
use crate::sync::crypto_kek_wrap::{
    compute_container_kek_recipient_target_hash, compute_container_key_epoch_hash,
};
use crate::sync::crypto_records::derive_document_content_key_commitment;
use crate::sync::mutations::author::{
    ContainerMutationAuthor, GroupPrincipalPolicyRef, UserEncryptionTarget,
};
use crate::sync::mutations::wraps::{build_container_group_wrap, build_container_user_wrap};
use crate::sync::mutations::{
    AccessEventSignInput, build_container_key_epoch_json, derive_container_manifest_from_state,
    derive_document_link_set_manifest_from_state, sign_access_event,
};
use crate::sync::projections_wire::to_served_access_manifest_bundle;
use crate::test_support::TestRng;

pub(super) const BOB_ID: &str = "88888888-8888-4888-8888-888888888888";
const BOB_DEV_ID: &str = "99999999-9999-4999-8999-999999999999";
const CTR_ID: &str = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const GRP_ID: &str = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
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
    pub(super) org_policy_v1: Value,
    pub(super) grp_policy_v1: Value,
    pub(super) grp_policy_v2: Value,
    pub(super) grp_policy_ref: GroupPrincipalPolicyRef,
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
    let (pop_json, pop_leaf) =
        build_root_pop_part_for_user(user_id, &root_pub, &root_sec, &rec_pub);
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

struct ExportPolicies {
    org_v1: SignedPolicyStateFixture,
    grp_v1: SignedPolicyStateFixture,
    grp_v2: SignedPolicyStateFixture,
    grp_policy_ref: GroupPrincipalPolicyRef,
}

fn build_export_policies(alice: &UserWorld, bob: &UserWorld) -> ExportPolicies {
    let mk_pol = |kind, id, ver, prev: Option<&str>| {
        build_signed_policy_state(&PolicyStateFixtureInput {
            principal_type: kind,
            principal_id: id,
            version: ver,
            prev_state_hash: prev,
            signer_device_id: &alice.dev_signer_id,
            signer_pub: &alice.dev_pub,
            signer_sec: &alice.dev_sec,
            enc_pub: &alice.enc_pub,
        })
    };
    let org_v1 = mk_pol(ManagedPrincipalKind::Organization, ORG_ID, 1, None);
    let grp_v1 = mk_pol(ManagedPrincipalKind::Group, GRP_ID, 1, None);
    let grp_v2 = mk_pol(
        ManagedPrincipalKind::Group,
        GRP_ID,
        2,
        Some(&grp_v1.state_hash),
    );
    let mut member_identities = StringMap::new();
    member_identities.insert(
        BOB_ID.to_owned(),
        user_identity_bundle_fingerprint(API_ORIGIN, BOB_ID, &bob.root_pub, &bob.rec_pub),
    );
    let grp_policy_ref = GroupPrincipalPolicyRef {
        principal_id: GRP_ID.to_owned(),
        version: 2,
        key_epoch: 1,
        state_hash: grp_v2.state_hash.clone(),
        key_fingerprint: alice.enc_fp.clone(),
        encapsulation_public_key_b64: encode_canonical_base64(&alice.enc_pub),
        member_user_ids: vec![BOB_ID.to_owned()],
        member_identities,
        historical_heads: Vec::new(),
    };
    ExportPolicies {
        org_v1,
        grp_v1,
        grp_v2,
        grp_policy_ref,
    }
}

struct ExportAccessBundles {
    ctr_manifest_hash: String,
    doc_manifest_hash: String,
    key_epoch_id: String,
    kek_pk_b64: String,
    ctr_bundle: Value,
    doc_bundle: Value,
    ctr_kek_json: Value,
}

fn build_doc_link_bundle(
    rng: &mut TestRng,
    author: &ContainerMutationAuthor,
    ctr_manifest_hash: &str,
) -> (String, Value) {
    let doc_body = json!({
        "blobRewraps": [], "eventType": "document.link",
        "containerId": CTR_ID, "containerManifestHash": ctr_manifest_hash,
    });
    let doc_ev = sign_access_event(
        rng,
        &AccessEventSignInput {
            object_kind: "document",
            object_id: DOC_ID,
            organization_id: ORG_ID,
            event_type: "document.link",
            previous_manifest_hash: None,
            dependency_manifest_hashes: &[ctr_manifest_hash.to_owned()],
            body: &doc_body,
            event_id: "00000000-0000-4000-8000-000000000502",
            signed_at: "2026-06-01T00:00:04.000Z",
        },
        author,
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
    (doc_man.manifest_hash, doc_bundle)
}

fn build_export_access_bundles(
    rng: &mut TestRng,
    author: &ContainerMutationAuthor,
    alice_target: &UserEncryptionTarget,
    grp_ref_head: &Value,
    grp_policy_ref: &GroupPrincipalPolicyRef,
) -> ExportAccessBundles {
    let kek = [0x55_u8; 32];
    let kek_pair = derive_container_kek_wrapping_key_pair(CTR_ID, &kek).unwrap();
    let kek_pk_b64 = encode_canonical_base64(&kek_pair.public_key);
    let key_epoch_id = compute_container_kek_material_id(CTR_ID, 1, &kek).unwrap();
    let user_head = alice_target.referenced_user_device_head_json();
    let grants = json!([
        { "subjectType": "group", "subjectId": GRP_ID, "accessLevel": "read" },
        { "subjectType": "user", "subjectId": ALICE_ID, "accessLevel": "admin" },
    ]);
    let ctr_body = json!({
        "eventType": "container.create", "parentContainerId": Value::Null,
        "parentManifestHash": Value::Null, "metadataDocumentId": format!("meta-{CTR_ID}"),
        "systemSlot": Value::Null, "containerKeyEpochId": key_epoch_id,
        "containerKeyPublicKey": kek_pk_b64, "directGrants": grants,
        "referencedPrincipalHeads": [grp_ref_head], "referencedUserDeviceHeads": [user_head],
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
        author,
    )
    .unwrap();
    let mut ctr_state = json!({
        "version": 1, "containerId": CTR_ID, "organizationId": ORG_ID, "epoch": 1,
        "previousManifestHash": Value::Null, "eventHash": ctr_ev.event_hash,
    });
    let state_obj = ctr_state.as_object_mut().unwrap();
    state_obj.extend(ctr_body.as_object().unwrap().clone());
    state_obj.remove("eventType");
    let ctr_man = derive_container_manifest_from_state(&ctr_state).unwrap();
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
        alice_target,
        &kek,
    )
    .unwrap();
    let (g_wrap, g_target) = build_container_group_wrap(
        rng,
        &key_epoch_id,
        &ctr_man.manifest_hash,
        grp_policy_ref,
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
        "keyTargetHash": compute_container_kek_recipient_target_hash(&json!([g_target, u_target])).unwrap(),
        "parentContainerKeyEpochId": Value::Null,
        "recipientTargets": [g_target, u_target], "wraps": [g_wrap, u_wrap],
    });
    let (doc_manifest_hash, doc_bundle) =
        build_doc_link_bundle(rng, author, &ctr_man.manifest_hash);
    ExportAccessBundles {
        ctr_manifest_hash: ctr_man.manifest_hash,
        doc_manifest_hash,
        key_epoch_id,
        kek_pk_b64,
        ctr_bundle,
        doc_bundle,
        ctr_kek_json,
    }
}

struct ExportCkbs {
    dek2: [u8; 32],
    comm1: String,
    comm2: String,
    ckb1: SignedDocumentContentKeyBundleResult,
    ckb2: SignedDocumentContentKeyBundleResult,
    bridge_json: Value,
    keyring_json: Value,
    dek2_wrap_target_ref: Value,
    dek2_wrap_json: Value,
    target_hash: String,
}

fn sign_export_ckb(
    rng: &mut TestRng,
    alice: &UserWorld,
    (doc_mh, ctr_mh): (&str, &str),
    (epoch, comm, signed_at): (u64, &str, &str),
    (bridge_hash, keyring_hash): (Value, Value),
) -> SignedDocumentContentKeyBundleResult {
    sign_document_content_key_bundle(
        rng,
        &json!({
            "version": 1, "documentId": DOC_ID, "organizationId": ORG_ID,
            "linkSetManifestHash": doc_mh,
            "openingContainerManifestHashes": [ctr_mh],
            "authorizingManifestHashes": [ctr_mh],
            "contentKeyEpoch": epoch, "contentKeyCommitment": comm,
            "predecessorBridgeHash": bridge_hash, "sealedKeyringHash": keyring_hash,
            "signerUserId": ALICE_ID, "signerDeviceId": alice.dev_signer_id,
            "signerKeyFingerprint": alice.dev_fp, "signedAt": signed_at,
        }),
        &alice.dev_sec,
    )
    .unwrap()
}

fn build_export_ckbs(
    rng: &mut TestRng,
    alice: &UserWorld,
    access: &ExportAccessBundles,
) -> ExportCkbs {
    let (dek1, dek2) = ([0x81_u8; 32], [0x92_u8; 32]);
    let comm1 = derive_document_content_key_commitment(DOC_ID, 1, &dek1).unwrap();
    let comm2 = derive_document_content_key_commitment(DOC_ID, 2, &dek2).unwrap();
    let mhs = (
        access.doc_manifest_hash.as_str(),
        access.ctr_manifest_hash.as_str(),
    );
    let ckb1 = sign_export_ckb(
        rng,
        alice,
        mhs,
        (1, &comm1, "2026-06-01T00:00:05.000Z"),
        (Value::Null, Value::Null),
    );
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
    let ckb2 = sign_export_ckb(
        rng,
        alice,
        mhs,
        (2, &comm2, "2026-06-01T00:00:06.000Z"),
        (Value::String(bridge_hash), Value::String(keyring_hash)),
    );
    let dek2_wrap = wrap_document_dek_for_container(
        rng,
        &DocumentDekWrapTarget {
            document_id: DOC_ID,
            content_key_epoch: 2,
            container_id: CTR_ID,
            container_manifest_hash: &access.ctr_manifest_hash,
            container_key_epoch_id: &access.key_epoch_id,
            container_key_epoch: 1,
            container_public_key_b64: &access.kek_pk_b64,
        },
        &dek2,
    )
    .unwrap();
    let dek2_wrap_target_ref = dek2_wrap.target_ref_json();
    let target_hash =
        compute_document_content_key_target_hash(&json!([dek2_wrap_target_ref])).unwrap();
    ExportCkbs {
        dek2,
        comm1,
        comm2,
        ckb1,
        ckb2,
        bridge_json,
        keyring_json,
        dek2_wrap_target_ref,
        dek2_wrap_json: dek2_wrap.to_json(),
        target_hash,
    }
}

fn build_export_proj_batch(
    access: &ExportAccessBundles,
    policies: &ExportPolicies,
    ckbs: &ExportCkbs,
) -> Value {
    let mut bundles = serde_json::Map::new();
    bundles.insert(
        access.doc_manifest_hash.clone(),
        to_served_access_manifest_bundle(&access.doc_bundle).unwrap(),
    );
    bundles.insert(
        access.ctr_manifest_hash.clone(),
        to_served_access_manifest_bundle(&access.ctr_bundle).unwrap(),
    );
    let mut policy_by_org = serde_json::Map::new();
    policy_by_org.insert(
        ORG_ID.to_owned(),
        json!({
            "organization": { "head": policies.org_v1.referenced_head, "grant": "grant-org-1" },
            "groups": [{ "head": policies.grp_v2.referenced_head, "grant": "grant-grp-1" }],
            "organizationPayloads": [],
        }),
    );
    json!({
        "bundles": bundles, "omittedBundles": [],
        "policyEvidenceByOrganization": policy_by_org,
        "results": [{
            "documentId": DOC_ID,
            "projection": {
                "documentId": DOC_ID, "organizationId": ORG_ID,
                "documentManifest": access.doc_manifest_hash,
                "documentManifestHistory": [], "documentContainerManifestHistory": [],
                "documentManifestContainerPaths": [[access.ctr_manifest_hash]],
                "authorizingContainerPaths": [{
                    "containerId": CTR_ID, "organizationId": ORG_ID,
                    "parentContainerId": Value::Null,
                    "metadataDocumentId": format!("meta-{CTR_ID}"),
                    "path": [access.ctr_manifest_hash], "containerKeks": [access.ctr_kek_json],
                }],
                "linkedContainerPublicPaths": [],
                "documentKekTargets": {
                    "documentId": DOC_ID, "linkSetManifestHash": access.doc_manifest_hash,
                    "documentKeyTargetHash": ckbs.target_hash,
                    "linkedContainerManifestHashes": [access.ctr_manifest_hash],
                    "linkedContainerKeyEpochIds": [access.key_epoch_id],
                    "targets": [ckbs.dek2_wrap_target_ref],
                },
                "contentKeyBundle": {
                    "documentId": DOC_ID, "contentKeyEpoch": 2, "contentKeyCommitment": ckbs.comm2,
                    "linkSetManifestHash": access.doc_manifest_hash, "targetHash": ckbs.target_hash,
                    "signedBundle": ckbs.ckb2.signed_bundle, "bundleHash": ckbs.ckb2.bundle_hash,
                    "predecessorBridge": ckbs.bridge_json, "sealedKeyring": ckbs.keyring_json,
                    "targets": [ckbs.dek2_wrap_json],
                },
            },
        }],
    })
}

fn build_export_transparency_state(
    leaves: &[TransparencyLeaf],
) -> (
    TransparencyTrustManifest,
    String,
    Value,
    Vec<[u8; 32]>,
    BTreeMap<String, usize>,
) {
    let (log_pub, log_sec) = ml_dsa87_keygen(&[0x01; 32]).unwrap();
    let wit_seed = [0x02_u8; 32];
    let wit_pub = ed25519_public_key_from_seed(&wit_seed);
    let witnessed_cp = sign_witnessed_checkpoint(
        leaves,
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
    let (manifest, manifest_json) = build_local_trust_manifest(log_pub, &wit_pub);
    let cp_wire: Value = serde_json::from_str(&witnessed_cp.to_canonical_json().unwrap()).unwrap();
    (manifest, manifest_json, cp_wire, leaf_hashes, hash_to_idx)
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
    let policies = build_export_policies(&alice, &bob);
    let access = build_export_access_bundles(
        rng,
        &author,
        &alice_target,
        &policies.grp_v2.referenced_head,
        &policies.grp_policy_ref,
    );
    let ckbs = build_export_ckbs(rng, &alice, &access);
    let (u1_wire, u1_leaf, u2_wire, u2_leaf) = build_two_updates(
        rng,
        &ckbs.dek2,
        &alice,
        &bob,
        &access.doc_manifest_hash,
        &ckbs.target_hash,
    );
    let proj_batch = build_export_proj_batch(&access, &policies, &ckbs);

    let mut leaves = Vec::new();
    leaves.extend(alice.leaves.clone());
    leaves.extend(bob.leaves.clone());
    leaves.extend([
        policies.org_v1.leaf,
        policies.grp_v1.leaf,
        policies.grp_v2.leaf,
        access_manifest_head_leaf(
            TransparencyManifestObjectKind::Container,
            CTR_ID,
            1,
            None,
            access.ctr_manifest_hash,
        ),
        access_manifest_head_leaf(
            TransparencyManifestObjectKind::Document,
            DOC_ID,
            1,
            None,
            access.doc_manifest_hash.clone(),
        ),
        TransparencyLeaf::DocumentContentKeyBundle(DocumentContentKeyBundleLeaf {
            document_id: DOC_ID.to_owned(),
            organization_id: ORG_ID.to_owned(),
            content_key_epoch: 1,
            prev_hash: None,
            bundle_hash: ckbs.ckb1.bundle_hash.clone(),
            link_set_manifest_hash: access.doc_manifest_hash.clone(),
            content_key_commitment: ckbs.comm1,
        }),
        TransparencyLeaf::DocumentContentKeyBundle(DocumentContentKeyBundleLeaf {
            document_id: DOC_ID.to_owned(),
            organization_id: ORG_ID.to_owned(),
            content_key_epoch: 2,
            prev_hash: Some(ckbs.ckb1.bundle_hash),
            bundle_hash: ckbs.ckb2.bundle_hash,
            link_set_manifest_hash: access.doc_manifest_hash,
            content_key_commitment: ckbs.comm2,
        }),
        u1_leaf,
        u2_leaf,
    ]);

    let (manifest, manifest_json, cp_wire, leaf_hashes, hash_to_idx) =
        build_export_transparency_state(&leaves);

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
        org_policy_v1: policies.org_v1.state_value,
        grp_policy_v1: policies.grp_v1.state_value,
        grp_policy_v2: policies.grp_v2.state_value,
        grp_policy_ref: policies.grp_policy_ref,
        ckb1_signed_bundle: ckbs.ckb1.signed_bundle,
        ckb2_signed_bundle: ckbs.ckb2.signed_bundle,
        u1_wire,
        u2_wire,
    }
}

struct ExportUpdateSpec<'a> {
    prior_bytes: Option<&'a [u8]>,
    export_from: &'a loro::VersionVector,
    salt_byte: u8,
    author_user_id: &'a str,
    author: &'a UserWorld,
    insert: (usize, &'a str),
    update_id: &'a str,
    sequence: u64,
    prev_wh_hash: Option<&'a str>,
    signed_at: &'a str,
}

fn build_two_updates(
    rng: &mut TestRng,
    dek2: &[u8; 32],
    alice: &UserWorld,
    bob: &UserWorld,
    doc_mh: &str,
    target_hash: &str,
) -> (Value, TransparencyLeaf, Value, TransparencyLeaf) {
    let mut build_one = |spec: &ExportUpdateSpec<'_>| {
        let doc = LoroDoc::new();
        if let Some(prev) = spec.prior_bytes {
            doc.import(prev).unwrap();
        }
        let _ = sign_and_insert_peer_claim(
            &doc,
            &PeerClaimInsertInput {
                salt_byte: spec.salt_byte,
                author_user_id: spec.author_user_id,
                author_device_id: &spec.author.dev_signer_id,
                author_pub: &spec.author.dev_pub,
                author_sec: &spec.author.dev_sec,
                signed_at: spec.signed_at,
                forge_signature: false,
            },
        );
        let (pos, text) = spec.insert;
        doc.get_text("body").insert(pos, text).unwrap();
        doc.commit();
        let bytes = doc
            .export(loro::ExportMode::updates(spec.export_from))
            .unwrap();
        let vv = doc.oplog_vv();
        let (wire, wh_hash, leaf) = build_encrypted_update_wire(
            rng,
            &EncryptedUpdateWireInput {
                dek: dek2,
                writer_device_id: &alice.dev_signer_id,
                writer_fp: &alice.dev_fp,
                writer_sec: &alice.dev_sec,
                update_id: spec.update_id,
                sequence: spec.sequence,
                prev_wh_hash: spec.prev_wh_hash,
                doc_mh,
                target_hash,
                loro_bytes: &bytes,
                full_frontier: &vv,
                signed_at: spec.signed_at,
            },
        );
        (wire, wh_hash, leaf, bytes, vv)
    };

    let empty_vv = loro::VersionVector::new();
    let (u1_wire, u1_wh_hash, u1_leaf, u1_bytes, u1_vv) = build_one(&ExportUpdateSpec {
        prior_bytes: None,
        export_from: &empty_vv,
        salt_byte: 0xa1,
        author_user_id: ALICE_ID,
        author: alice,
        insert: (0, "alice"),
        update_id: U1_ID,
        sequence: 1,
        prev_wh_hash: None,
        signed_at: "2026-06-01T00:01:00.000Z",
    });
    let (u2_wire, _, u2_leaf, _, _) = build_one(&ExportUpdateSpec {
        prior_bytes: Some(&u1_bytes),
        export_from: &u1_vv,
        salt_byte: 0xb2,
        author_user_id: BOB_ID,
        author: bob,
        insert: (5, "+bob"),
        update_id: U2_ID,
        sequence: 2,
        prev_wh_hash: Some(&u1_wh_hash),
        signed_at: "2026-06-01T00:02:00.000Z",
    });
    (u1_wire, u1_leaf, u2_wire, u2_leaf)
}
