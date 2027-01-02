use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::{Value, json};
use tearleads_host::targets::TargetName;

use crate::error::CliError;
use crate::mock_http::{MockBody, MockHttpServer, MockListener, MockRequest};
use crate::online_sync_mock_answers::{
    answer_account_request, answer_document_lanes, answer_parent_lanes, answer_projections,
    document_of_path, document_sync_answer, folder_chain, mock_document_lane_item,
    mock_parent_lane_item, project_document, project_folder,
};
use crate::online_sync_mock_attachments::{
    damage_bundles, handle_org_policy, maybe_damage_blob_bytes,
};
use crate::online_sync_mock_crypto::{BLOB_ATT_ID, DOC_NOTE};
use crate::online_sync_mock_docs::{MockSyncDataset, build_dataset};

#[derive(Default)]
pub(crate) struct MockSyncCounters {
    pub(crate) total_requests: AtomicUsize,
    pub(crate) attachment_requests: AtomicUsize,
    pub(crate) blob_download_requests: AtomicUsize,
    pub(crate) logout_calls: AtomicUsize,
    pub(crate) fail_container_projection: AtomicBool,
    pub(crate) fail_doc_projection: AtomicBool,
    /// Folders and documents that are served with a broken signature.
    pub(crate) damaged: Mutex<Vec<String>>,
    /// Organization policies by organization. Any other is not found.
    pub(crate) policies: Mutex<BTreeMap<String, Value>>,
}

pub(crate) struct OnlineSyncMockServer {
    pub(crate) origin: String,
    pub(crate) counters: Arc<MockSyncCounters>,
    _http: MockHttpServer,
}

impl OnlineSyncMockServer {
    /// A server whose clients sign in to the development API.
    pub(crate) fn start_development(entropy_fill: u8) -> Result<Self, CliError> {
        Self::start(
            entropy_fill,
            TargetName::Development.api_origin().to_owned(),
        )
    }

    pub(crate) fn start(entropy_fill: u8, expected_sign_origin: String) -> Result<Self, CliError> {
        let listener = MockListener::bind()?;
        let dataset = build_dataset(entropy_fill, listener.sign_origin(expected_sign_origin))?;
        let counters = Arc::new(MockSyncCounters::default());
        let counters_bg = Arc::clone(&counters);
        Ok(Self {
            origin: listener.origin.clone(),
            counters,
            _http: listener.serve(move |request| {
                counters_bg.total_requests.fetch_add(1, Ordering::Relaxed);
                let (status, mut body) = route_request(request, &dataset, &counters_bg);
                if let MockBody::Json(answer) = &mut body {
                    damage_bundles(answer, &counters_bg.damaged);
                }
                (status, body)
            }),
        })
    }

    pub(crate) fn reset_counters(&self) {
        self.counters.total_requests.store(0, Ordering::Relaxed);
        self.counters
            .attachment_requests
            .store(0, Ordering::Relaxed);
        self.counters
            .blob_download_requests
            .store(0, Ordering::Relaxed);
        self.counters.logout_calls.store(0, Ordering::Relaxed);
    }
}

fn route_request(
    request: &MockRequest,
    ds: &MockSyncDataset,
    counters: &MockSyncCounters,
) -> (u16, MockBody) {
    if let Some((status, answer)) = answer_account_request(request, &ds.fx, &ds.sign_in) {
        return (status, MockBody::Json(answer));
    }
    let (body, path) = (&request.body, request.path.as_str());
    if request.token == ds.sign_in.token {
        match (request.method.as_str(), path) {
            ("GET", p) if p == format!("/blobs/{BLOB_ATT_ID}/bytes") => {
                let bytes =
                    maybe_damage_blob_bytes(&ds.attachment.encrypted_bytes, &counters.damaged);
                return (200, MockBody::Raw(bytes));
            }
            ("GET", p) => {
                if let Some((status, answer)) = answer_read(p, ds, counters) {
                    return (status, MockBody::Json(answer));
                }
            }
            ("POST", "/auth/logout") => {
                counters.logout_calls.fetch_add(1, Ordering::Relaxed);
                return (200, MockBody::Json(json!({ "ok": true })));
            }
            ("POST", p) => {
                if let Some(answer) = answer_query(p, body, ds, counters) {
                    return (200, MockBody::Json(answer));
                }
            }
            _ => {}
        }
    }
    (404, MockBody::Json(json!({ "error": "not found" })))
}

fn answer_read(
    path: &str,
    ds: &MockSyncDataset,
    counters: &MockSyncCounters,
) -> Option<(u16, Value)> {
    if let Some(org_id) = path
        .strip_prefix("/principals/organization/")
        .and_then(|rest| rest.strip_suffix("/policy"))
    {
        let policies = counters.policies.lock().ok();
        let policy = policies.and_then(|policies| policies.get(org_id).cloned());
        return Some(policy.map_or_else(
            || handle_org_policy(org_id, &counters.damaged),
            |policy| (200, policy),
        ));
    }
    if let Some(doc_id) = document_of_path(path, "attachments") {
        counters.attachment_requests.fetch_add(1, Ordering::Relaxed);
        return Some((
            200,
            if doc_id == DOC_NOTE {
                ds.attachment.list_json.clone()
            } else {
                json!({ "attachments": [] })
            },
        ));
    }
    (path == format!("/blobs/{BLOB_ATT_ID}/download")).then(|| {
        counters
            .blob_download_requests
            .fetch_add(1, Ordering::Relaxed);
        (200, ds.attachment.download_meta.clone())
    })
}

fn answer_query(
    path: &str,
    body: &Value,
    ds: &MockSyncDataset,
    counters: &MockSyncCounters,
) -> Option<Value> {
    match path {
        "/containers/parent-lanes/query" => Some(answer_parent_lanes(body, true, |parent_id| {
            ds.containers
                .values()
                .filter(|c| c.parent_id.as_deref() == parent_id)
                .map(|c| mock_parent_lane_item(&c.id, &c.org_id, parent_id, &c.meta_doc_id))
                .collect()
        })),
        "/containers/documents/query" => Some(answer_document_lanes(body, true, |folder_id| {
            ds.docs
                .values()
                .filter(|d| d.container_id == folder_id)
                .map(|d| {
                    let linked = std::slice::from_ref(&d.container_id);
                    mock_document_lane_item(&d.id, &d.manifest_hash, 1, linked, 1)
                })
                .collect()
        })),
        "/containers/writer-projections/query" => {
            let fail = counters.fail_container_projection.load(Ordering::Relaxed);
            Some(answer_projections(body, "containerIds", |id, bundles| {
                if fail {
                    return Some(denied("containerId", id, "container access denied"));
                }
                let chain = folder_chain(&ds.containers, id);
                let name_document = chain.last()?.meta_doc.served();
                Some(project_folder(bundles, id, &chain, Some(&name_document)))
            }))
        }
        "/documents/writer-projections/query" => {
            let fail = counters.fail_doc_projection.load(Ordering::Relaxed);
            Some(answer_projections(body, "documentIds", |id, bundles| {
                if fail {
                    return Some(denied("documentId", id, "document access denied"));
                }
                let doc = ds.docs.get(id)?;
                let folder = doc.container_id.as_str();
                let paths = [(folder, folder_chain(&ds.containers, folder))];
                Some(project_document(bundles, &doc.org_id, &doc.served(), paths))
            }))
        }
        _ => document_of_path(path, "sync").map(|doc_id| handle_doc_sync(doc_id, body, ds)),
    }
}

fn denied(id_field: &str, id: &str, error: &str) -> Value {
    json!({
        id_field: id,
        "failure": { "status": 403, "code": "FORBIDDEN", "error": error },
    })
}

fn handle_doc_sync(doc_id: &str, body: &Value, ds: &MockSyncDataset) -> Value {
    let processed_through = body.get("processedThroughUpdateId").and_then(Value::as_str);
    let doc = ds.docs.get(doc_id).or_else(|| {
        ds.containers
            .values()
            .find(|c| c.meta_doc.id == doc_id)
            .map(|c| &c.meta_doc)
    });
    let updates = match doc {
        Some(d) if processed_through != d.sync_update.get("id").and_then(Value::as_str) => {
            std::slice::from_ref(&d.sync_update)
        }
        _ => &[],
    };
    document_sync_answer(doc_id, "0/10", &[], updates)
}
