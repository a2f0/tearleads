//! Document create/projection/sync/link/attachment handlers for [`super::SeedSyncServer`].

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeMap;

use serde_json::{Value, json};
use tearleads_core::canonical::{KeyingHashDomain, keying_domain_hash, parse_canonical_json};
use tearleads_engine::sync::hex_lower;
use tearleads_engine::sync::mutations::derive_document_link_set_manifest_from_state;
use tearleads_engine::sync::projections_wire::to_served_access_manifest_bundle;

use crate::remote::tests_remote_mutations_fixtures::build_doc_create_ack;
use crate::sync::tests_live_sync::ORG_ID;

use super::{SeedSyncServer, StoredDoc};

pub(crate) fn mock_doc_sync_response(
    doc_id: &str,
    commit_lsn: &str,
    commit_lsn_mode: &str,
    accepted: &[String],
) -> Value {
    json!({
        "documentId": doc_id,
        "commitLsn": commit_lsn,
        "commitLsnMode": commit_lsn_mode,
        "acceptedOutgoingUpdateIds": accepted,
        "contentKeyBundles": [],
        "updates": [],
        "pullPage": {
            "hasMore": false,
            "nextCursor": Value::Null,
            "throughUpdateCount": 0,
            "throughUpdateId": Value::Null,
        },
    })
}

pub(crate) fn mock_multipart_stage_response(
    stage_id: &str,
    upload_id: &str,
    part_url: &str,
    body: &Value,
) -> Value {
    let part = &body["firstParts"][0];
    json!({
        "stageId": stage_id,
        "uploadId": upload_id,
        "organizationId": ORG_ID,
        "byteLength": body["byteLength"],
        "sha256": body["sha256"],
        "completed": false,
        "expiresAt": "2026-04-08T00:00:00.000Z",
        "uploadedParts": [],
        "partUploads": [{
            "partNumber": part["partNumber"],
            "byteLength": part["byteLength"],
            "contentMd5": part["contentMd5"],
            "source": {
                "kind": "signed-url",
                "url": part_url,
                "expiresAt": "2026-04-08T00:00:00.000Z",
            },
        }],
    })
}

pub(crate) fn mock_attachment_bind_response(blob_id: &str, body: &Value) -> Value {
    let ev_hash = hex_lower(&keying_domain_hash(
        KeyingHashDomain::AccessEvent,
        &parse_canonical_json(&serde_json::to_string(&body["event"]).unwrap()).unwrap(),
    ));
    let write_header_hash = hex_lower(&keying_domain_hash(
        KeyingHashDomain::WriteHeader,
        &parse_canonical_json(&serde_json::to_string(&body["stagedBlob"]["writeHeader"]).unwrap())
            .unwrap(),
    ));
    json!({
        "bindingId": body["body"]["bindingId"],
        "blobId": blob_id,
        "documentId": body["body"]["documentId"],
        "slotId": body["body"]["slotId"],
        "previousBindingId": body["body"].get("expectedBindingId").cloned().unwrap_or(Value::Null),
        "documentManifestHash": body["body"]["documentManifestHash"],
        "blobAccessManifestHash": body["stagedBlob"]["writeHeader"]["accessManifestHash"],
        "blobKeyTargetHash": body["contentKeyBundle"]["targetHash"],
        "contentKeyEpoch": body["contentKeyBundle"]["contentKeyEpoch"],
        "eventHash": ev_hash,
        "writeHeaderHash": write_header_hash,
    })
}

fn outgoing_to_served_update(doc_id: &str, u: &Value) -> Value {
    let wh = &u["writeHeader"];
    json!({
        "id": u["id"],
        "documentId": doc_id,
        "accessEpoch": 1,
        "authorFingerprint": wh["writerKeyFingerprint"].as_str().unwrap_or(""),
        "createdAt": wh["createdAt"].as_str().unwrap_or("2026-04-07T00:00:01.000Z"),
        "dependencyVersionVector": u["dependencyVersionVector"],
        "partialStartVersionVector": u["partialStartVersionVector"],
        "partialEndVersionVector": u["partialEndVersionVector"],
        "plaintextHash": u["plaintextHash"],
        "encryptedData": u["encryptedData"],
        "writeHeader": wh,
        "authorizationTargets": u.get("authorizationTargets").cloned().unwrap_or(Value::Null),
    })
}

impl SeedSyncServer {
    pub(super) fn store_created_document(&mut self, req: &Value) -> Value {
        let ack = build_doc_create_ack(req);
        let (body, event) = (&req["body"], &req["event"]);
        let doc_id = event["objectId"].as_str().unwrap().to_owned();
        let org_id = event["organizationId"].as_str().unwrap().to_owned();
        let cid = body["containerId"].as_str().unwrap().to_owned();
        let ev_hash = ack["eventHash"].as_str().unwrap().to_owned();
        let derived = derive_document_link_set_manifest_from_state(&json!({
            "version": 1,
            "documentId": doc_id,
            "organizationId": org_id,
            "epoch": 1,
            "previousManifestHash": Value::Null,
            "eventHash": ev_hash,
            "linkedContainerIds": [&cid],
        }))
        .unwrap();
        let full = json!({
            "event": { "body": body, "event": event, "eventHash": ev_hash },
            "manifest": derived.manifest,
            "manifestHash": derived.manifest_hash,
            "state": derived.state,
        });
        let served = to_served_access_manifest_bundle(&full).unwrap();
        let ctr = self.containers.get(&cid).unwrap();
        let ctr_mh = ctr.proj_wire["path"].as_array().unwrap().last().unwrap();
        let ctr_ke = ctr.proj_wire["containerKeks"]
            .as_array()
            .unwrap()
            .last()
            .unwrap();
        let mut ckb = req["contentKeyBundle"].clone();
        ckb["documentId"] = json!(doc_id);
        let target_hash = ckb["targetHash"].as_str().unwrap().to_owned();
        let kek_targets = json!({
            "documentId": doc_id,
            "linkSetManifestHash": derived.manifest_hash,
            "documentKeyTargetHash": target_hash,
            "linkedContainerManifestHashes": [ctr_mh],
            "linkedContainerKeyEpochIds": [ctr_ke["containerKeyEpochId"]],
            "targets": [{
                "containerId": cid,
                "containerManifestHash": ctr_mh,
                "containerKeyEpochId": ctr_ke["containerKeyEpochId"],
                "containerKeyEpoch": ctr_ke["containerKeyEpoch"],
            }],
        });
        let initial_updates: Vec<Value> = req["initialSync"]["outgoingUpdates"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|u| outgoing_to_served_update(&doc_id, u))
            .collect();
        self.docs.insert(
            doc_id.clone(),
            StoredDoc {
                doc_id,
                org_id,
                manifest_hash: derived.manifest_hash,
                manifest_bundle: served,
                linked_containers: vec![cid],
                content_key_bundle: ckb,
                kek_targets,
                updates: initial_updates,
                attachments: BTreeMap::new(),
            },
        );
        ack
    }

    pub(super) fn create_document(
        &mut self,
        req: &Value,
    ) -> (u16, Vec<(&'static str, &'static str)>, Value) {
        let doc_id = req["event"]["objectId"].as_str().unwrap().to_owned();
        if self.docs.contains_key(&doc_id) {
            self.doc_create_conflicts.push(doc_id);
            return (
                409,
                vec![],
                json!({
                    "code": "document_manifest_already_exists",
                    "error": "Document already exists",
                }),
            );
        }
        self.created_docs.push(doc_id.clone());
        self.events_order.push(format!("create_doc:{doc_id}"));
        (201, vec![], self.store_created_document(req))
    }

    pub(super) fn build_doc_projection_wire(
        &self,
        doc: &StoredDoc,
    ) -> (Value, BTreeMap<String, Value>) {
        let mut bundles = BTreeMap::new();
        bundles.insert(doc.manifest_hash.clone(), doc.manifest_bundle.clone());
        let mut doc_paths = Vec::new();
        let mut auth_paths = Vec::new();
        for cid in &doc.linked_containers {
            let ctr = self.containers.get(cid).unwrap();
            for (h, b) in &ctr.bundles {
                bundles.insert(h.clone(), b.clone());
            }
            doc_paths.push(ctr.proj_wire["path"].clone());
            auth_paths.push(ctr.proj_wire.clone());
        }
        let proj = json!({
            "documentId": doc.doc_id,
            "organizationId": doc.org_id,
            "documentManifest": doc.manifest_hash,
            "documentManifestHistory": [],
            "documentContainerManifestHistory": [],
            "documentManifestContainerPaths": doc_paths,
            "authorizingContainerPaths": auth_paths,
            "linkedContainerPublicPaths": [],
            "documentKekTargets": doc.kek_targets,
            "contentKeyBundle": doc.content_key_bundle,
        });
        (proj, bundles)
    }

    pub(super) fn query_doc_projections(&self, body: &Value) -> Value {
        let mut bundles = serde_json::Map::new();
        let mut results = Vec::new();
        for did in body["documentIds"].as_array().unwrap() {
            let did = did.as_str().unwrap();
            let doc = self
                .docs
                .get(did)
                .expect("unknown document projection query");
            let (proj, doc_bundles) = self.build_doc_projection_wire(doc);
            for (h, b) in doc_bundles {
                bundles.insert(h, b);
            }
            results.push(json!({ "documentId": did, "projection": proj }));
        }
        json!({
            "bundles": bundles,
            "omittedBundles": [],
            "policyEvidenceByOrganization": { ORG_ID: { "organizationPayloads": [] } },
            "results": results,
        })
    }

    pub(super) fn dispatch_doc_sync(
        &mut self,
        doc_id: &str,
        body: &Value,
    ) -> (u16, Vec<(&'static str, &'static str)>, Value) {
        if let Some(status) = self.fail_next_doc_sync_any.remove(doc_id) {
            return (
                status,
                vec![],
                json!({ "error": "injected_transient_sync_failure" }),
            );
        }
        let has_outgoing = body["outgoingUpdates"]
            .as_array()
            .is_some_and(|a| !a.is_empty());
        if has_outgoing && let Some(status) = self.fail_next_doc_sync_push.remove(doc_id) {
            return (
                status,
                vec![],
                json!({ "error": "injected_transient_push_failure" }),
            );
        }
        if has_outgoing
            && let Some(status) = self.commit_then_fail_next_doc_sync_push.remove(doc_id)
        {
            let _ = self.handle_doc_sync(doc_id, body);
            return (
                status,
                vec![],
                json!({ "error": "response_lost_after_commit" }),
            );
        }
        (200, vec![], self.handle_doc_sync(doc_id, body))
    }

    pub(super) fn handle_doc_pulls_batch(&mut self, body: &Value) -> Value {
        let results: Vec<Value> = body["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| {
                let doc_id = item["documentId"].as_str().unwrap();
                let sync = self.handle_doc_sync(doc_id, item);
                json!({ "documentId": doc_id, "sync": sync })
            })
            .collect();
        json!({ "results": results })
    }

    pub(super) fn handle_doc_sync(&mut self, doc_id: &str, body: &Value) -> Value {
        self.synced_docs.push(doc_id.to_owned());
        let outgoing = body["outgoingUpdates"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        let committed: Vec<String> = outgoing
            .iter()
            .filter_map(|u| u["id"].as_str().map(str::to_owned))
            .collect();
        for uid in &committed {
            self.accepted_sync_updates
                .push((doc_id.to_owned(), uid.clone()));
        }
        let cursor = body["processedThroughUpdateId"]
            .as_str()
            .or_else(|| body["pullCursor"].as_str());
        let (pulled, total_count, last_id) = if let Some(doc) = self.docs.get_mut(doc_id) {
            let start = match cursor {
                Some(cid) => doc
                    .updates
                    .iter()
                    .position(|u| u["id"].as_str() == Some(cid))
                    .map_or(0, |idx| idx + 1),
                None => 0,
            };
            let pulled: Vec<Value> = doc.updates.get(start..).unwrap_or(&[]).to_vec();
            for u in &outgoing {
                let uid = u["id"].as_str().unwrap_or("");
                if !doc.updates.iter().any(|e| e["id"].as_str() == Some(uid)) {
                    doc.updates.push(outgoing_to_served_update(doc_id, u));
                }
            }
            let total_count = doc.updates.len();
            let last_id = doc
                .updates
                .last()
                .and_then(|u| u["id"].as_str())
                .map(str::to_owned);
            (pulled, total_count, last_id)
        } else {
            (Vec::new(), 0, None)
        };
        let mut resp = mock_doc_sync_response(doc_id, "0/2", "tracked", &committed);
        resp["updates"] = Value::Array(pulled);
        resp["pullPage"]["throughUpdateCount"] = json!(total_count);
        resp["pullPage"]["throughUpdateId"] = match last_id {
            Some(id) => Value::String(id),
            None => Value::Null,
        };
        if outgoing.is_empty() && self.force_incomplete_pull_doc.as_deref() == Some(doc_id) {
            resp["pullPage"]["hasMore"] = json!(true);
            resp["pullPage"]["nextCursor"] = json!("forced-next-page");
        } else if outgoing.is_empty()
            && let Some(rem) = self.extra_empty_pull_pages.get_mut(doc_id)
            && *rem > 0
        {
            let page_idx = *rem;
            *rem -= 1;
            resp["pullPage"]["hasMore"] = json!(true);
            resp["pullPage"]["nextCursor"] = json!(format!("extra-page-{page_idx}"));
            if body["pullCursor"].is_string() {
                resp["updates"] = Value::Array(Vec::new());
            }
        } else if outgoing.is_empty()
            && body["pullCursor"]
                .as_str()
                .is_some_and(|c| c.starts_with("extra-page-"))
        {
            resp["updates"] = Value::Array(Vec::new());
        }
        resp
    }

    pub(super) fn handle_doc_link(&mut self, doc_id: &str, req: &Value) -> Value {
        let target_cid = req["body"]["containerId"].as_str().unwrap().to_owned();
        let doc = self
            .docs
            .get_mut(doc_id)
            .expect("POST /link for unknown doc");
        if !doc.linked_containers.contains(&target_cid) {
            doc.linked_containers.push(target_cid.clone());
        }
        let ev = &req["event"];
        let ev_hash = hex_lower(&keying_domain_hash(
            KeyingHashDomain::AccessEvent,
            &parse_canonical_json(&serde_json::to_string(ev).unwrap()).unwrap(),
        ));
        let prev_epoch = doc.manifest_bundle["state"]["epoch"].as_u64().unwrap_or(1);
        let derived = derive_document_link_set_manifest_from_state(&json!({
            "version": 1,
            "documentId": doc_id,
            "organizationId": doc.org_id,
            "epoch": prev_epoch + 1,
            "previousManifestHash": ev["previousManifestHash"],
            "eventHash": ev_hash,
            "linkedContainerIds": doc.linked_containers,
        }))
        .unwrap();
        let full = json!({
            "event": { "body": req["body"], "event": ev, "eventHash": ev_hash },
            "manifest": derived.manifest,
            "manifestHash": derived.manifest_hash,
            "state": derived.state,
        });
        doc.manifest_hash.clone_from(&derived.manifest_hash);
        doc.manifest_bundle = to_served_access_manifest_bundle(&full).unwrap();
        if let Some(ckb) = req.get("contentKeyBundle").filter(|v| !v.is_null()) {
            let mut next_ckb = ckb.clone();
            next_ckb["documentId"] = json!(doc_id);
            doc.content_key_bundle = next_ckb;
        }
        self.linked_docs.push((doc_id.to_owned(), target_cid));
        self.events_order.push(format!("link_doc:{doc_id}"));
        json!({ "ok": true, "manifestHash": derived.manifest_hash })
    }

    pub(super) fn handle_attachment_bind(&mut self, path: &str, body: &Value) -> Value {
        let blob_id = path
            .split("/blobs/")
            .nth(1)
            .and_then(|s| s.split('/').next())
            .unwrap()
            .to_owned();
        let doc_id = body["body"]["documentId"].as_str().unwrap().to_owned();
        let slot_id = body["body"]["slotId"].as_str().unwrap().to_owned();
        let ack = mock_attachment_bind_response(&blob_id, body);
        let summary = json!({
            "bindingId": ack["bindingId"],
            "blobId": blob_id,
            "slotId": slot_id,
            "previousBindingId": ack["previousBindingId"],
            "documentManifestHash": body["body"]["documentManifestHash"],
            "bindingEvent": {
                "body": body["body"],
                "event": body["event"],
                "eventHash": ack["eventHash"],
            },
            "writeHeader": body["stagedBlob"]["writeHeader"],
            "blobKekTargets": {
                "blobKeyTargetHash": body["contentKeyBundle"]["targetHash"],
                "targets": body["contentKeyBundle"]["targets"],
            },
            "writeAuthorization": {
                "blobKeyTargetHash": body["contentKeyBundle"]["targetHash"],
                "targets": body["contentKeyBundle"]["targets"],
            },
            "contentKeyBundle": body["contentKeyBundle"],
            "bytesMissing": false,
        });
        if let Some(doc) = self.docs.get_mut(&doc_id) {
            doc.attachments.insert(slot_id.clone(), summary);
        }
        self.bound_attachments.push((doc_id, slot_id));
        ack
    }

    pub(super) fn handle_attachment_detach(&mut self, path: &str, body: &Value) -> Value {
        let doc_id = body["body"]["documentId"].as_str().unwrap_or_default();
        let slot_id = body["body"]["slotId"].as_str().unwrap_or_default();
        let binding_id = body["body"]["bindingId"].as_str().unwrap_or_default();
        let blob_id = path
            .split("/blobs/")
            .nth(1)
            .and_then(|s| s.split('/').next())
            .unwrap_or_default();
        if let Some(doc) = self.docs.get_mut(doc_id) {
            doc.attachments.remove(slot_id);
        }
        json!({
            "bindingId": binding_id,
            "blobId": blob_id,
            "documentId": doc_id,
            "slotId": slot_id,
        })
    }

    pub(super) fn list_doc_attachments(&self, doc_id: &str) -> Value {
        let items: Vec<Value> = self
            .docs
            .get(doc_id)
            .map(|doc| doc.attachments.values().cloned().collect())
            .unwrap_or_default();
        json!({ "attachments": items })
    }
}
