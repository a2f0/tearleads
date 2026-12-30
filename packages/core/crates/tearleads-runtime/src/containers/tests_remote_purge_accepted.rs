//! What a server answers for a document once it has accepted that it leaves a folder.

use serde_json::{Value, json};
use tearleads_core::keying::container::access::{AccessEvent, access_event_hash};
use tearleads_core::keying::read_artifact;
use tearleads_engine::sync::mutations::derive_document_link_set_manifest_from_state;
use tearleads_engine::sync::projections_wire::{
    DecodedDocumentProjectionItem, HeldProjectionCitations,
    decode_document_writer_projections_batch,
};
use tearleads_engine::sync::{artifact_from_json, hex_lower};

use crate::documents::tests_moved_note_place::served_note;

/// The document that `served` answers for, with its signed states in place.
pub(super) fn read_served(served: &Value, document_id: &str) -> Value {
    let mut batch = decode_document_writer_projections_batch(
        served,
        &[document_id.to_owned()],
        &HeldProjectionCitations::default(),
    )
    .unwrap();
    let DecodedDocumentProjectionItem::Projection { projection, .. } = batch.results.remove(0)
    else {
        panic!("missing decoded projection");
    };
    projection
}

/// The answer after `request`, which takes the document of `served` out of a folder. The
/// state in it is the one that the device has signed.
pub(super) fn served_after_unlink(served: &Value, document_id: &str, request: &Value) -> Value {
    let mut note = read_served(served, document_id);
    let before = note["documentManifest"].take();
    let folder = &request["body"]["containerId"];
    let signed = artifact_from_json(&request["event"]).unwrap();
    let event_hash = read_artifact(Some(&signed), "signedAccessEvent", |event| {
        access_event_hash(&AccessEvent::normalize(event)?)
    });
    let event_hash = hex_lower(&event_hash.unwrap().unwrap());
    let mut linked = before["state"]["linkedContainerIds"].clone();
    linked.as_array_mut().unwrap().retain(|id| id != folder);
    let after = derive_document_link_set_manifest_from_state(&json!({
        "version": 1, "documentId": document_id,
        "organizationId": before["state"]["organizationId"],
        "epoch": before["state"]["epoch"].as_u64().unwrap() + 1,
        "previousManifestHash": before["manifestHash"], "eventHash": event_hash,
        "linkedContainerIds": linked,
    }))
    .unwrap();
    assert_eq!(request["expectedManifestHash"], json!(after.manifest_hash));

    note["documentManifestHistory"]
        .as_array_mut()
        .unwrap()
        .push(before);
    let paths = note["authorizingContainerPaths"].as_array_mut().unwrap();
    paths.retain(|path| path["containerId"] != *folder);
    let mut keys = request["contentKeyBundle"].clone();
    keys["documentId"] = json!(document_id);
    let targets = keys["targets"].as_array().unwrap();
    let of_targets = |field: &str| {
        targets
            .iter()
            .map(|one| one[field].clone())
            .collect::<Value>()
    };
    let refs = targets.iter().map(|one| {
        json!({
            "containerId": one["containerId"], "containerKeyEpoch": one["containerKeyEpoch"],
            "containerKeyEpochId": one["containerKeyEpochId"],
            "containerManifestHash": one["containerManifestHash"],
        })
    });
    note["documentKekTargets"] = json!({
        "documentId": document_id, "linkSetManifestHash": after.manifest_hash,
        "documentKeyTargetHash": keys["targetHash"],
        "linkedContainerManifestHashes": of_targets("containerManifestHash"),
        "linkedContainerKeyEpochIds": of_targets("containerKeyEpochId"),
        "targets": refs.collect::<Value>(),
    });
    note["contentKeyBundle"] = keys;
    note["documentManifest"] = json!({
        "event": {
            "body": request["body"], "event": request["event"], "eventHash": event_hash,
        },
        "manifest": after.manifest, "manifestHash": after.manifest_hash, "state": after.state,
    });
    served_note(&note)
}
