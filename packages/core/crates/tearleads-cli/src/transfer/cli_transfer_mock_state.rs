use std::collections::BTreeMap;

use serde_json::{Value, json};

use crate::cli_transfer_mock_write::{
    apply_link_document_req, build_stored_container_from_req, build_stored_doc_from_req,
    normalize_stored_update,
};
use crate::error::CliError;
use crate::online_sync_mock_answers::{
    MockSignIn, ServedDocument, ServedFolder, answer_document_lanes, answer_parent_lanes,
    answer_projections, document_sync_answer, folder_chain, mock_document_lane_item,
    mock_parent_lane_item, project_document, project_folder,
};
use crate::online_sync_mock_crypto::CryptoFixture;
use crate::online_sync_mock_docs::BuiltDoc;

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

impl ServedFolder for StoredContainer {
    fn parent_id(&self) -> Option<&str> {
        self.parent_id.as_deref()
    }

    fn organization_id(&self) -> &str {
        &self.org_id
    }

    fn manifest_bundle(&self) -> &Value {
        &self.bundle
    }

    fn key_level(&self) -> &Value {
        &self.kek_level
    }
}

impl StoredDoc {
    fn served(&self) -> ServedDocument<'_> {
        ServedDocument {
            id: &self.id,
            bundle: &self.bundle,
            history: &self.history,
            kek_targets: &self.kek_targets,
            content_key_bundle: &self.content_key_bundle,
        }
    }
}

impl From<BuiltDoc> for StoredDoc {
    fn from(built: BuiltDoc) -> Self {
        Self {
            id: built.id,
            org_id: built.org_id,
            container_id: built.container_id,
            manifest_hash: built.manifest_hash,
            bundle: built.bundle,
            history: Vec::new(),
            kek_targets: built.kek_targets,
            content_key_bundle: built.content_key_bundle,
            updates: vec![built.sync_update],
        }
    }
}

pub(crate) struct TransferState {
    pub(crate) sign_in: MockSignIn,
    pub(crate) fx: CryptoFixture,
    pub(crate) containers: BTreeMap<String, StoredContainer>,
    pub(crate) docs: BTreeMap<String, StoredDoc>,
    pub(crate) meta_docs: BTreeMap<String, StoredDoc>,
    pub(crate) created_container_count: usize,
    pub(crate) created_doc_count: usize,
    pub(crate) logout_calls: usize,
    pub(crate) omit_device_chain: bool,
    /// Refuse every new document.
    pub(crate) refuse_documents: bool,
    /// Folders that the listing gives another name document than their signed head.
    pub(crate) misnamed: BTreeMap<String, String>,
    /// Remaining one-shot HTTP 500 write-sync failures injected per document ID.
    pub(crate) fail_next_write_sync: BTreeMap<String, usize>,
    /// Concurrent peer updates appended and returned on the next accepted push for `doc_id`.
    pub(crate) peer_updates_on_next_push: BTreeMap<String, Vec<Value>>,
}

impl TransferState {
    pub(crate) fn container_chain(&self, cid: &str) -> Vec<&StoredContainer> {
        folder_chain(&self.containers, cid)
    }

    pub(crate) fn handle_parent_lanes(&self, body: &Value) -> Value {
        answer_parent_lanes(body, false, |parent_id| {
            self.containers
                .values()
                .filter(|c| c.parent_id.as_deref() == parent_id)
                .map(|c| {
                    let name_document = self.misnamed.get(&c.id).unwrap_or(&c.meta_doc_id);
                    let mut item =
                        mock_parent_lane_item(&c.id, &c.org_id, parent_id, name_document);
                    if let Some(slot) = item.get_mut("systemSlot") {
                        *slot = json!(c.system_slot);
                    }
                    item
                })
                .collect()
        })
    }

    pub(crate) fn handle_container_projections(&self, body: &Value) -> Value {
        answer_projections(body, "containerIds", |id, bundles| {
            let chain = self.container_chain(id);
            let name_document = self.meta_docs.get(&chain.last()?.meta_doc_id);
            let name_document = name_document.map(StoredDoc::served);
            Some(project_folder(bundles, id, &chain, name_document.as_ref()))
        })
    }

    pub(crate) fn handle_doc_lanes(&self, body: &Value) -> Value {
        answer_document_lanes(body, false, |folder_id| {
            self.docs
                .values()
                .map(|d| (d, doc_linked_container_ids(d)))
                .filter(|(_, linked)| linked.iter().any(|id| id == folder_id))
                .map(|(d, linked)| {
                    let epoch = d.bundle.pointer("/state/epoch").and_then(Value::as_u64);
                    mock_document_lane_item(
                        &d.id,
                        &d.manifest_hash,
                        epoch.unwrap_or(1),
                        &linked,
                        d.updates.len(),
                    )
                })
                .collect()
        })
    }

    pub(crate) fn handle_doc_projections(&self, body: &Value) -> Value {
        answer_projections(body, "documentIds", |id, bundles| {
            let doc = self.docs.get(id).or_else(|| self.meta_docs.get(id))?;
            let linked = doc_linked_container_ids(doc);
            let paths = linked
                .iter()
                .map(|folder| (folder.as_str(), self.container_chain(folder)));
            Some(project_document(bundles, &doc.org_id, &doc.served(), paths))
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

        (
            200,
            document_sync_answer(doc_id, "0/20", &accepted, &updates),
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
