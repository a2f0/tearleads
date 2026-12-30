//! Folders with real keys and signatures, and the server's answers to changes of them.

use serde_json::{Value, json};
use tearleads_core::canonical::{
    KeyingHashDomain, StringMap, keying_domain_hash, parse_canonical_json,
};
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::crypto_kek_wrap::{
    compute_container_kek_keyring_hash, compute_container_kek_recipient_target_hash,
    compute_container_key_epoch_hash,
};
use tearleads_engine::sync::hex_lower;
use tearleads_engine::sync::mutations::{
    CallerUnwrapKeys, ContainerMutationAuthor, ContainerRotationPlanInput, GroupPrincipalPolicyRef,
    UserEncryptionTarget, build_container_rekey_plan, derive_container_manifest_from_state,
    derive_document_link_set_manifest_from_state, rebase_container_writer_projection,
};
use tearleads_engine::sync::projections_wire::{
    compute_access_manifest_bundle_digest, to_served_access_manifest_bundle,
};
use tearleads_engine::sync::recipient_checkpoints::RecipientCheckpoints;
use zeroize::Zeroizing;

use crate::host_bridge::{HostRng, HostStoragePort};
use crate::sync::tests_live_sync_fixtures::ContainerFixture;
use crate::test_host::NativeCallbackHost;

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

fn wrap_targets(req: &Value) -> Value {
    const KEYS: [&str; 4] = [
        "recipientKind",
        "recipientId",
        "recipientKeyEpochId",
        "recipientKeyFingerprint",
    ];
    Value::Array(
        req["wraps"]
            .as_array()
            .unwrap()
            .iter()
            .map(|w| Value::Object(KEYS.iter().map(|&k| (k.to_owned(), w[k].clone())).collect()))
            .collect(),
    )
}

/// The server's acknowledgement of a share, rekey, removal, or move of a container in
/// `prev_state`.
pub(crate) fn build_share_ack(req: &Value, prev_state: &Value) -> Value {
    let (event, key_epoch, keyring) = (&req["event"], &req["keyEpoch"], &req["keyring"]);
    let full = bundle_after(req, prev_state);
    let keyring_hash =
        (!keyring.is_null()).then(|| compute_container_kek_keyring_hash(keyring).unwrap());
    let targets = wrap_targets(req);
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
            "keyTargetHash": compute_container_kek_recipient_target_hash(&targets).unwrap(),
            "parentContainerKeyEpochId": key_epoch["parentContainerKeyEpochId"],
        },
    })
}

/// The server's acknowledgement of a `container.recite` in `prev_state`.
pub(crate) fn build_recite_ack(req: &Value, prev_state: &Value, forge_digest: bool) -> Value {
    let full = bundle_after(req, prev_state);
    let digest = if forge_digest {
        "00".repeat(32)
    } else {
        compute_access_manifest_bundle_digest(&to_served_access_manifest_bundle(&full).unwrap())
            .unwrap()
    };
    json!({
        "bundleDigest": digest,
        "containerId": req["event"]["objectId"],
        "organizationId": req["event"]["organizationId"],
        "parentId": full["state"]["parentContainerId"],
        "systemSlot": full["state"]["systemSlot"],
        "manifestHead": { "epoch": full["state"]["epoch"], "manifestHash": full["manifestHash"] },
        "eventHash": full["event"]["eventHash"],
        "createdAt": "2026-04-01T00:00:00.000Z",
        "updatedAt": "2026-04-01T00:00:00.000Z",
    })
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

/// Applies an acknowledged container share or rekey request to a full projection.
pub(crate) fn apply_mutation_to_projection(
    proj: &mut Value,
    req: &Value,
    ack: &Value,
    include_targets: bool,
) {
    let idx = proj["path"].as_array().unwrap().len() - 1;
    let prev_leaf = proj["path"][idx].clone();
    let next_bundle = bundle_after(req, &prev_leaf["state"]);
    let mut history = vec![prev_leaf];
    if let Some(prev_hist) = proj["containerKeks"][idx]["containerManifestHistory"].as_array() {
        history.extend(prev_hist.iter().cloned());
    }
    proj["path"][idx] = next_bundle.clone();
    let mut kek = proj["containerKeks"][idx].clone();
    kek["accessManifestHash"] = next_bundle["manifestHash"].clone();
    kek["containerManifestHistory"] = Value::Array(history);
    kek["keyEpoch"] = req["keyEpoch"].clone();
    kek["keyring"] = req["keyring"].clone();
    kek["recipientTargets"] = if include_targets {
        wrap_targets(req)
    } else {
        Value::Null
    };
    kek["wraps"] = req["wraps"].clone();
    for field in [
        "containerKeyEpoch",
        "containerKeyEpochId",
        "keyEpochHash",
        "keyringHash",
        "keyTargetHash",
        "parentContainerKeyEpochId",
    ] {
        kek[field] = ack["containerKek"][field].clone();
    }
    proj["containerKeks"][idx] = kek;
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
