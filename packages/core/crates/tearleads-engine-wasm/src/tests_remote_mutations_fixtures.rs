//! Cryptographic projection, ack, and command-param fixtures for
//! [`super::tests_remote_mutations`].

use serde_json::{Value, json};
use tearleads_core::canonical::{KeyingHashDomain, keying_domain_hash, parse_canonical_json};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::pqc::{ml_dsa87_keygen, ml_kem1024_keygen};
use tearleads_engine::sync::crypto_kek::{
    compute_container_kek_material_id, derive_container_kek_wrapping_key_pair,
};
use tearleads_engine::sync::crypto_kek_wrap::{
    compute_container_kek_keyring_hash, compute_container_kek_recipient_target_hash,
    compute_container_key_epoch_hash,
};
use tearleads_engine::sync::hex_lower;
use tearleads_engine::sync::mutations::{
    AccessEventSignInput, ContainerMutationAuthor, UserEncryptionTarget,
    build_container_key_epoch_json, build_container_user_wrap,
    derive_container_manifest_from_state, sign_access_event,
};
use tearleads_engine::sync::projections_wire::{
    compute_access_manifest_bundle_digest, to_served_access_manifest_bundle,
};
use zeroize::Zeroizing;

use crate::host_bridge::HostRng;
use crate::test_host::NativeCallbackHost;

pub(crate) struct ActorFixture {
    author: ContainerMutationAuthor,
    target: UserEncryptionTarget,
    pub(crate) kem_sk: Zeroizing<Vec<u8>>,
    signer_fp: String,
}

impl ActorFixture {
    pub(crate) fn new(seed: u8, org_id: &str, user_id: &str, device_id: &str) -> Self {
        let (verify_key, signing_key) = ml_dsa87_keygen(&[seed; 32]).unwrap();
        let (encap_key, decap_key) = ml_kem1024_keygen(&[seed.wrapping_add(1); 64]).unwrap();
        let signer_fp = hex_lower(&sha256_bytes(&verify_key));
        let kem_fp = hex_lower(&sha256_bytes(&encap_key));
        let state_hash = hex_lower(&sha256_bytes(format!("dev-head:{user_id}").as_bytes()));
        Self {
            author: ContainerMutationAuthor {
                organization_id: org_id.to_owned(),
                signer_user_id: user_id.to_owned(),
                signer_device_id: device_id.to_owned(),
                signer_public_key: verify_key,
                signer_secret_key: Zeroizing::new(signing_key),
            },
            target: UserEncryptionTarget {
                user_id: user_id.to_owned(),
                user_device_state_hash: state_hash,
                user_key_epoch: 1,
                public_key: encap_key,
                key_fingerprint: kem_fp,
            },
            kem_sk: Zeroizing::new(decap_key),
            signer_fp,
        }
    }
}

pub(crate) fn build_root_projection(
    host: &NativeCallbackHost,
    org_id: &str,
    container_id: &str,
    alice: &ActorFixture,
) -> (Value, [u8; 32], Value) {
    let mut rng = HostRng::new(host);
    let root_kek = [0x5B_u8; 32];
    let pair = derive_container_kek_wrapping_key_pair(container_id, &root_kek).unwrap();
    let key_pk_b64 = encode_canonical_base64(&pair.public_key);
    let key_epoch_id = compute_container_kek_material_id(container_id, 1, &root_kek).unwrap();
    let user_head = alice.target.referenced_user_device_head_json();
    let body = json!({
        "eventType": "container.create",
        "parentContainerId": Value::Null,
        "parentManifestHash": Value::Null,
        "metadataDocumentId": format!("meta-{container_id}"),
        "systemSlot": Value::Null,
        "containerKeyEpochId": key_epoch_id,
        "containerKeyPublicKey": key_pk_b64,
        "directGrants": [{ "subjectType": "user", "subjectId": alice.target.user_id, "accessLevel": "admin" }],
        "referencedPrincipalHeads": [],
        "referencedUserDeviceHeads": [user_head],
    });
    let signed = sign_access_event(
        &mut rng,
        &AccessEventSignInput {
            object_kind: "container",
            object_id: container_id,
            organization_id: org_id,
            event_type: "container.create",
            previous_manifest_hash: None,
            dependency_manifest_hashes: &[],
            body: &body,
            event_id: "00000000-0000-4000-8000-000000000001",
            signed_at: "2026-04-01T00:00:00.000Z",
        },
        &alice.author,
    )
    .unwrap();
    let derived = derive_container_manifest_from_state(&json!({
        "version": 1, "containerId": container_id, "organizationId": org_id, "epoch": 1,
        "previousManifestHash": Value::Null, "eventHash": signed.event_hash,
        "parentContainerId": Value::Null, "parentManifestHash": Value::Null,
        "metadataDocumentId": format!("meta-{container_id}"), "systemSlot": Value::Null,
        "containerKeyEpochId": key_epoch_id, "containerKeyPublicKey": key_pk_b64,
        "directGrants": [{ "subjectType": "user", "subjectId": alice.target.user_id, "accessLevel": "admin" }],
        "referencedPrincipalHeads": [], "referencedUserDeviceHeads": [user_head],
    }))
    .unwrap();
    let key_epoch = build_container_key_epoch_json(
        container_id,
        &key_epoch_id,
        1,
        &derived.manifest_hash,
        &signed.event_hash,
        None,
    );
    let (wrap, _, target) = build_container_user_wrap(
        &mut rng,
        &key_epoch_id,
        &derived.manifest_hash,
        &alice.target,
        &root_kek,
    )
    .unwrap();
    let bundle = json!({
        "event": { "body": body, "event": signed.event, "eventHash": signed.event_hash },
        "manifest": derived.manifest, "manifestHash": derived.manifest_hash, "state": derived.state,
    });
    let kek = json!({
        "containerId": container_id, "accessManifestHash": derived.manifest_hash,
        "containerKeyEpoch": 1, "containerKeyEpochId": key_epoch_id,
        "containerManifestHistory": [], "keyEpoch": key_epoch,
        "keyEpochHash": compute_container_key_epoch_hash(&key_epoch).unwrap(),
        "keyring": Value::Null,
        "keyTargetHash": compute_container_kek_recipient_target_hash(&json!([target])).unwrap(),
        "parentContainerKeyEpochId": Value::Null,
        "recipientTargets": [target], "wraps": [wrap],
    });
    let proj = json!({
        "containerId": container_id, "organizationId": org_id,
        "parentContainerId": Value::Null, "metadataDocumentId": format!("meta-{container_id}"),
        "path": [bundle], "containerKeks": [kek], "policyEvidence": { "organizationPayloads": [] },
    });
    (proj, root_kek, derived.state)
}

/// The entries `name` of a container's state after `body`. A rekey names all of them
/// anew, and a share puts `added` in the place of the one with the same `id`.
fn entries_after(body: &Value, state: &Value, name: &str, added: &str, id: &str) -> Vec<Value> {
    if let Some(all) = body[name].as_array() {
        return all.clone();
    }
    let mut entries = state[name].as_array().unwrap().clone();
    if !body[added].is_null() {
        entries.retain(|entry| entry[id] != body[added][id]);
        entries.push(body[added].clone());
    }
    entries
}

/// The state of a container, which has no parent, after a share or a rekey of it in
/// `prev_state`.
pub(crate) fn bundle_after(req: &Value, prev_state: &Value) -> Value {
    let (body, event) = (&req["body"], &req["event"]);
    let ev_hash = hex_lower(&keying_domain_hash(
        KeyingHashDomain::AccessEvent,
        &parse_canonical_json(&serde_json::to_string(event).unwrap()).unwrap(),
    ));
    let next = |name, added, id| entries_after(body, prev_state, name, added, id);
    let grants = next("directGrants", "grant", "subjectId");
    let ph = next(
        "referencedPrincipalHeads",
        "referencedPrincipalHead",
        "principalId",
    );
    let uh = next(
        "referencedUserDeviceHeads",
        "referencedUserDeviceHead",
        "userId",
    );
    let epoch = prev_state["epoch"].as_u64().unwrap() + 1;
    let derived = derive_container_manifest_from_state(&json!({
        "version": 1, "containerId": event["objectId"], "organizationId": event["organizationId"],
        "epoch": epoch, "previousManifestHash": event["previousManifestHash"], "eventHash": ev_hash,
        "parentContainerId": Value::Null, "parentManifestHash": Value::Null,
        "metadataDocumentId": prev_state["metadataDocumentId"], "systemSlot": prev_state["systemSlot"],
        "containerKeyEpochId": body["containerKeyEpochId"],
        "containerKeyPublicKey": body["containerKeyPublicKey"],
        "directGrants": grants, "referencedPrincipalHeads": ph,
        "referencedUserDeviceHeads": uh,
    }))
    .unwrap();
    json!({
        "event": { "body": body, "event": event, "eventHash": ev_hash },
        "manifest": derived.manifest, "manifestHash": derived.manifest_hash, "state": derived.state,
    })
}

/// The server's acknowledgement of a share or a rekey of a container in `prev_state`,
/// which has no parent and no earlier keys.
pub(crate) fn build_share_ack(req: &Value, prev_state: &Value) -> Value {
    let (event, key_epoch, keyring) = (&req["event"], &req["keyEpoch"], &req["keyring"]);
    let full = bundle_after(req, prev_state);
    let keyring_hash =
        (!keyring.is_null()).then(|| compute_container_kek_keyring_hash(keyring).unwrap());
    let targets: Vec<Value> = req["wraps"]
        .as_array()
        .unwrap()
        .iter()
        .map(|w| {
            json!({
                "recipientKind": w["recipientKind"], "recipientId": w["recipientId"],
                "recipientKeyEpochId": w["recipientKeyEpochId"],
                "recipientKeyFingerprint": w["recipientKeyFingerprint"],
            })
        })
        .collect();
    json!({
        "bundleDigest": compute_access_manifest_bundle_digest(&to_served_access_manifest_bundle(&full).unwrap()).unwrap(),
        "containerId": event["objectId"], "organizationId": event["organizationId"],
        "parentId": Value::Null, "systemSlot": prev_state["systemSlot"],
        "manifestHead": { "epoch": full["state"]["epoch"], "manifestHash": full["manifestHash"] },
        "eventHash": full["event"]["eventHash"], "createdAt": "2026-04-01T00:00:00.000Z", "updatedAt": "2026-04-01T00:00:00.000Z",
        "containerKek": {
            "containerKeyEpoch": key_epoch["keyEpoch"], "containerKeyEpochId": key_epoch["id"],
            "keyEpochHash": compute_container_key_epoch_hash(key_epoch).unwrap(),
            "keyringHash": keyring_hash,
            "keyTargetHash": compute_container_kek_recipient_target_hash(&Value::Array(targets)).unwrap(),
            "parentContainerKeyEpochId": Value::Null,
        },
    })
}

pub(crate) fn encode_projection_query_body(proj: &Value) -> Value {
    let bundle = &proj["path"][0];
    let mh = bundle["manifestHash"].as_str().unwrap().to_owned();
    let mut bundles = serde_json::Map::new();
    bundles.insert(
        mh.clone(),
        to_served_access_manifest_bundle(bundle).unwrap(),
    );
    let mut wire = proj.as_object().unwrap().clone();
    wire.remove("policyEvidence");
    wire.insert("path".to_owned(), json!([mh]));
    json!({
        "bundles": Value::Object(bundles),
        "omittedBundles": [],
        "policyEvidenceByOrganization": { "org-1": { "organizationPayloads": [] } },
        "results": [{ "containerId": proj["containerId"], "projection": Value::Object(wire) }],
    })
}

pub(crate) fn build_share_command_params(
    alice: &ActorFixture,
    bob: &ActorFixture,
    proj: &Value,
) -> Value {
    json!({
        "operation": "share",
        "containerId": "ctr-root",
        "projection": proj,
        "recipient": { "kind": "user", "userId": "bob", "accessLevel": "write" },
        "author": {
            "organizationId": "org-1",
            "signerUserId": alice.target.user_id,
            "signerDeviceId": "dev-a",
            "signerPublicKeyBase64": encode_canonical_base64(&alice.author.signer_public_key),
            "signerSecretKeyBase64": encode_canonical_base64(&alice.author.signer_secret_key),
        },
        "callerKeys": {
            "userSecretKeysByFingerprint": {
                alice.target.key_fingerprint.clone(): encode_canonical_base64(&alice.kem_sk),
            },
        },
        "userTargets": [
            {
                "userId": alice.target.user_id,
                "userDeviceStateHash": alice.target.user_device_state_hash,
                "userKeyEpoch": 1,
                "publicKeyBase64": encode_canonical_base64(&alice.target.public_key),
                "keyFingerprint": alice.target.key_fingerprint,
            },
            {
                "userId": "bob",
                "userDeviceStateHash": bob.target.user_device_state_hash,
                "userKeyEpoch": 1,
                "publicKeyBase64": encode_canonical_base64(&bob.target.public_key),
                "keyFingerprint": bob.target.key_fingerprint,
            },
        ],
        "signerPublicKeys": [{
            "userId": alice.target.user_id,
            "deviceId": "dev-a",
            "keyFingerprint": alice.signer_fp,
            "publicKeyBase64": encode_canonical_base64(&alice.author.signer_public_key),
        }],
    })
}
