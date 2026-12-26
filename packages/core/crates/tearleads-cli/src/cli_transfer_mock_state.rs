use std::collections::BTreeMap;

use serde_json::{Map, Value, json};
use tearleads_engine::sync::projections_wire::to_served_access_manifest_bundle;

use crate::cli_transfer_mock_write::{
    apply_link_document_req, build_stored_container_from_req, build_stored_doc_from_req,
    normalize_stored_update,
};
use crate::error::CliError;
use crate::online_sync_mock_attachments::empty_policy_evidence;
use crate::online_sync_mock_crypto::{CryptoFixture, NOW};

pub(crate) struct StoredContainer {
    pub(crate) id: String,
    pub(crate) org_id: String,
    pub(crate) parent_id: Option<String>,
    pub(crate) system_slot: Option<String>,
    pub(crate) meta_doc_id: String,
    pub(crate) manifest_hash: String,
    pub(crate) bundle: Value,
    pub(crate) kek_level: Value,
}

pub(crate) struct StoredDoc {
    pub(crate) id: String,
    pub(crate) org_id: String,
    pub(crate) container_id: String,
    pub(crate) manifest_hash: String,
    pub(crate) bundle: Value,
    pub(crate) history: Vec<Value>,
    pub(crate) kek_targets: Value,
    pub(crate) content_key_bundle: Value,
    pub(crate) updates: Vec<Value>,
}

pub(crate) struct TransferState {
    pub(crate) sign_origin: String,
    pub(crate) challenge_hex: String,
    pub(crate) fx: CryptoFixture,
    pub(crate) containers: BTreeMap<String, StoredContainer>,
    pub(crate) docs: BTreeMap<String, StoredDoc>,
    pub(crate) meta_docs: BTreeMap<String, StoredDoc>,
    pub(crate) created_container_count: usize,
    pub(crate) created_doc_count: usize,
    pub(crate) logout_calls: usize,
    pub(crate) omit_device_chain: bool,
    /// Folders that the listing gives another name document than their signed head.
    pub(crate) misnamed: BTreeMap<String, String>,
    /// Remaining one-shot HTTP 500 write-sync failures injected per document ID.
    pub(crate) fail_next_write_sync: BTreeMap<String, usize>,
    /// Concurrent peer updates appended and returned on the next accepted push for `doc_id`.
    pub(crate) peer_updates_on_next_push: BTreeMap<String, Vec<Value>>,
}

impl TransferState {
    pub(crate) fn container_chain(&self, cid: &str) -> Vec<&StoredContainer> {
        let mut out = Vec::new();
        let mut cur = self.containers.get(cid);
        while let Some(c) = cur {
            out.push(c);
            cur = c
                .parent_id
                .as_deref()
                .and_then(|pid| self.containers.get(pid));
        }
        out.reverse();
        out
    }

    pub(crate) fn handle_parent_lanes(&self, body: &Value) -> Value {
        let lanes = body
            .get("lanes")
            .and_then(Value::as_array)
            .map_or(&[][..], Vec::as_slice);
        let results: Vec<Value> = lanes
            .iter()
            .map(|lane| {
                let lane_id = lane.get("laneId").and_then(Value::as_str).unwrap_or("");
                let parent_id = lane.get("parentId").and_then(Value::as_str);
                let ids_only = lane
                    .get("idsOnly")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                if ids_only {
                    let items: Vec<Value> = self
                        .containers
                        .values()
                        .filter(|c| c.parent_id.as_deref() == parent_id)
                        .map(|c| {
                            json!({
                                "id": c.id, "organizationId": c.org_id, "parentId": c.parent_id,
                                "systemSlot": c.system_slot, "effectiveAccessLevel": "admin",
                            })
                        })
                        .collect();
                    return json!({
                        "laneId": lane_id,
                        "idsPage": {
                            "items": items, "hasMore": false, "nextWatermark": Value::Null,
                        }
                    });
                }
                let items: Vec<Value> = self
                    .containers
                    .values()
                    .filter(|c| c.parent_id.as_deref() == parent_id)
                    .map(|c| {
                        json!({
                            "id": c.id, "organizationId": c.org_id, "parentId": c.parent_id,
                            "systemSlot": c.system_slot,
                            "metadataDocumentId": self.misnamed.get(&c.id).unwrap_or(&c.meta_doc_id),
                            "effectiveAccessLevel": "admin", "restorationId": Value::Null,
                            "createdAt": NOW, "updatedAt": NOW,
                        })
                    })
                    .collect();
                json!({
                    "laneId": lane_id,
                    "page": {
                        "items": items, "tombstones": [], "nextCursor": Value::Null,
                        "hasMore": false,
                        "watermark": { "revision": "rev-1", "updatedAt": NOW, "cursor": Value::Null },
                    }
                })
            })
            .collect();
        json!({ "results": results })
    }

    pub(crate) fn handle_container_projections(&self, body: &Value) -> Value {
        let ids = body
            .get("containerIds")
            .and_then(Value::as_array)
            .map_or(&[][..], Vec::as_slice);
        let mut bundles = Map::new();
        let mut results = Vec::new();
        for cid in ids.iter().filter_map(Value::as_str) {
            let chain = self.container_chain(cid);
            let Some(leaf) = chain.last().copied() else {
                continue;
            };
            let path_hashes: Vec<Value> = chain
                .iter()
                .map(|c| {
                    insert_served(&mut bundles, &c.bundle);
                    Value::String(c.manifest_hash.clone())
                })
                .collect();
            let keks: Vec<Value> = chain.iter().map(|c| c.kek_level.clone()).collect();
            let meta = self.meta_docs.get(&leaf.meta_doc_id);
            let meta_json = meta.map_or(Value::Null, |m| {
                insert_served(&mut bundles, &m.bundle);
                json!({
                    "documentId": m.id,
                    "documentManifest": m.manifest_hash,
                    "documentManifestHistory": [],
                    "documentContainerManifestHistory": [],
                    "documentManifestContainerPaths": [],
                    "documentKekTargets": m.kek_targets,
                    "contentKeyBundle": m.content_key_bundle,
                })
            });
            results.push(json!({
                "containerId": cid,
                "projection": {
                    "containerId": cid, "organizationId": leaf.org_id,
                    "path": path_hashes, "containerKeks": keks,
                },
                "metadataDocument": meta_json,
            }));
        }
        json!({
            "bundles": Value::Object(bundles),
            "omittedBundles": [],
            "policyEvidenceByOrganization": empty_policy_evidence(),
            "results": results,
        })
    }

    pub(crate) fn handle_doc_lanes(&self, body: &Value) -> Value {
        let lanes = body
            .get("lanes")
            .and_then(Value::as_array)
            .map_or(&[][..], Vec::as_slice);
        let results: Vec<Value> = lanes
            .iter()
            .map(|lane| {
                let lane_id = lane.get("laneId").and_then(Value::as_str).unwrap_or("");
                let cid = lane
                    .get("containerId")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let items: Vec<Value> = self
                    .docs
                    .values()
                    .filter(|d| doc_linked_container_ids(d).iter().any(|id| id == cid))
                    .map(|d| {
                        let linked = doc_linked_container_ids(d);
                        let epoch = d
                            .bundle
                            .pointer("/state/epoch")
                            .and_then(Value::as_u64)
                            .unwrap_or(1);
                        json!({
                            "id": d.id,
                            "currentAccessEpoch": epoch,
                            "currentAccessStateHash": d.manifest_hash,
                            "effectiveAccessLevel": "admin",
                            "linkedContainerIds": linked,
                            "updateCount": d.updates.len(),
                            "createdAt": NOW,
                            "updatedAt": NOW,
                        })
                    })
                    .collect();
                json!({
                    "laneId": lane_id,
                    "page": {
                        "items": items, "tombstones": [], "hasMore": false,
                        "nextWatermark": Value::Null,
                    }
                })
            })
            .collect();
        json!({ "results": results })
    }

    pub(crate) fn handle_doc_projections(&self, body: &Value) -> Value {
        let ids = body
            .get("documentIds")
            .and_then(Value::as_array)
            .map_or(&[][..], Vec::as_slice);
        let mut bundles = Map::new();
        let mut results = Vec::new();
        for did in ids.iter().filter_map(Value::as_str) {
            let Some(doc) = self.docs.get(did).or_else(|| self.meta_docs.get(did)) else {
                continue;
            };
            let linked_cids = doc_linked_container_ids(doc);
            let mut auth_paths = Vec::with_capacity(linked_cids.len());
            for cid in &linked_cids {
                let chain = self.container_chain(cid);
                let path_hashes: Vec<Value> = chain
                    .iter()
                    .map(|c| {
                        insert_served(&mut bundles, &c.bundle);
                        Value::String(c.manifest_hash.clone())
                    })
                    .collect();
                let keks: Vec<Value> = chain.iter().map(|c| c.kek_level.clone()).collect();
                auth_paths.push(json!({
                    "containerId": cid, "organizationId": doc.org_id,
                    "path": path_hashes, "containerKeks": keks,
                }));
            }
            let history_hashes: Vec<Value> = doc
                .history
                .iter()
                .filter_map(|hist| {
                    insert_served(&mut bundles, hist);
                    hist.get("manifestHash")
                        .and_then(Value::as_str)
                        .map(|h| Value::String(h.to_owned()))
                })
                .collect();
            insert_served(&mut bundles, &doc.bundle);
            results.push(json!({
                "documentId": did,
                "projection": {
                    "documentId": did, "organizationId": doc.org_id,
                    "authorizingContainerPaths": auth_paths,
                    "documentManifest": doc.manifest_hash,
                    "documentManifestHistory": history_hashes,
                    "documentContainerManifestHistory": [],
                    "documentManifestContainerPaths": [],
                    "documentKekTargets": doc.kek_targets,
                    "contentKeyBundle": doc.content_key_bundle,
                },
            }));
        }
        json!({
            "bundles": Value::Object(bundles),
            "omittedBundles": [],
            "policyEvidenceByOrganization": empty_policy_evidence(),
            "results": results,
        })
    }

    pub(crate) fn handle_create_container(
        &mut self,
        body: &Value,
    ) -> Result<(u16, Value), CliError> {
        let ctr_req = body
            .get("container")
            .ok_or_else(|| CliError::Runtime("missing container".to_owned()))?;
        let meta_req = body
            .get("metadataDocument")
            .ok_or_else(|| CliError::Runtime("missing metadataDocument".to_owned()))?;
        let (stored_ctr, ctr_ack) = build_stored_container_from_req(ctr_req)?;
        if self.containers.contains_key(&stored_ctr.id) {
            return Ok((409, json!({ "error": "Container already exists" })));
        }
        let (stored_meta, meta_ack) = build_stored_doc_from_req(meta_req)?;
        let _ = self.containers.insert(stored_ctr.id.clone(), stored_ctr);
        let _ = self.meta_docs.insert(stored_meta.id.clone(), stored_meta);
        self.created_container_count += 1;
        Ok((
            201,
            json!({
                "container": ctr_ack,
                "metadataDocument": meta_ack,
            }),
        ))
    }

    pub(crate) fn handle_create_document(
        &mut self,
        body: &Value,
    ) -> Result<(u16, Value), CliError> {
        let (stored_doc, ack) = build_stored_doc_from_req(body)?;
        if self.docs.contains_key(&stored_doc.id) {
            return Ok((409, json!({ "error": "Document already exists" })));
        }
        let _ = self.docs.insert(stored_doc.id.clone(), stored_doc);
        self.created_doc_count += 1;
        Ok((201, ack))
    }

    pub(crate) fn handle_link_document(
        &mut self,
        doc_id: &str,
        req: &Value,
    ) -> Result<(u16, Value), CliError> {
        let Some(doc) = self.docs.get_mut(doc_id) else {
            return Ok((404, json!({ "error": "Document not found" })));
        };
        let ack = apply_link_document_req(doc, req)?;
        Ok((200, ack))
    }

    pub(crate) fn handle_doc_sync(&mut self, doc_id: &str, body: &Value) -> (u16, Value) {
        let outgoing = body
            .get("outgoingUpdates")
            .and_then(Value::as_array)
            .map_or(&[][..], Vec::as_slice);
        if !outgoing.is_empty()
            && let Some(rem) = self.fail_next_write_sync.get_mut(doc_id)
            && *rem > 0
        {
            *rem -= 1;
            return (500, json!({ "error": "injected transient sync failure" }));
        }
        let processed_through = body.get("processedThroughUpdateId").and_then(Value::as_str);

        let mut accepted = Vec::new();
        let staged_peer = (!outgoing.is_empty())
            .then(|| self.peer_updates_on_next_push.remove(doc_id))
            .flatten()
            .unwrap_or_default();
        let doc_opt = self
            .docs
            .get_mut(doc_id)
            .or_else(|| self.meta_docs.get_mut(doc_id));
        let updates = if let Some(doc) = doc_opt {
            for upd in outgoing {
                if let Some(id) = upd.get("id").and_then(Value::as_str) {
                    accepted.push(Value::String(id.to_owned()));
                    let targets = doc.content_key_bundle.get("targets");
                    let stored = normalize_stored_update(doc_id, upd, targets);
                    if !doc
                        .updates
                        .iter()
                        .any(|u| u.get("id").and_then(Value::as_str) == Some(id))
                    {
                        doc.updates.push(stored);
                    }
                }
            }
            if !accepted.is_empty() {
                for peer_upd in &staged_peer {
                    doc.updates.push(peer_upd.clone());
                }
                staged_peer
            } else if let Some(pt) = processed_through {
                doc.updates
                    .iter()
                    .position(|u| u.get("id").and_then(Value::as_str) == Some(pt))
                    .map_or_else(
                        || doc.updates.clone(),
                        |pos| doc.updates.get(pos + 1..).unwrap_or(&[]).to_vec(),
                    )
            } else {
                doc.updates.clone()
            }
        } else {
            Vec::new()
        };

        let through_id = updates
            .last()
            .and_then(|u| u.get("id"))
            .cloned()
            .unwrap_or(Value::Null);
        (
            200,
            json!({
                "documentId": doc_id,
                "commitLsn": "0/20",
                "commitLsnMode": "tracked",
                "acceptedOutgoingUpdateIds": accepted,
                "contentKeyBundles": [],
                "pullPage": {
                    "hasMore": false,
                    "nextCursor": Value::Null,
                    "throughUpdateCount": updates.len(),
                    "throughUpdateId": through_id,
                },
                "updates": updates,
            }),
        )
    }
}

fn doc_linked_container_ids(doc: &StoredDoc) -> Vec<String> {
    let ids: Vec<String> = doc
        .bundle
        .pointer("/state/linkedContainerIds")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|v| v.as_str().map(str::to_owned))
        .collect();
    if ids.is_empty() {
        vec![doc.container_id.clone()]
    } else {
        ids
    }
}

fn insert_served(bundles: &mut Map<String, Value>, bundle: &Value) {
    if let Some(h) = bundle.get("manifestHash").and_then(Value::as_str)
        && let Ok(served) = to_served_access_manifest_bundle(bundle)
    {
        let _ = bundles.insert(h.to_owned(), served);
    }
}
