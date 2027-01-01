#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::HttpResponse;

use super::sync_container_test_helpers::{
    SplitMixRng, UserActor, ack_from_mutation_request, make_root_plan, signer_keys_for,
};
use super::sync_transport_tests::json_resp;
use crate::blobs::PureRustBulkCrypto;
use crate::sync::WriterKeyMap;
use crate::sync::crypto_dek_wrap::compute_document_content_key_target_hash;
use crate::sync::mutations::{
    AccessEventSignInput, ContainerCreatePlan, ContainerRotationPlan, ContainerShareRecipient,
    MetadataDocumentCreatePlan, build_container_share_plan, build_metadata_document_create_plan,
    derive_document_link_set_manifest_from_state, sign_access_event,
};
use crate::sync::projections_wire::to_served_access_manifest_bundle;
use crate::sync::recipient_checkpoints::RecipientCheckpoints;
use crate::test_support::{FixedClock, TestRng};

fn collect_bundle_hashes(
    items: &[Value],
    bundles: &mut serde_json::Map<String, Value>,
) -> Vec<Value> {
    items
        .iter()
        .map(|bundle| {
            let hash = bundle["manifestHash"].as_str().unwrap().to_owned();
            bundles.insert(
                hash.clone(),
                to_served_access_manifest_bundle(bundle).unwrap(),
            );
            Value::String(hash)
        })
        .collect()
}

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
        .map(|arr| collect_bundle_hashes(arr, &mut bundles))
        .unwrap_or_default();
    let wire_public_paths: Vec<Value> = doc_proj
        .get("linkedContainerPublicPaths")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .map(|entry| {
                    let hashes =
                        collect_bundle_hashes(entry["path"].as_array().unwrap(), &mut bundles);
                    json!({
                        "containerId": entry["containerId"],
                        "containerKeyEpoch": entry["containerKeyEpoch"],
                        "path": hashes,
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    let wire_cited_paths: Vec<Value> = doc_proj
        .get("documentManifestContainerPaths")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .map(|path| {
            Value::Array(collect_bundle_hashes(
                path.as_array().unwrap(),
                &mut bundles,
            ))
        })
        .collect();
    let wire_earlier: Vec<Value> = doc_proj["documentContainerManifestHistory"]
        .as_array()
        .map(|arr| collect_bundle_hashes(arr, &mut bundles))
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
    let path_hashes = collect_bundle_hashes(proj["path"].as_array().unwrap(), bundles);
    let wire_keks: Vec<Value> = proj["containerKeks"]
        .as_array()
        .unwrap()
        .iter()
        .map(|k| {
            let mut copy = k.as_object().unwrap().clone();
            let h_hashes =
                collect_bundle_hashes(k["containerManifestHistory"].as_array().unwrap(), bundles);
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

pub(crate) struct LinkedDocPairFixture {
    pub(crate) rng: SplitMixRng,
    pub(crate) alice: UserActor,
    pub(crate) bob: UserActor,
    pub(crate) root: ContainerCreatePlan,
    pub(crate) other: ContainerCreatePlan,
    pub(crate) signer_keys: WriterKeyMap,
    pub(crate) known_keks: tearleads_core::canonical::StringMap<zeroize::Zeroizing<[u8; 32]>>,
    pub(crate) clock: FixedClock,
    pub(crate) now: &'static str,
}

impl LinkedDocPairFixture {
    pub(crate) fn new(key_seed: u8, rng_seed: u64, clock_ms: u64) -> Self {
        let mut key_rng = TestRng(key_seed);
        let rng = SplitMixRng(rng_seed);
        let alice = UserActor::new(&mut key_rng, "org-1", "alice", "dev-a");
        let bob = UserActor::new(&mut key_rng, "org-1", "bob", "dev-b");
        let root = make_root_plan(&mut key_rng, "org-1", "ctr-root", &alice);
        let other = make_root_plan(&mut key_rng, "org-1", "ctr-other", &bob);
        let signer_keys = signer_keys_for(&[&alice, &bob]);
        Self {
            rng,
            alice,
            bob,
            root,
            other,
            signer_keys,
            known_keks: tearleads_core::canonical::StringMap::new(),
            clock: FixedClock(clock_ms),
            now: "2026-04-01T00:00:00.000Z",
        }
    }

    /// A document in `root` and in Bob's `other`, which is served with `other_key_epoch`.
    pub(crate) fn linked_projection(
        &mut self,
        other_key_epoch: u32,
    ) -> (MetadataDocumentCreatePlan, Value) {
        build_linked_public_path_doc_projection(
            &mut self.rng,
            (&self.alice, &self.bob),
            (&self.root, &self.other),
            other_key_epoch,
            self.now,
        )
    }
}

/// Builds a document projection linked into both `root` (shared from `alice` to `bob`)
/// and `bob`'s `other` (served as a `linkedContainerPublicPaths` entry with `other_key_epoch`).
fn build_linked_public_path_doc_projection(
    rng: &mut SplitMixRng,
    (alice, bob): (&UserActor, &UserActor),
    (root, other): (&ContainerCreatePlan, &ContainerCreatePlan),
    other_key_epoch: u32,
    signed_at: &str,
) -> (MetadataDocumentCreatePlan, Value) {
    let doc_plan =
        build_metadata_document_create_plan(rng, root, &alice.author, signed_at).unwrap();
    let (root_shared, root_shared_mh) =
        share_container_with_writer(rng, &root.writer_projection, alice, bob, signed_at);
    let (doc_v2_manifest, doc_v2_mh) = sign_document_link_manifest(
        rng,
        &doc_plan,
        &root_shared_mh,
        "ctr-other",
        &other.head.manifest_hash,
        bob,
        signed_at,
    );
    let targets = json!([
        {
            "containerId": "ctr-other",
            "containerManifestHash": other.head.manifest_hash,
            "containerKeyEpochId": other.container_key_epoch_id,
            "containerKeyEpoch": other_key_epoch,
        },
        {
            "containerId": "ctr-root",
            "containerManifestHash": root_shared_mh,
            "containerKeyEpochId": root.container_key_epoch_id,
            "containerKeyEpoch": 1,
        },
    ]);
    let target_hash = compute_document_content_key_target_hash(&targets).unwrap();
    let mut stale_ckb = doc_plan.request["contentKeyBundle"].clone();
    stale_ckb["documentId"] = Value::String(doc_plan.document_id.clone());
    let proj = json!({
        "documentId": doc_plan.document_id,
        "documentManifest": doc_v2_manifest,
        "documentManifestHistory": [doc_plan.manifest_bundle],
        "authorizingContainerPaths": [root_shared],
        "linkedContainerPublicPaths": [{
            "containerId": "ctr-other",
            "containerKeyEpoch": other_key_epoch,
            "path": other.writer_projection["path"],
        }],
        "contentKeyBundle": stale_ckb,
        "documentKekTargets": {
            "linkSetManifestHash": doc_v2_mh,
            "documentKeyTargetHash": target_hash,
            "targets": targets,
        },
    });
    (doc_plan, proj)
}

/// Builds a document writer projection authorizing a single rotated `ctr-root` epoch.
pub(crate) fn build_single_root_doc_projection(
    doc_plan: &MetadataDocumentCreatePlan,
    root_plan: &ContainerRotationPlan,
    key_epoch: u32,
    ckb: &Value,
    link_set_manifest_hash: &str,
) -> Value {
    let targets = json!([{
        "containerId": "ctr-root",
        "containerManifestHash": root_plan.head.manifest_hash,
        "containerKeyEpochId": root_plan.container_key_epoch_id,
        "containerKeyEpoch": key_epoch,
    }]);
    let th = compute_document_content_key_target_hash(&targets).unwrap();
    json!({
        "documentId": doc_plan.document_id,
        "documentManifest": doc_plan.manifest_bundle,
        "authorizingContainerPaths": [root_plan.writer_projection],
        "linkedContainerPublicPaths": [],
        "contentKeyBundle": ckb,
        "documentKekTargets": {
            "linkSetManifestHash": link_set_manifest_hash,
            "documentKeyTargetHash": th,
            "targets": targets,
        },
    })
}
