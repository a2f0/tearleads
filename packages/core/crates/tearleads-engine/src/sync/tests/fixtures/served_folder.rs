//! A folder as the server serves it, and what the server does with a signed change of it.

#![allow(clippy::unwrap_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{HttpRequest, HttpResponse};
use tearleads_core::canonical::{KeyingHashDomain, keying_domain_hash, parse_canonical_json};

use crate::sync::crypto_kek_wrap::{
    compute_container_kek_keyring_hash, compute_container_kek_recipient_target_hash,
    compute_container_key_epoch_hash,
};
use crate::sync::hex_lower;
use crate::sync::mutations::derive_container_manifest_from_state;
use crate::sync::projections_wire::{
    compute_access_manifest_bundle_digest, to_served_access_manifest_bundle,
};
use crate::test_support::json_resp;

use super::super::sync_container_test_helpers::DynamicMockHttp;

const NOW: &str = "2026-04-01T00:00:00.000Z";

/// What the body of a change can say about the next state of the folder.
const STATED: [&str; 9] = [
    "parentContainerId",
    "parentManifestHash",
    "metadataDocumentId",
    "systemSlot",
    "containerKeyEpochId",
    "containerKeyPublicKey",
    "directGrants",
    "referencedPrincipalHeads",
    "referencedUserDeviceHeads",
];

const SUBJECT: &[&str] = &["subjectType", "subjectId"];

/// The last signed change of the folder that `projection` shows, with the state it led to.
pub(crate) fn leaf_bundle(projection: &Value) -> &Value {
    projection["path"].as_array().unwrap().last().unwrap()
}

/// The current key of the folder that `projection` shows.
pub(crate) fn leaf_kek(projection: &Value) -> &Value {
    let keks = projection["containerKeks"].as_array().unwrap();
    keks.last().unwrap()
}

/// The answer to `request`, which makes a folder, or changes the one that `before` shows.
pub(crate) fn change_ack(request: &Value, before: Option<&Value>) -> Value {
    let state = before.map(|it| &leaf_bundle(it)["state"]);
    let keyring = before.map(|it| &leaf_kek(it)["keyring"]);
    answer(request, &next_bundle(request, state), keyring)
}

/// Alters the current state of `folder`, and gives it the hashes that fit. The signed event
/// stays as it is, so it no longer leads to this state.
pub(crate) fn forge_state(folder: &mut Value, alter: impl FnOnce(&mut Value)) {
    let leaf = folder["path"].as_array_mut().unwrap().last_mut().unwrap();
    alter(&mut leaf["state"]);
    let derived = derive_container_manifest_from_state(&leaf["state"]).unwrap();
    leaf["state"] = derived.state;
    leaf["manifest"] = derived.manifest;
    leaf["manifestHash"] = json!(derived.manifest_hash);
}

/// Serves `folder` with the change `request` from now on, and returns the answer to it.
pub(crate) fn accept_change(folder: &mut Value, request: &Value) -> Value {
    accept(folder, None, request)
}

/// [`accept_change`] for a move into the folder that `parent` shows.
pub(crate) fn accept_move(folder: &mut Value, parent: &Value, request: &Value) -> Value {
    accept(folder, Some(parent), request)
}

/// A server that takes every change of `folder` as if it were the first one.
pub(crate) fn take_changes_of(
    folder: Value,
) -> DynamicMockHttp<impl FnMut(&HttpRequest) -> HttpResponse> {
    DynamicMockHttp::new(move |request: &HttpRequest| {
        let change = serde_json::from_slice(&request.body).unwrap();
        json_resp(200, &change_ack(&change, Some(&folder)))
    })
}

/// The folder that `request` makes in the one that `parent` shows, and the answer to it.
pub(crate) fn accept_new_folder(parent: &Value, request: &Value) -> (Value, Value) {
    let bundle = next_bundle(request, None);
    let ack = answer(request, &bundle, None);
    let kek = next_kek(request, &bundle, &ack, &Value::Null, &[]);
    let (path, keks) = (&parent["path"], &parent["containerKeks"]);
    let folder = json!({
        "containerId": ack["containerId"],
        "organizationId": ack["organizationId"],
        "path": with_last(path.as_array().unwrap(), bundle),
        "containerKeks": with_last(keks.as_array().unwrap(), kek),
    });
    (folder, ack)
}

fn accept(folder: &mut Value, parent: Option<&Value>, request: &Value) -> Value {
    let (before, kek) = (leaf_bundle(folder).clone(), leaf_kek(folder).clone());
    let bundle = next_bundle(request, Some(&before["state"]));
    let ack = answer(request, &bundle, Some(&kek["keyring"]));

    let path = folder["path"].as_array().unwrap();
    let keks = folder["containerKeks"].as_array().unwrap();
    let (ancestors, ancestor_keks) = parent.map_or_else(
        || (&path[..path.len() - 1], &keks[..keks.len() - 1]),
        |it| {
            let keks = it["containerKeks"].as_array().unwrap();
            (it["path"].as_array().unwrap().as_slice(), keks.as_slice())
        },
    );
    let mut history = vec![before];
    if parent.is_some() {
        history.extend(path.iter().rev().nth(1).cloned());
    }
    let earlier = kek["containerManifestHistory"].as_array().unwrap();
    history.extend(earlier.iter().cloned());

    let next = next_kek(request, &bundle, &ack, &kek["keyring"], &history);
    let keks = with_last(ancestor_keks, next);
    folder["path"] = with_last(ancestors, bundle);
    folder["containerKeks"] = keks;
    ack
}

fn with_last(above: &[Value], last: Value) -> Value {
    above.iter().cloned().chain([last]).collect()
}

/// The folder after the signed change `request`. What that does not name stays as `before` has it.
fn next_bundle(request: &Value, before: Option<&Value>) -> Value {
    let (body, event) = (&request["body"], &request["event"]);
    let mut state = before.cloned().unwrap_or_else(|| json!({}));
    for field in STATED {
        if let Some(value) = body.get(field) {
            state[field] = value.clone();
        }
    }
    match body["eventType"].as_str().unwrap() {
        "container.create" | "container.rekey" | "container.move" => {}
        "container.revoke" => {
            remove(&mut state["directGrants"], SUBJECT, body);
            if body["subjectType"] == "group" {
                let group = json!({ "principalId": body["subjectId"] });
                remove(
                    &mut state["referencedPrincipalHeads"],
                    &["principalId"],
                    &group,
                );
            }
        }
        "container.grant" => {
            for (list, id, entry) in [
                ("directGrants", SUBJECT, "grant"),
                (
                    "referencedPrincipalHeads",
                    &["principalId"],
                    "referencedPrincipalHead",
                ),
                (
                    "referencedUserDeviceHeads",
                    &["userId"],
                    "referencedUserDeviceHead",
                ),
            ] {
                if !body[entry].is_null() {
                    remove(&mut state[list], id, &body[entry]);
                    state[list]
                        .as_array_mut()
                        .unwrap()
                        .push(body[entry].clone());
                }
            }
        }
        other => panic!("unexpected eventType {other}"),
    }
    let event_text = event.to_string();
    let signed = parse_canonical_json(&event_text).unwrap();
    let event_hash = hex_lower(&keying_domain_hash(KeyingHashDomain::AccessEvent, &signed));
    let epoch = before.map_or(1, |it| it["epoch"].as_u64().unwrap() + 1);
    for (field, value) in [
        ("version", json!(1)),
        ("containerId", event["objectId"].clone()),
        ("organizationId", event["organizationId"].clone()),
        ("epoch", json!(epoch)),
        (
            "previousManifestHash",
            event["previousManifestHash"].clone(),
        ),
        ("eventHash", json!(event_hash)),
    ] {
        state[field] = value;
    }
    let derived = derive_container_manifest_from_state(&state).unwrap();
    json!({
        "event": { "body": body, "event": event, "eventHash": event_hash },
        "manifest": derived.manifest,
        "manifestHash": derived.manifest_hash,
        "state": derived.state,
    })
}

/// Takes the entry out of `list` that has the same `id` fields as `entry`.
fn remove(list: &mut Value, id: &[&str], entry: &Value) {
    let list = list.as_array_mut().unwrap();
    list.retain(|it| id.iter().any(|&field| it[field] != entry[field]));
}

fn answer(request: &Value, bundle: &Value, keyring: Option<&Value>) -> Value {
    let (state, key_epoch) = (&bundle["state"], &request["keyEpoch"]);
    let served = to_served_access_manifest_bundle(bundle).unwrap();
    let wraps = request["wraps"].as_array().unwrap();
    let targets = wraps.iter().map(|wrap| {
        json!({
            "recipientKind": wrap["recipientKind"],
            "recipientId": wrap["recipientId"],
            "recipientKeyEpochId": wrap["recipientKeyEpochId"],
            "recipientKeyFingerprint": wrap["recipientKeyFingerprint"],
        })
    });
    let keyring = [Some(&request["keyring"]), keyring];
    let mut keyrings = keyring.into_iter().flatten().filter(|it| !it.is_null());
    let keyring_hash = keyrings
        .next()
        .map(|it| compute_container_kek_keyring_hash(it).unwrap());
    json!({
        "bundleDigest": compute_access_manifest_bundle_digest(&served).unwrap(),
        "containerId": state["containerId"],
        "organizationId": state["organizationId"],
        "parentId": state["parentContainerId"],
        "systemSlot": state["systemSlot"],
        "manifestHead": { "epoch": state["epoch"], "manifestHash": bundle["manifestHash"] },
        "eventHash": state["eventHash"],
        "createdAt": NOW,
        "updatedAt": NOW,
        "containerKek": {
            "containerKeyEpoch": key_epoch["keyEpoch"],
            "containerKeyEpochId": key_epoch["id"],
            "keyEpochHash": compute_container_key_epoch_hash(key_epoch).unwrap(),
            "keyringHash": keyring_hash,
            "keyTargetHash": compute_container_kek_recipient_target_hash(&targets.collect())
                .unwrap(),
            "parentContainerKeyEpochId": key_epoch["parentContainerKeyEpochId"],
        },
    })
}

/// The key of the folder after `request`. A change that makes no new one keeps `keyring`.
fn next_kek(
    request: &Value,
    bundle: &Value,
    ack: &Value,
    keyring: &Value,
    history: &[Value],
) -> Value {
    let (sent, kek) = (&request["keyring"], &ack["containerKek"]);
    json!({
        "containerId": ack["containerId"],
        "accessManifestHash": bundle["manifestHash"],
        "containerKeyEpoch": kek["containerKeyEpoch"],
        "containerKeyEpochId": kek["containerKeyEpochId"],
        "containerManifestHistory": history,
        "keyEpoch": request["keyEpoch"],
        "keyEpochHash": kek["keyEpochHash"],
        "keyring": if sent.is_null() { keyring } else { sent },
        "keyTargetHash": kek["keyTargetHash"],
        "parentContainerKeyEpochId": kek["parentContainerKeyEpochId"],
        "recipientTargets": Value::Null,
        "wraps": request["wraps"],
    })
}
