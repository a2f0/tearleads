//! Proofs that folders were deleted, as people sign them and as the server sends them.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Map, Value, json};
use tearleads_client::ports::{HttpResponse, RngPort};

use crate::sync::mutations::{AccessEventSignInput, ContainerMutationAuthor, sign_access_event};
use crate::sync::projections_wire::to_served_access_manifest_bundle;
use crate::sync_transport_tests::json_resp;

/// `author` signs that `folder` is deleted where it is, whether or not they may. Returns
/// the proof in the form that the engine decodes it to, with the states of `folder` as
/// its history.
pub(crate) fn sign_deletion<R: RngPort>(
    rng: &mut R,
    folder: &Value,
    author: &ContainerMutationAuthor,
) -> Value {
    let path = folder["path"].as_array().unwrap();
    let hash_of = |state: &Value| state["manifestHash"].as_str().unwrap().to_owned();
    let hashes: Vec<String> = path.iter().map(hash_of).collect();
    let mut sorted = hashes.clone();
    sorted.sort_unstable();
    let body = json!({
        "eventType": "container.delete",
        "authorizingContainerManifestHashes": hashes,
    });
    let input = AccessEventSignInput {
        object_kind: "container",
        object_id: folder["containerId"].as_str().unwrap(),
        organization_id: folder["organizationId"].as_str().unwrap(),
        event_type: "container.delete",
        previous_manifest_hash: hashes.last().map(String::as_str),
        dependency_manifest_hashes: &sorted,
        body: &body,
        event_id: "00000000-0000-4000-8000-0000000000d1",
        signed_at: "2026-04-02T00:00:00.000Z",
    };
    let signed = sign_access_event(rng, &input, author).unwrap();
    let levels = folder["containerKeks"].as_array().unwrap().iter();
    let earlier = levels.flat_map(|level| level["containerManifestHistory"].as_array().unwrap());
    let earlier: Vec<&Value> = earlier.collect();
    json!({
        "containerId": folder["containerId"],
        "organizationId": folder["organizationId"],
        "path": path,
        "containerKeks": [{ "containerManifestHistory": earlier }],
        "policyEvidence": { "organizationPayloads": [] },
        "deletion": { "event": { "event": signed.event, "body": body } },
    })
}

/// The result for a folder that was deleted, with its `proof`. Adds the states that the
/// proof cites to `bundles`.
pub(crate) fn deletion_result(proof: &Value, bundles: &mut Map<String, Value>) -> Value {
    let mut cite = |states: &Value| {
        let states = states.as_array().unwrap().iter();
        let hashes = states.map(|state| {
            let hash = state["manifestHash"].as_str().unwrap().to_owned();
            let served = to_served_access_manifest_bundle(state).unwrap();
            let _ = bundles.insert(hash.clone(), served);
            hash
        });
        hashes.collect::<Vec<String>>()
    };
    json!({
        "containerId": proof["containerId"],
        "failure": { "status": 404, "code": "container_not_found", "error": "deleted" },
        "deletion": {
            "organizationId": proof["organizationId"],
            "event": proof["deletion"]["event"]["event"],
            "body": proof["deletion"]["event"]["body"],
            "path": cite(&proof["path"]),
            "containerManifestHistory":
                cite(&proof["containerKeks"][0]["containerManifestHistory"]),
        },
    })
}

/// The server's answer for the folders that `proofs` are about.
pub(crate) fn encode_deletions(proofs: &[&Value]) -> HttpResponse {
    let (mut bundles, mut evidence) = (Map::new(), Map::new());
    let mut results = Vec::new();
    for proof in proofs {
        let organization_id = proof["organizationId"].as_str().unwrap();
        let _ = evidence.insert(organization_id.to_owned(), proof["policyEvidence"].clone());
        results.push(deletion_result(proof, &mut bundles));
    }
    let answer = json!({
        "bundles": bundles, "omittedBundles": [],
        "policyEvidenceByOrganization": evidence, "results": results,
    });
    json_resp(200, &answer)
}
