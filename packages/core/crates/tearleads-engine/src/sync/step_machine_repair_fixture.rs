//! Signed 3-level `[root, mid, leaf]` container & document projection fixture
//! builder for [`super::step_machine_repair_tests`].

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::similar_names,
    clippy::too_many_lines
)]

use serde_json::{Value, json};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::pqc::{ml_dsa87_keygen, ml_kem1024_keygen};
use zeroize::Zeroizing;

use crate::test_support::TestRng;

use super::crypto_dek::derive_document_content_key_commitment;
use super::crypto_dek_wrap::{
    DocumentDekWrapTarget, compute_document_content_key_target_hash,
    sign_document_content_key_bundle, wrap_document_dek_for_container,
};
use super::crypto_kek::{
    compute_container_kek_material_id, derive_container_kek_wrapping_key_pair,
};
use super::crypto_kek_wrap::{
    compute_container_kek_recipient_target_hash, compute_container_key_epoch_hash,
};
use super::hex_lower;
use super::mutations::author::{ContainerMutationAuthor, UserEncryptionTarget};
use super::mutations::wraps::{
    CallerUnwrapKeys, build_container_parent_wrap, build_container_user_wrap,
};
use super::mutations::{
    AccessEventSignInput, build_container_key_epoch_json, derive_container_manifest_from_state,
    derive_document_link_set_manifest_from_state, sign_access_event,
};
use super::projections_wire::to_served_access_manifest_bundle;

pub(super) struct TestActor {
    pub(super) author: ContainerMutationAuthor,
    pub(super) target: UserEncryptionTarget,
    pub(super) caller_keys: CallerUnwrapKeys,
    pub(super) signer_fp: String,
}

impl TestActor {
    pub(super) fn new(seed: u8, org_id: &str, user_id: &str, dev_id: &str) -> Self {
        let (pk, sk) = ml_dsa87_keygen(&[seed; 32]).unwrap();
        let (kem_pk, kem_sk) = ml_kem1024_keygen(&[seed.wrapping_add(1); 64]).unwrap();
        let signer_fp = hex_lower(&sha256_bytes(&pk));
        let kem_fp = hex_lower(&sha256_bytes(&kem_pk));
        let mut user_sks = tearleads_core::canonical::StringMap::new();
        user_sks.insert(kem_fp.clone(), Zeroizing::new(kem_sk));
        Self {
            author: ContainerMutationAuthor {
                organization_id: org_id.to_owned(),
                signer_user_id: user_id.to_owned(),
                signer_device_id: dev_id.to_owned(),
                signer_public_key: pk,
                signer_secret_key: Zeroizing::new(sk),
            },
            target: UserEncryptionTarget {
                user_id: user_id.to_owned(),
                user_device_state_hash: hex_lower(&sha256_bytes(b"dev-head-repair-test")),
                user_key_epoch: 1,
                public_key: kem_pk,
                key_fingerprint: kem_fp,
            },
            caller_keys: CallerUnwrapKeys {
                user_secret_keys_by_fingerprint: user_sks,
                group_secret_keys_by_epoch_id: tearleads_core::canonical::StringMap::new(),
            },
            signer_fp,
        }
    }
}

struct SignedLevel {
    id: String,
    manifest_hash: String,
    key_epoch_id: String,
    key_pk_b64: String,
    key_pk_fp: String,
    bundle: Value,
    kek_json: Value,
}

#[allow(clippy::too_many_arguments)]
fn build_signed_level(
    rng: &mut TestRng,
    actor: &TestActor,
    org_id: &str,
    cid: &str,
    event_id: &str,
    parent: Option<&SignedLevel>,
    parent_wrap_ref: Option<&SignedLevel>,
    kek_byte: u8,
) -> SignedLevel {
    let kek = [kek_byte; 32];
    let pair = derive_container_kek_wrapping_key_pair(cid, &kek).unwrap();
    let key_pk_b64 = encode_canonical_base64(&pair.public_key);
    let key_pk_fp = hex_lower(&sha256_bytes(&pair.public_key));
    let key_epoch_id = compute_container_kek_material_id(cid, 1, &kek).unwrap();
    let user_head = actor.target.referenced_user_device_head_json();
    let grants = json!([{
        "subjectType": "user", "subjectId": actor.author.signer_user_id, "accessLevel": "admin",
    }]);
    let deps: Vec<String> = parent
        .map(|p| vec![p.manifest_hash.clone()])
        .unwrap_or_default();
    let ctr_body = json!({
        "eventType": "container.create",
        "parentContainerId": parent.map(|p| p.id.as_str()),
        "parentManifestHash": parent.map(|p| p.manifest_hash.as_str()),
        "metadataDocumentId": format!("meta-{cid}"), "systemSlot": Value::Null,
        "containerKeyEpochId": key_epoch_id, "containerKeyPublicKey": key_pk_b64,
        "directGrants": grants, "referencedPrincipalHeads": [], "referencedUserDeviceHeads": [user_head],
    });
    let signed = sign_access_event(
        rng,
        &AccessEventSignInput {
            object_kind: "container",
            object_id: cid,
            organization_id: org_id,
            event_type: "container.create",
            previous_manifest_hash: None,
            dependency_manifest_hashes: &deps,
            body: &ctr_body,
            event_id,
            signed_at: "2026-04-07T00:00:00.000Z",
        },
        &actor.author,
    )
    .unwrap();
    let derived = derive_container_manifest_from_state(&json!({
        "version": 1, "containerId": cid, "organizationId": org_id, "epoch": 1,
        "previousManifestHash": Value::Null, "eventHash": signed.event_hash,
        "parentContainerId": parent.map(|p| p.id.as_str()),
        "parentManifestHash": parent.map(|p| p.manifest_hash.as_str()),
        "metadataDocumentId": format!("meta-{cid}"), "systemSlot": Value::Null,
        "containerKeyEpochId": key_epoch_id, "containerKeyPublicKey": key_pk_b64,
        "directGrants": grants, "referencedPrincipalHeads": [], "referencedUserDeviceHeads": [user_head],
    }))
    .unwrap();
    let wrap_parent = parent_wrap_ref.or(parent);
    let parent_ep_id = wrap_parent.map(|p| p.key_epoch_id.as_str());
    let key_epoch = build_container_key_epoch_json(
        cid,
        &key_epoch_id,
        1,
        &derived.manifest_hash,
        &signed.event_hash,
        parent_ep_id,
    );
    let mut wraps = Vec::new();
    let mut targets = Vec::new();
    if let Some(pw) = wrap_parent {
        let (w, t) = build_container_parent_wrap(
            rng,
            &key_epoch_id,
            &derived.manifest_hash,
            &pw.id,
            &pw.key_epoch_id,
            &pw.key_pk_fp,
            &pw.key_pk_b64,
            &kek,
        )
        .unwrap();
        wraps.push(w);
        targets.push(t);
    }
    let (u_wrap, _, u_target) = build_container_user_wrap(
        rng,
        &key_epoch_id,
        &derived.manifest_hash,
        &actor.target,
        &kek,
    )
    .unwrap();
    wraps.push(u_wrap);
    targets.push(u_target);
    let bundle = json!({
        "event": { "body": ctr_body, "event": signed.event, "eventHash": signed.event_hash },
        "manifest": derived.manifest, "manifestHash": derived.manifest_hash, "state": derived.state,
    });
    let kek_json = json!({
        "containerId": cid, "accessManifestHash": derived.manifest_hash,
        "containerKeyEpoch": 1, "containerKeyEpochId": key_epoch_id,
        "containerManifestHistory": [], "keyEpoch": key_epoch,
        "keyEpochHash": compute_container_key_epoch_hash(&key_epoch).unwrap(),
        "keyring": Value::Null,
        "keyTargetHash": compute_container_kek_recipient_target_hash(&Value::Array(targets.clone())).unwrap(),
        "parentContainerKeyEpochId": parent_ep_id,
        "recipientTargets": targets, "wraps": wraps,
    });
    SignedLevel {
        id: cid.to_owned(),
        manifest_hash: derived.manifest_hash,
        key_epoch_id,
        key_pk_b64,
        key_pk_fp,
        bundle,
        kek_json,
    }
}

pub(super) fn build_stale_ancestor_doc_fixture(
    rng: &mut TestRng,
    actor: &TestActor,
    org_id: &str,
    doc_id: &str,
    stale_content_key_bundle: bool,
) -> (Value, Value, String) {
    let root_old = build_signed_level(
        rng,
        actor,
        org_id,
        "ctr-root",
        "00000000-0000-4000-8000-000000000100",
        None,
        None,
        0x30,
    );
    let root_cur = build_signed_level(
        rng,
        actor,
        org_id,
        "ctr-root",
        "00000000-0000-4000-8000-000000000101",
        None,
        None,
        0x31,
    );
    let mid_fresh = build_signed_level(
        rng,
        actor,
        org_id,
        "ctr-mid",
        "00000000-0000-4000-8000-000000000102",
        Some(&root_cur),
        Some(&root_cur),
        0x32,
    );
    let mid_stale = build_signed_level(
        rng,
        actor,
        org_id,
        "ctr-mid",
        "00000000-0000-4000-8000-000000000105",
        Some(&root_cur),
        Some(&root_old),
        0x32,
    );
    let mid_older = build_signed_level(
        rng,
        actor,
        org_id,
        "ctr-mid",
        "00000000-0000-4000-8000-000000000106",
        Some(&root_cur),
        Some(&root_cur),
        0x39,
    );
    let leaf = build_signed_level(
        rng,
        actor,
        org_id,
        "ctr-leaf-direct",
        "00000000-0000-4000-8000-000000000103",
        Some(&mid_fresh),
        Some(&mid_older),
        0x33,
    );
    let leaf_on_stale = build_signed_level(
        rng,
        actor,
        org_id,
        "ctr-leaf-direct",
        "00000000-0000-4000-8000-000000000107",
        Some(&mid_stale),
        Some(&mid_stale),
        0x33,
    );

    let dek = [0x6B_u8; 32];
    let comm = derive_document_content_key_commitment(doc_id, 1, &dek).unwrap();
    let dek_wrap = wrap_document_dek_for_container(
        rng,
        &DocumentDekWrapTarget {
            document_id: doc_id,
            content_key_epoch: 1,
            container_id: &leaf.id,
            container_manifest_hash: &leaf.manifest_hash,
            container_key_epoch_id: &leaf.key_epoch_id,
            container_key_epoch: 1,
            container_public_key_b64: &leaf.key_pk_b64,
        },
        &dek,
    )
    .unwrap();
    let target_hash =
        compute_document_content_key_target_hash(&json!([dek_wrap.target_ref_json()])).unwrap();
    let (bundle_dek_wrap, bundle_target_hash) = if stale_content_key_bundle {
        let old_leaf_ep = compute_container_kek_material_id(&leaf.id, 1, &[0x99; 32]).unwrap();
        let old_wrap = wrap_document_dek_for_container(
            rng,
            &DocumentDekWrapTarget {
                document_id: doc_id,
                content_key_epoch: 1,
                container_id: &leaf.id,
                container_manifest_hash: &leaf.manifest_hash,
                container_key_epoch_id: &old_leaf_ep,
                container_key_epoch: 1,
                container_public_key_b64: &leaf.key_pk_b64,
            },
            &dek,
        )
        .unwrap();
        let old_th =
            compute_document_content_key_target_hash(&json!([old_wrap.target_ref_json()])).unwrap();
        (old_wrap, old_th)
    } else {
        (dek_wrap.clone(), target_hash.clone())
    };
    let doc_path = vec![
        root_cur.manifest_hash.clone(),
        mid_fresh.manifest_hash.clone(),
        leaf.manifest_hash.clone(),
    ];
    let doc_body = json!({
        "blobRewraps": [], "eventType": "document.link",
        "containerId": leaf.id, "containerManifestHash": leaf.manifest_hash,
    });
    let doc_signed = sign_access_event(
        rng,
        &AccessEventSignInput {
            object_kind: "document",
            object_id: doc_id,
            organization_id: org_id,
            event_type: "document.link",
            previous_manifest_hash: None,
            dependency_manifest_hashes: &doc_path,
            body: &doc_body,
            event_id: "00000000-0000-4000-8000-000000000104",
            signed_at: "2026-04-07T00:00:01.000Z",
        },
        &actor.author,
    )
    .unwrap();
    let doc_derived = derive_document_link_set_manifest_from_state(&json!({
        "version": 1, "documentId": doc_id, "organizationId": org_id, "epoch": 1,
        "previousManifestHash": Value::Null, "eventHash": doc_signed.event_hash,
        "linkedContainerIds": [leaf.id],
    }))
    .unwrap();
    let mut auth_hashes = doc_path.clone();
    auth_hashes.sort();
    let signed_bundle = sign_document_content_key_bundle(
        rng,
        &json!({
            "version": 1, "documentId": doc_id, "organizationId": org_id,
            "linkSetManifestHash": doc_derived.manifest_hash,
            "openingContainerManifestHashes": [leaf.manifest_hash],
            "authorizingManifestHashes": auth_hashes,
            "contentKeyEpoch": 1, "contentKeyCommitment": comm,
            "predecessorBridgeHash": Value::Null, "sealedKeyringHash": Value::Null,
            "signerUserId": actor.author.signer_user_id,
            "signerDeviceId": actor.author.signer_device_id,
            "signerKeyFingerprint": actor.signer_fp, "signedAt": "2026-04-07T00:00:02.000Z",
        }),
        &actor.author.signer_secret_key,
    )
    .unwrap();
    let doc_bundle = json!({
        "event": { "body": doc_body, "event": doc_signed.event, "eventHash": doc_signed.event_hash },
        "manifest": doc_derived.manifest, "manifestHash": doc_derived.manifest_hash, "state": doc_derived.state,
    });
    let mut doc_bundles = serde_json::Map::new();
    for (h, b) in [
        (&root_cur.manifest_hash, &root_cur.bundle),
        (&mid_fresh.manifest_hash, &mid_fresh.bundle),
        (&leaf.manifest_hash, &leaf.bundle),
        (&doc_derived.manifest_hash, &doc_bundle),
    ] {
        doc_bundles.insert(h.clone(), to_served_access_manifest_bundle(b).unwrap());
    }
    let mut leaf_bundles = serde_json::Map::new();
    for (h, b) in [
        (&root_cur.manifest_hash, &root_cur.bundle),
        (&mid_stale.manifest_hash, &mid_stale.bundle),
        (&leaf_on_stale.manifest_hash, &leaf_on_stale.bundle),
    ] {
        leaf_bundles.insert(h.clone(), to_served_access_manifest_bundle(b).unwrap());
    }
    let mut policy_by_org = serde_json::Map::new();
    policy_by_org.insert(org_id.to_owned(), json!({ "organizationPayloads": [] }));
    let doc_proj_batch = json!({
        "bundles": doc_bundles, "omittedBundles": [], "policyEvidenceByOrganization": policy_by_org,
        "results": [{
            "documentId": doc_id,
            "projection": {
                "documentId": doc_id, "organizationId": org_id,
                "documentManifest": doc_derived.manifest_hash,
                "documentManifestHistory": [], "documentContainerManifestHistory": [],
                "documentManifestContainerPaths": [doc_path],
                "authorizingContainerPaths": [{
                    "containerId": leaf.id, "organizationId": org_id,
                    "parentContainerId": mid_fresh.id, "metadataDocumentId": format!("meta-{}", leaf.id),
                    "path": doc_path,
                    "containerKeks": [root_cur.kek_json, mid_fresh.kek_json, leaf.kek_json],
                }],
                "linkedContainerPublicPaths": [],
                "documentKekTargets": {
                    "documentId": doc_id, "linkSetManifestHash": doc_derived.manifest_hash,
                    "documentKeyTargetHash": target_hash,
                    "linkedContainerManifestHashes": [leaf.manifest_hash],
                    "linkedContainerKeyEpochIds": [leaf.key_epoch_id],
                    "targets": [dek_wrap.target_ref_json()],
                },
                "contentKeyBundle": {
                    "documentId": doc_id, "contentKeyEpoch": 1, "contentKeyCommitment": comm,
                    "linkSetManifestHash": doc_derived.manifest_hash, "targetHash": bundle_target_hash,
                    "signedBundle": signed_bundle.signed_bundle, "bundleHash": signed_bundle.bundle_hash,
                    "predecessorBridge": Value::Null, "sealedKeyring": Value::Null,
                    "targets": [bundle_dek_wrap.to_json()],
                },
            },
        }],
    });
    let leaf_batch = json!({
        "bundles": leaf_bundles, "omittedBundles": [], "policyEvidenceByOrganization": policy_by_org,
        "results": [{
            "containerId": leaf.id,
            "projection": {
                "containerId": leaf.id, "organizationId": org_id,
                "parentContainerId": mid_stale.id, "metadataDocumentId": format!("meta-{}", leaf.id),
                "path": [root_cur.manifest_hash, mid_stale.manifest_hash, leaf_on_stale.manifest_hash],
                "containerKeks": [root_cur.kek_json, mid_stale.kek_json, leaf_on_stale.kek_json],
            },
        }],
    });
    (doc_proj_batch, leaf_batch, mid_stale.id)
}
