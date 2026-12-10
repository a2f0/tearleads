#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::HttpResponse;

use crate::sync::projections_wire::to_served_access_manifest_bundle;
use crate::sync_transport_tests::json_resp;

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
                    "documentContainerManifestHistory": [],
                    "documentManifestContainerPaths": [],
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
