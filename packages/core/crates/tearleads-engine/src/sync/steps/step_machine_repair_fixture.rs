//! Signed 3-level `[root, mid, leaf]` container & document projection fixture
//! builder for [`crate::sync::steps::step_machine_repair_tests`].

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::similar_names,
    clippy::too_many_lines
)]

use serde_json::{Value, json};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::pqc::{ml_dsa87_keygen, ml_kem1024_keygen};
use zeroize::Zeroizing;

use crate::test_support::{TestRng, author_with_keys};

use crate::sync::documents::document_sync_types::WriterKeyIdentity;
use crate::sync::executor::DefaultSyncLaneExecutor;
use crate::sync::hex_lower;
use crate::sync::keys::crypto_dek::derive_document_content_key_commitment;
use crate::sync::keys::crypto_dek_wrap::{
    DocumentDekWrapTarget, compute_document_content_key_target_hash,
    sign_document_content_key_bundle, wrap_document_dek_for_container,
};
use crate::sync::mutations::author::{ContainerMutationAuthor, UserEncryptionTarget};
use crate::sync::mutations::wraps::CallerUnwrapKeys;
use crate::sync::mutations::{
    AccessEventSignInput, derive_document_link_set_manifest_from_state, sign_access_event,
};
use crate::sync::proj::projections_wire::to_served_access_manifest_bundle;
use crate::sync::steps::step_machine_repair_fixture_levels::{
    SignedLevel, SignedLevelSpec, build_signed_level, rekey_signed_level, serve_container_batch,
    serve_level,
};

pub(in crate::sync) struct TestActor {
    pub(in crate::sync) author: ContainerMutationAuthor,
    pub(in crate::sync) target: UserEncryptionTarget,
    pub(in crate::sync) caller_keys: CallerUnwrapKeys,
    pub(in crate::sync) signer_fp: String,
}

impl TestActor {
    pub(in crate::sync) fn new(seed: u8, org_id: &str, user_id: &str, dev_id: &str) -> Self {
        let (pk, sk) = ml_dsa87_keygen(&[seed; 32]).unwrap();
        let (kem_pk, kem_sk) = ml_kem1024_keygen(&[seed.wrapping_add(1); 64]).unwrap();
        let signer_fp = hex_lower(&sha256_bytes(&pk));
        let kem_fp = hex_lower(&sha256_bytes(&kem_pk));
        let mut user_sks = tearleads_core::canonical::StringMap::new();
        user_sks.insert(kem_fp.clone(), Zeroizing::new(kem_sk));
        Self {
            author: author_with_keys(org_id, user_id, dev_id, (pk, sk)),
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

    /// This device's lane. It trusts the signing key as the one of `target`, whoever the
    /// author writes as.
    pub(in crate::sync) fn lane(&self, app_kind: &str) -> DefaultSyncLaneExecutor {
        let keys = self.caller_keys.clone();
        let mut lane = DefaultSyncLaneExecutor::new(self.author.clone(), keys, app_kind, 77);
        lane.register_trusted_signer_key(
            WriterKeyIdentity::new(
                &self.target.user_id,
                &self.author.signer_device_id,
                &self.signer_fp,
            ),
            self.author.signer_public_key.clone(),
        )
        .unwrap();
        lane
    }
}

pub(in crate::sync) struct StaleAncestorRepairSequence {
    /// The document before `ctr-mid` got the key that `doc_batches` start with.
    pub(in crate::sync) current_doc_batch: Value,
    pub(in crate::sync) doc_batches: Vec<Value>,
    pub(in crate::sync) leaf_batches: Vec<Value>,
    pub(in crate::sync) stale_mid_id: String,
}

pub(in crate::sync) fn build_stale_ancestor_doc_fixture(
    rng: &mut TestRng,
    actor: &TestActor,
    org_id: &str,
    doc_id: &str,
    stale_content_key_bundle: bool,
) -> (Value, Value, String) {
    let mut seq =
        build_stale_ancestor_repair_sequence(rng, actor, org_id, doc_id, stale_content_key_bundle);
    (
        seq.doc_batches.remove(0),
        seq.leaf_batches.remove(0),
        seq.stale_mid_id,
    )
}

pub(in crate::sync) fn build_stale_ancestor_repair_sequence(
    rng: &mut TestRng,
    actor: &TestActor,
    org_id: &str,
    doc_id: &str,
    stale_content_key_bundle: bool,
) -> StaleAncestorRepairSequence {
    let root_v1 = build_signed_level(
        rng,
        actor,
        &SignedLevelSpec {
            org_id,
            cid: "ctr-root",
            event_id: "00000000-0000-4000-8000-000000000101",
            parent: None,
            kek_byte: 0x31,
        },
    );
    let mid_older = build_signed_level(
        rng,
        actor,
        &SignedLevelSpec {
            org_id,
            cid: "ctr-mid",
            event_id: "00000000-0000-4000-8000-000000000102",
            parent: Some(&root_v1),
            kek_byte: 0x32,
        },
    );
    let leaf = build_signed_level(
        rng,
        actor,
        &SignedLevelSpec {
            org_id,
            cid: "ctr-leaf-direct",
            event_id: "00000000-0000-4000-8000-000000000103",
            parent: Some(&mid_older),
            kek_byte: 0x33,
        },
    );
    let mid_v1 = rekey_signed_level(
        rng,
        actor,
        org_id,
        &[&root_v1, &mid_older],
        "2026-04-07T00:00:01.000Z",
    );
    let root_v2 = rekey_signed_level(rng, actor, org_id, &[&root_v1], "2026-04-07T00:00:02.000Z");
    let mid_v2 = rekey_signed_level(
        rng,
        actor,
        org_id,
        &[&root_v2, &mid_v1],
        "2026-04-07T00:00:03.000Z",
    );
    let root_v3 = rekey_signed_level(rng, actor, org_id, &[&root_v2], "2026-04-07T00:00:04.000Z");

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
    let bundle_target_hash =
        compute_document_content_key_target_hash(&json!([dek_wrap.target_ref_json()])).unwrap();
    // The document key stays wrapped to the key that the leaf had before.
    let rekeyed_leaf = stale_content_key_bundle.then(|| {
        rekey_signed_level(
            rng,
            actor,
            org_id,
            &[&root_v1, &mid_v1, &leaf],
            "2026-04-07T00:00:02.000Z",
        )
    });
    let served_leaf = rekeyed_leaf.as_ref().unwrap_or(&leaf);
    let kek_target = json!({
        "containerId": served_leaf.id, "containerManifestHash": served_leaf.manifest_hash,
        "containerKeyEpochId": served_leaf.key_epoch_id,
        "containerKeyEpoch": served_leaf.kek_json["containerKeyEpoch"],
    });
    let target_hash = compute_document_content_key_target_hash(&json!([kek_target])).unwrap();
    let doc_path = vec![
        root_v1.manifest_hash.clone(),
        mid_older.manifest_hash.clone(),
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
            "signerUserId": actor.author.signer_user_id, "signerDeviceId": actor.author.signer_device_id,
            "signerKeyFingerprint": actor.signer_fp, "signedAt": "2026-04-07T00:00:02.000Z",
        }),
        &actor.author.signer_secret_key,
    )
    .unwrap();
    let doc_bundle = json!({
        "event": { "body": doc_body, "event": doc_signed.event, "eventHash": doc_signed.event_hash },
        "manifest": doc_derived.manifest, "manifestHash": doc_derived.manifest_hash, "state": doc_derived.state,
    });
    let mut policy_by_org = serde_json::Map::new();
    policy_by_org.insert(org_id.to_owned(), json!({ "organizationPayloads": [] }));
    let serve_doc = |levels: &[&SignedLevel]| {
        let mut bundles = serde_json::Map::new();
        bundles.insert(
            doc_derived.manifest_hash.clone(),
            to_served_access_manifest_bundle(&doc_bundle).unwrap(),
        );
        for orig in [&root_v1, &mid_older, &leaf] {
            bundles.insert(
                orig.manifest_hash.clone(),
                to_served_access_manifest_bundle(&orig.bundle).unwrap(),
            );
        }
        let path: Vec<Value> = levels
            .iter()
            .map(|l| Value::String(l.manifest_hash.clone()))
            .collect();
        let keks: Vec<Value> = levels
            .iter()
            .map(|l| serve_level(l, &mut bundles))
            .collect();
        json!({
            "bundles": bundles, "omittedBundles": [], "policyEvidenceByOrganization": policy_by_org,
            "results": [{
                "documentId": doc_id,
                "projection": {
                    "documentId": doc_id, "organizationId": org_id,
                    "documentManifest": doc_derived.manifest_hash,
                    "documentManifestHistory": [], "documentContainerManifestHistory": [],
                    "documentManifestContainerPaths": [doc_path],
                    "authorizingContainerPaths": [{
                        "containerId": leaf.id, "organizationId": org_id,
                        "parentContainerId": mid_v1.id, "metadataDocumentId": format!("meta-{}", leaf.id),
                        "path": path, "containerKeks": keks,
                    }],
                    "linkedContainerPublicPaths": [],
                    "documentKekTargets": {
                        "documentId": doc_id, "linkSetManifestHash": doc_derived.manifest_hash,
                        "documentKeyTargetHash": target_hash,
                        "linkedContainerManifestHashes": [served_leaf.manifest_hash],
                        "linkedContainerKeyEpochIds": [served_leaf.key_epoch_id],
                        "targets": [kek_target],
                    },
                    "contentKeyBundle": {
                        "documentId": doc_id, "contentKeyEpoch": 1, "contentKeyCommitment": comm,
                        "linkSetManifestHash": doc_derived.manifest_hash, "targetHash": bundle_target_hash,
                        "signedBundle": signed_bundle.signed_bundle, "bundleHash": signed_bundle.bundle_hash,
                        "predecessorBridge": Value::Null, "sealedKeyring": Value::Null,
                        "targets": [dek_wrap.to_json()],
                    },
                },
            }],
        })
    };
    let (doc_batches, leaf_batches) = if stale_content_key_bundle {
        (
            vec![
                serve_doc(&[&root_v2, &mid_v2, served_leaf]),
                serve_doc(&[&root_v3, &mid_v2, served_leaf]),
            ],
            vec![serve_container_batch(
                org_id,
                &[&root_v3, &mid_v2, served_leaf],
                &policy_by_org,
            )],
        )
    } else {
        (
            vec![
                serve_doc(&[&root_v1, &mid_v1, &leaf]),
                serve_doc(&[&root_v2, &mid_v2, &leaf]),
                serve_doc(&[&root_v2, &mid_v2, &leaf]),
                serve_doc(&[&root_v3, &mid_v2, &leaf]),
            ],
            vec![
                serve_container_batch(org_id, &[&root_v2, &mid_v1, &leaf], &policy_by_org),
                serve_container_batch(org_id, &[&root_v3, &mid_v2, &leaf], &policy_by_org),
            ],
        )
    };
    StaleAncestorRepairSequence {
        current_doc_batch: serve_doc(&[&root_v1, &mid_older, &leaf]),
        doc_batches,
        leaf_batches,
        stale_mid_id: mid_v1.id,
    }
}
