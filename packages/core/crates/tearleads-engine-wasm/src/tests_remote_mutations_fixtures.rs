//! Cryptographic projection, ack, and command-param fixtures for
//! [`super::tests_remote_mutations`].

use serde_json::{Value, json};
use tearleads_core::canonical::{
    KeyingHashDomain, StringMap, keying_domain_hash, parse_canonical_json,
};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::pqc::{ml_dsa87_keygen, ml_kem1024_keygen};
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::crypto_kek::{
    compute_container_kek_material_id, derive_container_kek_wrapping_key_pair,
};
use tearleads_engine::sync::crypto_kek_wrap::{
    compute_container_kek_keyring_hash, compute_container_kek_recipient_target_hash,
    compute_container_key_epoch_hash,
};
use tearleads_engine::sync::hex_lower;
use tearleads_engine::sync::mutations::{
    AccessEventSignInput, CallerUnwrapKeys, ContainerMutationAuthor, ContainerRotationPlanInput,
    GroupPrincipalPolicyRef, UserEncryptionTarget, build_container_key_epoch_json,
    build_container_rekey_plan, build_container_user_wrap, derive_container_manifest_from_state,
    derive_document_link_set_manifest_from_state, rebase_container_writer_projection,
    sign_access_event,
};
use tearleads_engine::sync::projections_wire::{
    compute_access_manifest_bundle_digest, to_served_access_manifest_bundle,
};
use tearleads_engine::sync::recipient_checkpoints::RecipientCheckpoints;
use zeroize::Zeroizing;

use crate::host_bridge::{HostRng, HostStoragePort};
use crate::test_host::NativeCallbackHost;
use crate::tests_child_projection_fixtures::{Reader, build_shared_container_fixture};
use crate::tests_live_sync_fixtures::ContainerFixture;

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

/// The entries `name` of a container's state after `body`. A rekey or move names all of
/// them anew, a share puts `added` in the place of the one with the same `id`, and a
/// removal takes one out.
fn entries_after(body: &Value, state: &Value, name: &str, added: &str, id: &str) -> Vec<Value> {
    if let Some(all) = body[name].as_array() {
        return all.clone();
    }
    let mut entries = state[name].as_array().unwrap().clone();
    if !body[added].is_null() {
        entries.retain(|entry| entry[id] != body[added][id]);
        entries.push(body[added].clone());
    }
    if body["eventType"] == "container.revoke" {
        entries.retain(|entry| entry[id] != body["subjectId"]);
    }
    entries
}

/// The state of a container after a share, rekey, removal, or move in `prev_state`.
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
        "parentContainerId": body.get("parentContainerId").unwrap_or(&prev_state["parentContainerId"]),
        "parentManifestHash": body.get("parentManifestHash").unwrap_or(&prev_state["parentManifestHash"]),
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

/// What the server answers to a `POST /documents` create request.
pub(crate) fn build_doc_create_ack(req: &Value) -> Value {
    let (body, event) = (&req["body"], &req["event"]);
    let ev_hash = hex_lower(&keying_domain_hash(
        KeyingHashDomain::AccessEvent,
        &parse_canonical_json(&serde_json::to_string(event).unwrap()).unwrap(),
    ));
    let derived = derive_document_link_set_manifest_from_state(&json!({
        "version": 1,
        "documentId": event["objectId"],
        "organizationId": event["organizationId"],
        "epoch": 1,
        "previousManifestHash": Value::Null,
        "eventHash": ev_hash,
        "linkedContainerIds": [body["containerId"]],
    }))
    .unwrap();
    let full = json!({
        "event": { "body": body, "event": event, "eventHash": ev_hash },
        "manifest": derived.manifest,
        "manifestHash": derived.manifest_hash,
        "state": derived.state,
    });
    let bundle_digest =
        compute_access_manifest_bundle_digest(&to_served_access_manifest_bundle(&full).unwrap())
            .unwrap();
    let seed_ids: Vec<Value> = req
        .pointer("/initialSync/outgoingUpdates")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .map(|u| u["id"].clone())
        .collect();
    let mut ack = json!({
        "id": event["objectId"],
        "bundleDigest": bundle_digest,
        "contentKeyEpoch": 1,
        "eventHash": ev_hash,
        "manifestHash": derived.manifest_hash,
        "targetHash": req["contentKeyBundle"]["targetHash"],
        "createdAt": "2026-04-01T00:00:00.000Z",
    });
    if !seed_ids.is_empty() {
        ack["initialSync"] = json!({
            "acceptedOutgoingUpdateIds": seed_ids,
            "commitLsn": "0/1",
        });
    }
    ack
}

/// The server's acknowledgement of a folder move from `prev_state`.
pub(crate) fn build_move_ack(req: &Value, prev_state: &Value) -> Value {
    build_share_ack(req, prev_state)
}

/// The server's acknowledgement of a share, rekey, removal, or move of a container in
/// `prev_state`.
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
        "parentId": full["state"]["parentContainerId"], "systemSlot": full["state"]["systemSlot"],
        "manifestHead": { "epoch": full["state"]["epoch"], "manifestHash": full["manifestHash"] },
        "eventHash": full["event"]["eventHash"], "createdAt": "2026-04-01T00:00:00.000Z", "updatedAt": "2026-04-01T00:00:00.000Z",
        "containerKek": {
            "containerKeyEpoch": key_epoch["keyEpoch"], "containerKeyEpochId": key_epoch["id"],
            "keyEpochHash": compute_container_key_epoch_hash(key_epoch).unwrap(),
            "keyringHash": keyring_hash,
            "keyTargetHash": compute_container_kek_recipient_target_hash(&Value::Array(targets)).unwrap(),
            "parentContainerKeyEpochId": key_epoch["parentContainerKeyEpochId"],
        },
    })
}

/// `ctr-sub`, which `alice` made in `ctr-root`. A group can write to the root. If
/// `outdated`, the root has a new key since, which the folder does not follow yet.
pub(crate) fn folder_below_a_group(
    host: &NativeCallbackHost,
    alice: &ActorFixture,
    outdated: bool,
) -> Value {
    let mut rng = HostRng::new(host);
    let (group_key, _) = ml_kem1024_keygen(&[0x71; 64]).unwrap();
    let group = GroupPrincipalPolicyRef {
        principal_id: "group-1".to_owned(),
        version: 1,
        key_epoch: 1,
        state_hash: "a".repeat(64),
        key_fingerprint: hex_lower(&sha256_bytes(&group_key)),
        encapsulation_public_key_b64: encode_canonical_base64(&group_key),
        member_user_ids: vec!["alice".to_owned()],
        member_identities: tearleads_core::canonical::StringMap::new(),
        historical_heads: Vec::new(),
    };
    let readers = [Reader::Admin(&alice.target), Reader::Group(&group, "write")];
    let mut made = |id: &str, parent, readers: &[Reader<'_>]| {
        build_shared_container_fixture(&mut rng, "org-1", id, parent, None, &alice.author, readers)
    };
    let root = made("ctr-root", None, &readers);
    let sub = made("ctr-sub", Some(("ctr-root", &root)), &[]);
    if !outdated {
        return full_projection(&sub, &[&root, &sub]);
    }
    let owner = (&alice.author, &alice.target, &alice.kem_sk);
    let groups = StringMap::from([("group-1".to_owned(), group)]);
    behind_its_parent(host, &root, &sub, owner, &groups)
}

/// `folder` as a device holds it, at the end of `path`.
pub(crate) fn full_projection(folder: &ContainerFixture, path: &[&ContainerFixture]) -> Value {
    let mut projection = folder.proj_wire.clone();
    projection["path"] = path.iter().map(|level| level.bundle.clone()).collect();
    projection["policyEvidence"] = json!({ "organizationPayloads": [] });
    projection
}

/// Who may open a folder, and signs its changes.
type Owner<'a> = (
    &'a ContainerMutationAuthor,
    &'a UserEncryptionTarget,
    &'a Zeroizing<Vec<u8>>,
);

/// `folder` after `owner` gave its `parent` a new key, which the folder does not follow
/// yet. The parent is a root.
pub(crate) fn behind_its_parent(
    host: &NativeCallbackHost,
    parent: &ContainerFixture,
    folder: &ContainerFixture,
    owner: Owner<'_>,
    groups: &StringMap<GroupPrincipalPolicyRef>,
) -> Value {
    let renewed = with_new_key(host, &full_projection(parent, &[parent]), owner, groups);
    let folder = full_projection(folder, &[parent, folder]);
    rebase_container_writer_projection(&folder, &renewed).unwrap()
}

/// The folder of `projection` after `owner` gave it a new key.
pub(crate) fn with_new_key(
    host: &NativeCallbackHost,
    projection: &Value,
    (author, target, kem_sk): Owner<'_>,
    groups: &StringMap<GroupPrincipalPolicyRef>,
) -> Value {
    let mut caller_keys = CallerUnwrapKeys::default();
    let _ = caller_keys
        .user_secret_keys_by_fingerprint
        .insert(target.key_fingerprint.clone(), kem_sk.clone());
    build_container_rekey_plan(
        &PureRustBulkCrypto,
        &mut HostRng::new(host),
        &ContainerRotationPlanInput {
            projection,
            keyring_entries_override: None,
            author,
            caller_keys: &caller_keys,
            user_targets: &StringMap::from([(target.user_id.clone(), target.clone())]),
            group_policies: groups,
            checkpoints: &RecipientCheckpoints::load(&mut HostStoragePort::new(host)).unwrap(),
            known_keks: &StringMap::new(),
            signed_at: "2026-04-02T00:00:00.000Z",
        },
    )
    .unwrap()
    .writer_projection
}

/// The server's answer to a query for the folder that `proj` describes.
pub(crate) fn served(proj: &Value) -> Value {
    let mut bundles = serde_json::Map::new();
    let mut cite = |states: &Value| -> Value {
        let cited = states.as_array().unwrap().iter().map(|bundle| {
            let hash = bundle["manifestHash"].as_str().unwrap().to_owned();
            let served = to_served_access_manifest_bundle(bundle).unwrap();
            let _ = bundles.insert(hash.clone(), served);
            Value::String(hash)
        });
        cited.collect()
    };
    let mut wire = proj.as_object().unwrap().clone();
    wire.remove("policyEvidence");
    wire["path"] = cite(&proj["path"]);
    for level in wire["containerKeks"].as_array_mut().unwrap() {
        let older = cite(&level["containerManifestHistory"]);
        level["containerManifestHistory"] = older;
    }
    let org_id = proj["organizationId"].as_str().unwrap();
    json!({
        "bundles": Value::Object(bundles),
        "omittedBundles": [],
        "policyEvidenceByOrganization": { org_id: { "organizationPayloads": [] } },
        "results": [{ "containerId": proj["containerId"], "projection": Value::Object(wire) }],
    })
}

/// A share with a group that has Bob's key.
pub(crate) fn build_share_command_params(
    alice: &ActorFixture,
    bob: &ActorFixture,
    proj: &Value,
) -> Value {
    json!({
        "operation": "share",
        "containerId": "ctr-root",
        "projection": proj,
        "recipient": { "kind": "group", "principalId": "team", "accessLevel": "write" },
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
        "userTargets": [{
            "userId": alice.target.user_id,
            "userDeviceStateHash": alice.target.user_device_state_hash,
            "userKeyEpoch": 1,
            "publicKeyBase64": encode_canonical_base64(&alice.target.public_key),
            "keyFingerprint": alice.target.key_fingerprint,
        }],
        "groupPolicies": [{
            "principalId": "team",
            "version": 1,
            "keyEpoch": 1,
            "stateHash": "7".repeat(64),
            "keyFingerprint": bob.target.key_fingerprint,
            "encapsulationPublicKeyBase64": encode_canonical_base64(&bob.target.public_key),
            "memberUserIds": ["bob"],
        }],
        "signerPublicKeys": [{
            "userId": alice.target.user_id,
            "deviceId": "dev-a",
            "keyFingerprint": alice.signer_fp,
            "publicKeyBase64": encode_canonical_base64(&alice.author.signer_public_key),
        }],
    })
}
