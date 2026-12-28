//! Cryptographically valid stateful mock sync server for end-to-end
//! `seedLocalContinuity` -> `WasmSyncRuntime` sync tests.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeMap;

use serde_json::{Value, json};
use tearleads_core::canonical::{KeyingHashDomain, keying_domain_hash, parse_canonical_json};
use tearleads_engine::sync::crypto_kek_wrap::{
    compute_container_kek_recipient_target_hash, compute_container_key_epoch_hash,
};
use tearleads_engine::sync::hex_lower;
use tearleads_engine::sync::mutations::derive_container_manifest_from_state;
use tearleads_engine::sync::projections_wire::{
    compute_access_manifest_bundle_digest, to_served_access_manifest_bundle,
};

use crate::tests_live_sync::ORG_ID;

#[path = "tests_seed_sync_server_docs.rs"]
pub(crate) mod docs;

#[derive(Clone)]
pub(crate) struct StoredContainer {
    pub(crate) proj_wire: Value,
    pub(crate) bundles: BTreeMap<String, Value>,
    pub(crate) meta_doc_id: Option<String>,
}

#[derive(Clone)]
pub(crate) struct StoredDoc {
    pub(crate) doc_id: String,
    pub(crate) org_id: String,
    pub(crate) manifest_hash: String,
    pub(crate) manifest_bundle: Value,
    pub(crate) linked_containers: Vec<String>,
    pub(crate) content_key_bundle: Value,
    pub(crate) kek_targets: Value,
    pub(crate) updates: Vec<Value>,
}

#[derive(Default)]
pub(crate) struct SeedSyncServer {
    pub(crate) containers: BTreeMap<String, StoredContainer>,
    pub(crate) docs: BTreeMap<String, StoredDoc>,
    pub(crate) synced_docs: Vec<String>,
    pub(crate) accepted_sync_updates: Vec<(String, String)>,
    pub(crate) created_containers: Vec<String>,
    pub(crate) created_docs: Vec<String>,
    pub(crate) doc_create_conflicts: Vec<String>,
    pub(crate) linked_docs: Vec<(String, String)>,
    pub(crate) bound_attachments: Vec<(String, String)>,
    pub(crate) events_order: Vec<String>,
    pub(crate) purge_probes: Vec<String>,
    pub(crate) fail_next_doc_sync_push: BTreeMap<String, u16>,
    pub(crate) commit_then_fail_next_doc_sync_push: BTreeMap<String, u16>,
    pub(crate) force_incomplete_pull_doc: Option<String>,
    pub(crate) extra_empty_pull_pages: BTreeMap<String, usize>,
    pub(crate) users: BTreeMap<String, (Value, Value)>,
    pub(crate) next_stage_id: u64,
}

impl SeedSyncServer {
    pub(crate) fn new() -> Self {
        Self {
            next_stage_id: 1,
            ..Self::default()
        }
    }

    pub(crate) fn register_container_from_batch(&mut self, batch: &Value) {
        let bundles: BTreeMap<String, Value> = batch["bundles"]
            .as_object()
            .unwrap()
            .iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        for res in batch["results"].as_array().unwrap() {
            let cid = res["containerId"].as_str().unwrap().to_owned();
            let meta_doc_id = res["projection"]["metadataDocumentId"]
                .as_str()
                .map(str::to_owned);
            self.containers.insert(
                cid,
                StoredContainer {
                    proj_wire: res["projection"].clone(),
                    bundles: bundles.clone(),
                    meta_doc_id,
                },
            );
        }
    }

    pub(crate) fn register_doc_from_batch(&mut self, batch: &Value) {
        let res = &batch["results"][0];
        let proj = &res["projection"];
        let doc_id = proj["documentId"].as_str().unwrap().to_owned();
        let org_id = proj["organizationId"].as_str().unwrap().to_owned();
        let manifest_hash = proj["documentManifest"].as_str().unwrap().to_owned();
        let manifest_bundle = batch["bundles"][&manifest_hash].clone();
        let mut linked_containers = Vec::new();
        for p in proj["authorizingContainerPaths"].as_array().unwrap() {
            let cid = p["containerId"].as_str().unwrap().to_owned();
            linked_containers.push(cid.clone());
            self.containers.entry(cid).or_insert_with(|| {
                let mut bundles = BTreeMap::new();
                for h in p["path"].as_array().unwrap() {
                    let h = h.as_str().unwrap();
                    if let Some(b) = batch["bundles"].get(h) {
                        bundles.insert(h.to_owned(), b.clone());
                    }
                }
                StoredContainer {
                    proj_wire: p.clone(),
                    bundles,
                    meta_doc_id: p["metadataDocumentId"].as_str().map(str::to_owned),
                }
            });
        }
        self.docs.insert(
            doc_id.clone(),
            StoredDoc {
                doc_id,
                org_id,
                manifest_hash,
                manifest_bundle,
                linked_containers,
                content_key_bundle: proj["contentKeyBundle"].clone(),
                kek_targets: proj["documentKekTargets"].clone(),
                updates: Vec::new(),
            },
        );
    }

    pub(crate) fn handle(
        &mut self,
        method: &str,
        url: &str,
        body: &Value,
    ) -> (u16, Vec<(&'static str, &'static str)>, Value) {
        let path = url.strip_prefix("https://api.example").unwrap_or(url);
        if path.ends_with("/purge") {
            self.purge_probes.push(path.to_owned());
            assert!(
                !path.ends_with("/purge"),
                "unexpected purge probe (indicates 404 document_not_found regression): {path}"
            );
        }
        if method == "POST" && path == "/containers/writer-projections/query" {
            return (200, vec![], self.query_container_projections(body));
        }
        if method == "POST" && path == "/containers/with-metadata-document" {
            return self.create_container_with_meta(body);
        }
        if method == "POST" && path == "/documents" {
            return self.create_document(body);
        }
        if method == "POST" && path == "/documents/writer-projections/query" {
            return (200, vec![], self.query_doc_projections(body));
        }
        if method == "POST" && path == "/documents/pulls/query" {
            return (200, vec![], self.handle_doc_pulls_batch(body));
        }
        if method == "POST" && path.starts_with("/documents/") && path.ends_with("/sync") {
            let doc_id = path
                .strip_prefix("/documents/")
                .unwrap()
                .strip_suffix("/sync")
                .unwrap();
            return self.dispatch_doc_sync(doc_id, body);
        }
        if method == "POST" && path.starts_with("/documents/") && path.ends_with("/link") {
            let doc_id = path
                .strip_prefix("/documents/")
                .unwrap()
                .strip_suffix("/link")
                .unwrap();
            return (200, vec![], self.handle_doc_link(doc_id, body));
        }
        if method == "POST" && path == "/blobs/stages/multipart" {
            return (200, vec![], self.handle_multipart_stage(body));
        }
        if method == "PUT" && url.starts_with("https://r2.example/upload/") {
            return (200, vec![("etag", "\"etag-1\"")], json!({}));
        }
        if method == "POST" && path.contains("/attachment-bindings") {
            return (200, vec![], self.handle_attachment_bind(path, body));
        }
        if method == "GET" && path.starts_with("/documents/") && path.ends_with("/attachments") {
            return (200, vec![], json!([]));
        }
        if method == "POST"
            && (path == "/containers/parent-lanes/query" || path == "/containers/documents/query")
        {
            let results: Vec<Value> = body["lanes"]
                .as_array()
                .unwrap()
                .iter()
                .map(|lane| {
                    json!({
                        "laneId": lane["laneId"],
                        "page": { "items": [], "tombstones": [], "hasMore": false, "nextWatermark": null }
                    })
                })
                .collect();
            return (200, vec![], json!({ "results": results }));
        }
        if path.contains("/organization-memberships") {
            return (
                200,
                vec![],
                json!({ "memberships": [], "revision": "rev-0" }),
            );
        }
        if path.ends_with("/auth/ws-ticket") {
            return (200, vec![], json!({ "ticket": "ws-seed-1" }));
        }
        if method == "GET"
            && let Some(uid) = path.strip_prefix("/auth/user-identity/")
            && let Some((identity, _)) = self.users.get(uid)
        {
            return (200, vec![], identity.clone());
        }
        if method == "GET"
            && let Some(uid) = path.strip_prefix("/auth/device-states/")
            && let Some((_, devices)) = self.users.get(uid)
        {
            let mut resp = devices.clone();
            if url.contains("afterVersion=1") {
                resp["links"] = json!([]);
            }
            return (200, vec![], resp);
        }
        assert_eq!(
            format!("{method} {url}"),
            "",
            "unexpected HTTP request in SeedSyncServer"
        );
        (500, vec![], json!({}))
    }

    fn handle_multipart_stage(&mut self, body: &Value) -> Value {
        let sid = self.next_stage_id;
        self.next_stage_id += 1;
        docs::mock_multipart_stage_response(
            &format!("stage-{sid}"),
            &format!("up-{sid}"),
            &format!("https://r2.example/upload/part-{sid}"),
            body,
        )
    }

    fn query_container_projections(&self, body: &Value) -> Value {
        let mut bundles = serde_json::Map::new();
        let mut results = Vec::new();
        for cid in body["containerIds"].as_array().unwrap() {
            let cid = cid.as_str().unwrap();
            let stored = self
                .containers
                .get(cid)
                .expect("unknown container projection query");
            for (h, b) in &stored.bundles {
                bundles.insert(h.clone(), b.clone());
            }
            let meta_proj = if body["includeMetadataDocument"] == json!(true) {
                stored
                    .meta_doc_id
                    .as_deref()
                    .and_then(|mid| self.docs.get(mid))
                    .map_or(Value::Null, |doc| {
                        let (proj, doc_bundles) = self.build_doc_projection_wire(doc);
                        for (h, b) in doc_bundles {
                            bundles.insert(h, b);
                        }
                        proj
                    })
            } else {
                Value::Null
            };
            results.push(json!({
                "containerId": cid,
                "projection": stored.proj_wire,
                "metadataDocument": meta_proj,
            }));
        }
        json!({
            "bundles": bundles,
            "omittedBundles": [],
            "policyEvidenceByOrganization": { ORG_ID: { "organizationPayloads": [] } },
            "results": results,
        })
    }

    fn build_created_container_kek_wire(
        cid: &str,
        manifest_hash: &str,
        ctr_req: &Value,
    ) -> (Value, String, String) {
        let key_epoch = &ctr_req["keyEpoch"];
        let wraps = ctr_req["wraps"].as_array().unwrap();
        let targets: Vec<Value> = wraps
            .iter()
            .map(|w| {
                json!({
                    "recipientKind": w["recipientKind"],
                    "recipientId": w["recipientId"],
                    "recipientKeyEpochId": w["recipientKeyEpochId"],
                    "recipientKeyFingerprint": w["recipientKeyFingerprint"],
                })
            })
            .collect();
        let key_epoch_hash = compute_container_key_epoch_hash(key_epoch).unwrap();
        let key_target_hash =
            compute_container_kek_recipient_target_hash(&Value::Array(targets.clone())).unwrap();
        let wire = json!({
            "containerId": cid,
            "accessManifestHash": manifest_hash,
            "containerKeyEpoch": key_epoch["keyEpoch"],
            "containerKeyEpochId": key_epoch["id"],
            "containerManifestHistory": [],
            "keyEpoch": key_epoch,
            "keyEpochHash": key_epoch_hash,
            "keyring": Value::Null,
            "keyTargetHash": key_target_hash,
            "parentContainerKeyEpochId": key_epoch["parentContainerKeyEpochId"],
            "recipientTargets": targets,
            "wraps": wraps,
        });
        (wire, key_epoch_hash, key_target_hash)
    }

    fn derive_created_container_bundle(
        cid: &str,
        parent_id: &str,
        sys_slot: Option<&str>,
        ctr_body: &Value,
        ctr_ev: &Value,
        ev_hash: &str,
    ) -> (String, Value, String) {
        let mut body_for_state = ctr_body.clone();
        if let Some(slot) = sys_slot {
            body_for_state["systemSlot"] = json!(slot);
        }
        let derived = derive_container_manifest_from_state(&json!({
            "version": 1,
            "containerId": cid,
            "organizationId": ctr_ev["organizationId"],
            "epoch": 1,
            "previousManifestHash": Value::Null,
            "eventHash": ev_hash,
            "parentContainerId": parent_id,
            "parentManifestHash": ctr_body["parentManifestHash"],
            "metadataDocumentId": ctr_body["metadataDocumentId"],
            "systemSlot": sys_slot,
            "containerKeyEpochId": ctr_body["containerKeyEpochId"],
            "containerKeyPublicKey": ctr_body["containerKeyPublicKey"],
            "directGrants": ctr_body["directGrants"],
            "referencedPrincipalHeads": ctr_body["referencedPrincipalHeads"],
            "referencedUserDeviceHeads": ctr_body["referencedUserDeviceHeads"],
        }))
        .unwrap();
        let full_bundle = json!({
            "event": { "body": body_for_state, "event": ctr_ev, "eventHash": ev_hash },
            "manifest": derived.manifest,
            "manifestHash": derived.manifest_hash,
            "state": derived.state,
        });
        let served_bundle = to_served_access_manifest_bundle(&full_bundle).unwrap();
        let bundle_digest = compute_access_manifest_bundle_digest(&served_bundle).unwrap();
        (derived.manifest_hash, served_bundle, bundle_digest)
    }

    fn create_container_with_meta(
        &mut self,
        req: &Value,
    ) -> (u16, Vec<(&'static str, &'static str)>, Value) {
        let ctr_req = &req["container"];
        let ctr_body = &ctr_req["body"];
        let ctr_ev = &ctr_req["event"];
        let cid = ctr_ev["objectId"].as_str().unwrap().to_owned();
        if self.containers.contains_key(&cid) {
            return (
                409,
                vec![],
                json!({
                    "code": "container_manifest_already_exists",
                    "error": "Container already exists",
                }),
            );
        }
        let parent_id = ctr_body["parentContainerId"].as_str().unwrap().to_owned();
        let sys_slot = req.get("systemSlot").and_then(Value::as_str);
        let ev_hash = hex_lower(&keying_domain_hash(
            KeyingHashDomain::AccessEvent,
            &parse_canonical_json(&serde_json::to_string(ctr_ev).unwrap()).unwrap(),
        ));
        let (manifest_hash, served_bundle, bundle_digest) = Self::derive_created_container_bundle(
            &cid, &parent_id, sys_slot, ctr_body, ctr_ev, &ev_hash,
        );
        let (ctr_kek_wire, key_epoch_hash, key_target_hash) =
            Self::build_created_container_kek_wire(&cid, &manifest_hash, ctr_req);
        let key_epoch = &ctr_req["keyEpoch"];
        let parent = self.containers.get(&parent_id).unwrap().clone();
        let mut bundles = parent.bundles;
        bundles.insert(manifest_hash.clone(), served_bundle);
        let mut path_hashes: Vec<Value> = parent.proj_wire["path"].as_array().unwrap().clone();
        path_hashes.push(json!(manifest_hash));
        let mut keks: Vec<Value> = parent.proj_wire["containerKeks"]
            .as_array()
            .unwrap()
            .clone();
        keks.push(ctr_kek_wire);
        let meta_doc_id = ctr_body["metadataDocumentId"].as_str().unwrap().to_owned();
        let proj_wire = json!({
            "containerId": cid,
            "organizationId": ctr_ev["organizationId"],
            "parentContainerId": parent_id,
            "metadataDocumentId": meta_doc_id,
            "path": path_hashes,
            "containerKeks": keks,
        });
        self.containers.insert(
            cid.clone(),
            StoredContainer {
                proj_wire,
                bundles,
                meta_doc_id: Some(meta_doc_id),
            },
        );
        self.created_containers.push(cid.clone());
        self.events_order.push(format!("create_container:{cid}"));

        let mut meta_req = req["metadataDocument"].clone();
        if let Some(init_meta) = req.get("initialMetadataSync").filter(|v| !v.is_null()) {
            meta_req["initialSync"] = init_meta.clone();
        }
        let meta_ack = self.store_created_document(&meta_req);
        let ctr_ack = Self::build_created_container_ack(
            &bundle_digest,
            &cid,
            &parent_id,
            sys_slot,
            ctr_ev,
            &manifest_hash,
            &ev_hash,
            key_epoch,
            &key_epoch_hash,
            &key_target_hash,
        );
        (
            201,
            vec![],
            json!({ "container": ctr_ack, "metadataDocument": meta_ack }),
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn build_created_container_ack(
        bundle_digest: &str,
        cid: &str,
        parent_id: &str,
        sys_slot: Option<&str>,
        ctr_ev: &Value,
        manifest_hash: &str,
        ev_hash: &str,
        key_epoch: &Value,
        key_epoch_hash: &str,
        key_target_hash: &str,
    ) -> Value {
        json!({
            "bundleDigest": bundle_digest,
            "containerId": cid,
            "organizationId": ctr_ev["organizationId"],
            "parentId": parent_id,
            "systemSlot": sys_slot,
            "manifestHead": { "epoch": 1, "manifestHash": manifest_hash },
            "eventHash": ev_hash,
            "createdAt": "2026-04-07T00:00:01.000Z",
            "updatedAt": "2026-04-07T00:00:01.000Z",
            "containerKek": {
                "containerKeyEpochId": key_epoch["id"],
                "containerKeyEpoch": key_epoch["keyEpoch"],
                "parentContainerKeyEpochId": key_epoch["parentContainerKeyEpochId"],
                "keyEpochHash": key_epoch_hash,
                "keyTargetHash": key_target_hash,
                "keyringHash": Value::Null,
            },
        })
    }
}
