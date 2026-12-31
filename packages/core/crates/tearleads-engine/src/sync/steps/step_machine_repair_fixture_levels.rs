//! Signed container-level builders and rekey/batch helpers for
//! [`crate::sync::steps::step_machine_repair_fixture`].

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::similar_names,
    clippy::too_many_lines
)]

use serde_json::{Value, json};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};

use crate::blobs::PureRustBulkCrypto;
use crate::sync::recipient_checkpoints::RecipientCheckpoints;
use crate::test_support::TestRng;

use crate::sync::hex_lower;
use crate::sync::keys::crypto_kek::{
    compute_container_kek_material_id, derive_container_kek_wrapping_key_pair,
};
use crate::sync::keys::crypto_kek_wrap::{
    compute_container_kek_recipient_target_hash, compute_container_key_epoch_hash,
};
use crate::sync::mutations::wraps::{build_container_parent_wrap, build_container_user_wrap};
use crate::sync::mutations::{
    AccessEventSignInput, ContainerRotationPlanInput, build_container_key_epoch_json,
    build_container_rekey_plan, derive_container_manifest_from_state, sign_access_event,
};
use crate::sync::proj::projections_wire::to_served_access_manifest_bundle;
use crate::sync::steps::step_machine_repair_fixture::TestActor;

pub(in crate::sync) struct SignedLevel {
    pub(in crate::sync) id: String,
    pub(in crate::sync) manifest_hash: String,
    pub(in crate::sync) ancestor_hashes: Vec<String>,
    pub(in crate::sync) key_epoch_id: String,
    pub(in crate::sync) key_pk_b64: String,
    pub(in crate::sync) key_pk_fp: String,
    pub(in crate::sync) bundle: Value,
    pub(in crate::sync) kek_json: Value,
}

impl SignedLevel {
    fn as_parent_wrap_target(&self) -> crate::sync::mutations::ParentContainerWrapTarget<'_> {
        crate::sync::mutations::ParentContainerWrapTarget {
            container_id: &self.id,
            key_epoch_id: &self.key_epoch_id,
            key_epoch_hash: &self.key_pk_fp,
            public_key_b64: &self.key_pk_b64,
        }
    }
}

pub(in crate::sync) struct SignedLevelSpec<'a> {
    pub(in crate::sync) org_id: &'a str,
    pub(in crate::sync) cid: &'a str,
    pub(in crate::sync) event_id: &'a str,
    pub(in crate::sync) parent: Option<&'a SignedLevel>,
    pub(in crate::sync) kek_byte: u8,
}

pub(in crate::sync) fn build_signed_level(
    rng: &mut TestRng,
    actor: &TestActor,
    spec: &SignedLevelSpec<'_>,
) -> SignedLevel {
    let SignedLevelSpec {
        org_id,
        cid,
        event_id,
        parent,
        kek_byte,
    } = *spec;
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
        .map(|p| {
            let mut chain = p.ancestor_hashes.clone();
            chain.push(p.manifest_hash.clone());
            chain
        })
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
    let parent_ep_id = parent.map(|p| p.key_epoch_id.as_str());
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
    if let Some(pw) = parent {
        let target = pw.as_parent_wrap_target();
        let (w, t) =
            build_container_parent_wrap(rng, &key_epoch_id, &derived.manifest_hash, &target, &kek)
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
        ancestor_hashes: deps,
        key_epoch_id,
        key_pk_b64,
        key_pk_fp,
        bundle,
        kek_json,
    }
}

pub(in crate::sync) fn rekey_signed_level(
    rng: &mut TestRng,
    actor: &TestActor,
    org_id: &str,
    path_levels: &[&SignedLevel],
    signed_at: &str,
) -> SignedLevel {
    let leaf = path_levels[path_levels.len() - 1];
    let parent_id =
        (path_levels.len() >= 2).then(|| path_levels[path_levels.len() - 2].id.as_str());
    let proj = json!({
        "containerId": leaf.id, "organizationId": org_id, "parentContainerId": parent_id,
        "metadataDocumentId": format!("meta-{}", leaf.id),
        "path": path_levels.iter().map(|l| l.bundle.clone()).collect::<Vec<_>>(),
        "containerKeks": path_levels.iter().map(|l| l.kek_json.clone()).collect::<Vec<_>>(),
    });
    let mut user_targets = tearleads_core::canonical::StringMap::new();
    user_targets.insert(actor.author.signer_user_id.clone(), actor.target.clone());
    let plan = build_container_rekey_plan(
        &PureRustBulkCrypto,
        rng,
        &ContainerRotationPlanInput {
            projection: &proj,
            keyring_entries_override: None,
            author: &actor.author,
            caller_keys: &actor.caller_keys,
            user_targets: &user_targets,
            group_policies: &tearleads_core::canonical::StringMap::new(),
            known_keks: &tearleads_core::canonical::StringMap::new(),
            signed_at,
            checkpoints: &RecipientCheckpoints::none(),
        },
    )
    .unwrap();
    let new_bundle = plan.writer_projection["path"]
        .as_array()
        .unwrap()
        .last()
        .unwrap()
        .clone();
    let new_kek = plan.writer_projection["containerKeks"]
        .as_array()
        .unwrap()
        .last()
        .unwrap()
        .clone();
    let key_pk_b64 = new_bundle["state"]["containerKeyPublicKey"]
        .as_str()
        .unwrap()
        .to_owned();
    let key_pk_bytes = decode_canonical_base64(&key_pk_b64).unwrap();
    SignedLevel {
        id: leaf.id.clone(),
        manifest_hash: plan.head.manifest_hash,
        ancestor_hashes: path_levels[..path_levels.len().saturating_sub(1)]
            .iter()
            .map(|l| l.manifest_hash.clone())
            .collect(),
        key_epoch_id: plan.container_key_epoch_id,
        key_pk_b64,
        key_pk_fp: hex_lower(&sha256_bytes(&key_pk_bytes)),
        bundle: new_bundle,
        kek_json: new_kek,
    }
}

pub(in crate::sync) fn serve_level(
    level: &SignedLevel,
    bundles: &mut serde_json::Map<String, Value>,
) -> Value {
    bundles.insert(
        level.manifest_hash.clone(),
        to_served_access_manifest_bundle(&level.bundle).unwrap(),
    );
    let mut kek = level.kek_json.clone();
    let hist_hashes: Vec<Value> = kek["containerManifestHistory"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .map(|hb| {
                    let mh = hb["manifestHash"].as_str().unwrap().to_owned();
                    bundles.insert(mh.clone(), to_served_access_manifest_bundle(hb).unwrap());
                    Value::String(mh)
                })
                .collect()
        })
        .unwrap_or_default();
    kek["containerManifestHistory"] = Value::Array(hist_hashes);
    kek
}

pub(in crate::sync) fn serve_container_batch(
    org_id: &str,
    levels: &[&SignedLevel],
    policy_by_org: &serde_json::Map<String, Value>,
) -> Value {
    let mut bundles = serde_json::Map::new();
    let path: Vec<Value> = levels
        .iter()
        .map(|l| Value::String(l.manifest_hash.clone()))
        .collect();
    let keks: Vec<Value> = levels
        .iter()
        .map(|l| serve_level(l, &mut bundles))
        .collect();
    let leaf = levels[levels.len() - 1];
    let parent_id = (levels.len() >= 2).then(|| levels[levels.len() - 2].id.as_str());
    json!({
        "bundles": bundles, "omittedBundles": [], "policyEvidenceByOrganization": policy_by_org,
        "results": [{
            "containerId": leaf.id,
            "projection": {
                "containerId": leaf.id, "organizationId": org_id, "parentContainerId": parent_id,
                "metadataDocumentId": format!("meta-{}", leaf.id), "path": path, "containerKeks": keks,
            },
        }],
    })
}
