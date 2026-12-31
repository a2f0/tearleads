#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::HttpResponse;

use super::sync_container_test_helpers::{SplitMixRng, UserActor, ack_from_mutation_request};
use super::sync_transport_tests::json_resp;
use crate::blobs::PureRustBulkCrypto;
use crate::sync::mutations::{
    AccessEventSignInput, ContainerShareRecipient, MetadataDocumentCreatePlan,
    build_container_share_plan, derive_document_link_set_manifest_from_state, sign_access_event,
};
use crate::sync::projections_wire::to_served_access_manifest_bundle;
use crate::sync::recipient_checkpoints::RecipientCheckpoints;

pub(crate) fn encode_container_query_response(projections: &[&Value]) -> HttpResponse {
    let mut bundles = serde_json::Map::new();
    let mut policy_by_org = serde_json::Map::new();
    let mut results = Vec::new();
    for proj in projections {
        let cid = proj["containerId"].as_str().unwrap();
        let oid = proj["organizationId"].as_str().unwrap();
        let _ = policy_by_org
            .entry(oid.to_owned())
            .or_insert_with(|| json!({ "organizationPayloads": [] }));
        let wire_proj = encode_keying_path_for_query(proj, &mut bundles);
        results.push(json!({ "containerId": cid, "projection": wire_proj }));
    }
    json_resp(
        200,
        &json!({
            "bundles": Value::Object(bundles),
            "omittedBundles": [],
            "policyEvidenceByOrganization": Value::Object(policy_by_org),
            "results": results,
        }),
    )
}

pub(crate) fn encode_document_query_response(doc_proj: &Value) -> HttpResponse {
    let mut bundles = serde_json::Map::new();
    let mut policy_by_org = serde_json::Map::new();
    let did = doc_proj["documentId"].as_str().unwrap();
    let dm = &doc_proj["documentManifest"];
    let oid = dm["state"]["organizationId"].as_str().unwrap();
    policy_by_org.insert(oid.to_owned(), json!({ "organizationPayloads": [] }));
    let dm_hash = dm["manifestHash"].as_str().unwrap().to_owned();
    bundles.insert(
        dm_hash.clone(),
        to_served_access_manifest_bundle(dm).unwrap(),
    );
    let wire_doc_hist: Vec<Value> = doc_proj
        .get("documentManifestHistory")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .map(|b| {
                    let h = b["manifestHash"].as_str().unwrap().to_owned();
                    bundles.insert(h.clone(), to_served_access_manifest_bundle(b).unwrap());
                    Value::String(h)
                })
                .collect()
        })
        .unwrap_or_default();
    let wire_public_paths: Vec<Value> = doc_proj
        .get("linkedContainerPublicPaths")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .map(|entry| {
                    let hashes: Vec<Value> = entry["path"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .map(|b| {
                            let h = b["manifestHash"].as_str().unwrap().to_owned();
                            bundles.insert(h.clone(), to_served_access_manifest_bundle(b).unwrap());
                            Value::String(h)
                        })
                        .collect();
                    json!({
                        "containerId": entry["containerId"],
                        "containerKeyEpoch": entry["containerKeyEpoch"],
                        "path": hashes,
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    let mut cite = |bundle: &Value| {
        let hash = bundle["manifestHash"].as_str().unwrap().to_owned();
        bundles.insert(
            hash.clone(),
            to_served_access_manifest_bundle(bundle).unwrap(),
        );
        Value::String(hash)
    };
    let wire_cited_paths: Vec<Value> = doc_proj
        .get("documentManifestContainerPaths")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .map(|path| path.as_array().unwrap().iter().map(&mut cite).collect())
        .collect();
    let wire_earlier: Vec<Value> = doc_proj["documentContainerManifestHistory"]
        .as_array()
        .into_iter()
        .flatten()
        .map(&mut cite)
        .collect();
    let wire_auth: Vec<Value> = doc_proj["authorizingContainerPaths"]
        .as_array()
        .unwrap()
        .iter()
        .map(|ap| encode_keying_path_for_query(ap, &mut bundles))
        .collect();
    json_resp(
        200,
        &json!({
            "bundles": Value::Object(bundles),
            "omittedBundles": [],
            "policyEvidenceByOrganization": Value::Object(policy_by_org),
            "results": [{
                "documentId": did,
                "projection": {
                    "documentId": did,
                    "organizationId": oid,
                    "documentManifest": dm_hash,
                    "documentManifestHistory": wire_doc_hist,
                    "documentContainerManifestHistory": wire_earlier,
                    "documentManifestContainerPaths": wire_cited_paths,
                    "authorizingContainerPaths": wire_auth,
                    "linkedContainerPublicPaths": wire_public_paths,
                    "contentKeyBundle": doc_proj["contentKeyBundle"],
                    "documentKekTargets": doc_proj["documentKekTargets"],
                },
            }],
        }),
    )
}

fn encode_keying_path_for_query(
    proj: &Value,
    bundles: &mut serde_json::Map<String, Value>,
) -> Value {
    let path_hashes: Vec<Value> = proj["path"]
        .as_array()
        .unwrap()
        .iter()
        .map(|b| {
            let mh = b["manifestHash"].as_str().unwrap().to_owned();
            bundles.insert(mh.clone(), to_served_access_manifest_bundle(b).unwrap());
            Value::String(mh)
        })
        .collect();
    let wire_keks: Vec<Value> = proj["containerKeks"]
        .as_array()
        .unwrap()
        .iter()
        .map(|k| {
            let mut copy = k.as_object().unwrap().clone();
            let h_hashes: Vec<Value> = k["containerManifestHistory"]
                .as_array()
                .unwrap()
                .iter()
                .map(|hb| {
                    let mh = hb["manifestHash"].as_str().unwrap().to_owned();
                    bundles.insert(mh.clone(), to_served_access_manifest_bundle(hb).unwrap());
                    Value::String(mh)
                })
                .collect();
            copy.insert(
                "containerManifestHistory".to_owned(),
                Value::Array(h_hashes),
            );
            Value::Object(copy)
        })
        .collect();
    let mut wire_proj = proj.as_object().unwrap().clone();
    wire_proj.remove("policyEvidence");
    wire_proj.insert("path".to_owned(), Value::Array(path_hashes));
    wire_proj.insert("containerKeks".to_owned(), Value::Array(wire_keks));
    Value::Object(wire_proj)
}

/// Applies a valid `container.grant` (`write`) from `owner` to `recipient`, returning
/// the post-share `ContainerWriterProjection` and its new leaf `manifestHash`.
pub(crate) fn share_container_with_writer(
    rng: &mut SplitMixRng,
    owner_proj: &Value,
    owner: &UserActor,
    recipient: &UserActor,
    signed_at: &str,
) -> (Value, String) {
    share_container_at(rng, owner_proj, owner, recipient, "write", signed_at)
}

/// [`share_container_with_writer`] at any access level.
pub(crate) fn share_container_at(
    rng: &mut SplitMixRng,
    owner_proj: &Value,
    owner: &UserActor,
    recipient: &UserActor,
    access_level: &str,
    signed_at: &str,
) -> (Value, String) {
    let recipient = ContainerShareRecipient::User {
        target: &recipient.target,
        access_level,
    };
    share_container_to(rng, owner_proj, owner, &recipient, signed_at)
}

pub(crate) fn share_container_to(
    rng: &mut SplitMixRng,
    owner_proj: &Value,
    owner: &UserActor,
    recipient: &ContainerShareRecipient<'_>,
    signed_at: &str,
) -> (Value, String) {
    let plan = build_container_share_plan(
        &PureRustBulkCrypto,
        rng,
        &crate::sync::mutations::ContainerSharePlanInput {
            projection: crate::sync::mutations::ContainerProjectionWire::from_wire(owner_proj),
            recipient,
            author: &owner.author,
            caller_keys: &owner.caller_keys(),
            group_policies: &tearleads_core::canonical::StringMap::new(),
            checkpoints: &RecipientCheckpoints::none(),
            known_keks: &tearleads_core::canonical::StringMap::new(),
            signed_at,
        },
    )
    .unwrap();
    let prev_bundle = owner_proj["path"]
        .as_array()
        .unwrap()
        .last()
        .unwrap()
        .clone();
    let ack =
        ack_from_mutation_request(&plan.request, Some(&prev_bundle["state"]), None, None, None);
    let mut out = owner_proj.clone();
    let new_bundle = json!({
        "event": {
            "body": plan.head.body,
            "event": plan.head.event,
            "eventHash": plan.head.event_hash,
        },
        "manifest": plan.head.manifest,
        "manifestHash": plan.head.manifest_hash,
        "state": plan.head.state,
    });
    *out["path"].as_array_mut().unwrap().last_mut().unwrap() = new_bundle;
    let kek = out["containerKeks"]
        .as_array_mut()
        .unwrap()
        .last_mut()
        .unwrap();
    kek["accessManifestHash"] = json!(plan.head.manifest_hash);
    let mut hist = kek["containerManifestHistory"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    hist.push(prev_bundle);
    kek["containerManifestHistory"] = Value::Array(hist);
    kek["wraps"] = plan.request["wraps"].clone();
    kek["keyTargetHash"] = ack["containerKek"]["keyTargetHash"].clone();
    kek["recipientTargets"] = Value::Null;
    (out, plan.head.manifest_hash)
}

/// Signs a valid `document.link` manifest (`DocumentLinkAccessEventBody`) linking
/// `doc_plan` into `second_container_id`, citing both `auth_container_mh` and
/// `second_container_mh` in `dependencyManifestHashes`.
pub(crate) fn sign_document_link_manifest(
    rng: &mut SplitMixRng,
    doc_plan: &MetadataDocumentCreatePlan,
    auth_container_mh: &str,
    second_container_id: &str,
    second_container_mh: &str,
    signer: &UserActor,
    signed_at: &str,
) -> (Value, String) {
    sign_second_link(
        rng,
        (&doc_plan.document_id, &doc_plan.manifest_hash),
        [
            ("ctr-root", auth_container_mh),
            (second_container_id, second_container_mh),
        ],
        signer,
        signed_at,
    )
}

/// `signer` puts a document, named with the hash of its state, into the second of
/// `folders` as well. These are named in the same way.
pub(crate) fn sign_second_link(
    rng: &mut SplitMixRng,
    (document_id, manifest_hash): (&str, &str),
    folders: [(&str, &str); 2],
    signer: &UserActor,
    signed_at: &str,
) -> (Value, String) {
    let organization_id = &signer.author.organization_id;
    let mut linked = folders.map(|(id, _)| id);
    linked.sort_unstable();
    let body = json!({
        "blobRewraps": [],
        "eventType": "document.link",
        "containerId": folders[1].0,
        "containerManifestHash": folders[1].1,
    });
    let signed_ev = sign_access_event(
        rng,
        &AccessEventSignInput {
            object_kind: "document",
            object_id: document_id,
            organization_id,
            event_type: "document.link",
            previous_manifest_hash: Some(manifest_hash),
            dependency_manifest_hashes: &folders.map(|(_, hash)| hash.to_owned()),
            body: &body,
            event_id: "33333333-3333-4333-8333-333333333333",
            signed_at,
        },
        &signer.author,
    )
    .unwrap();
    let derived = derive_document_link_set_manifest_from_state(&json!({
        "version": 1,
        "documentId": document_id,
        "organizationId": organization_id,
        "epoch": 2,
        "previousManifestHash": manifest_hash,
        "eventHash": signed_ev.event_hash,
        "linkedContainerIds": linked,
    }))
    .unwrap();
    let bundle = json!({
        "event": { "body": body, "event": signed_ev.event, "eventHash": signed_ev.event_hash },
        "manifest": derived.manifest,
        "manifestHash": derived.manifest_hash,
        "state": derived.state,
    });
    (bundle, derived.manifest_hash)
}
