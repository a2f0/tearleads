use std::collections::BTreeMap;
use std::sync::{Arc, Mutex, MutexGuard};

use serde_json::{Value, json};

use crate::cli_transfer_mock_state::{StoredContainer, StoredDoc, TransferState};
use crate::error::CliError;
use crate::mock_http::{MockBody, MockHttpServer, MockListener, MockRequest};
use crate::online_sync_mock_answers::{MockSignIn, answer_account_request, document_of_path};
use crate::online_sync_mock_crypto::{
    CTR_ROOT, CryptoFixture, ORG_PERSONAL, USER_ID, build_container,
};

pub(crate) struct TransferMockServer {
    pub(crate) origin: String,
    pub(crate) state: Arc<Mutex<TransferState>>,
    _http: MockHttpServer,
}

impl TransferMockServer {
    pub(crate) fn lock(&self) -> Result<MutexGuard<'_, TransferState>, CliError> {
        self.state
            .lock()
            .map_err(|_| CliError::Runtime("mock server lock poisoned".to_owned()))
    }

    pub(crate) fn start(entropy_fill: u8, expected_sign_origin: String) -> Result<Self, CliError> {
        let listener = MockListener::bind()?;
        let sign_origin = listener.sign_origin(expected_sign_origin);
        let state = Arc::new(Mutex::new(build_initial_transfer_state(
            entropy_fill,
            sign_origin,
        )?));
        let state_bg = Arc::clone(&state);
        Ok(Self {
            origin: listener.origin.clone(),
            state,
            _http: listener.serve(move |request| {
                let (status, answer) = match state_bg.lock() {
                    Ok(mut st) => route(request, &mut st),
                    Err(_) => (500, json!({ "error": "lock poisoned" })),
                };
                (status, MockBody::Json(answer))
            }),
        })
    }

    pub(crate) fn set_omit_device_chain(&self, omit: bool) {
        if let Ok(mut s) = self.state.lock() {
            s.omit_device_chain = omit;
        }
    }

    pub(crate) fn created_system_slots(&self) -> Vec<String> {
        self.state.lock().map_or_else(
            |_| Vec::new(),
            |s| {
                s.containers
                    .values()
                    .filter_map(|c| c.system_slot.clone())
                    .collect()
            },
        )
    }

    pub(crate) fn counts(&self) -> (usize, usize, usize) {
        self.state.lock().map_or((0, 0, 0), |s| {
            (
                s.created_container_count,
                s.created_doc_count,
                s.logout_calls,
            )
        })
    }
}

fn build_initial_transfer_state(
    entropy_fill: u8,
    sign_origin: String,
) -> Result<TransferState, CliError> {
    let fx = CryptoFixture::from_entropy(entropy_fill)?;
    let root = build_container(&fx, CTR_ROOT, ORG_PERSONAL, None, 0x31, "Root")?;
    let root_meta = StoredDoc::from(root.meta_doc);
    let root_ctr = StoredContainer {
        id: root.id,
        org_id: root.org_id,
        parent_id: None,
        system_slot: None,
        meta_doc_id: root.meta_doc_id,
        manifest_hash: root.manifest_hash,
        bundle: root.bundle,
        kek_level: root.kek_level,
    };
    let mut containers = BTreeMap::new();
    let _ = containers.insert(root_ctr.id.clone(), root_ctr);
    let mut meta_docs = BTreeMap::new();
    let _ = meta_docs.insert(root_meta.id.clone(), root_meta);
    Ok(TransferState {
        sign_in: MockSignIn {
            origin: sign_origin,
            challenge_hex: "c".repeat(64),
            token: "tok-transfer",
        },
        fx,
        containers,
        docs: BTreeMap::new(),
        meta_docs,
        created_container_count: 0,
        created_doc_count: 0,
        logout_calls: 0,
        omit_device_chain: false,
        refuse_documents: false,
        misnamed: BTreeMap::new(),
        fail_next_write_sync: BTreeMap::new(),
        peer_updates_on_next_push: BTreeMap::new(),
    })
}

fn route(request: &MockRequest, st: &mut TransferState) -> (u16, Value) {
    let (body, path) = (&request.body, request.path.as_str());
    let signed_in = request.token == st.sign_in.token;
    if signed_in && st.omit_device_chain && path == format!("/auth/device-states/{USER_ID}") {
        return (200, json!({ "head": Value::Null, "links": [] }));
    }
    if let Some(answer) = answer_account_request(request, &st.fx, &st.sign_in) {
        return answer;
    }
    if !signed_in || request.method != "POST" {
        return (404, json!({ "error": "not found" }));
    }
    let written = match path {
        "/auth/logout" => {
            st.logout_calls += 1;
            return (200, json!({ "ok": true }));
        }
        "/containers/parent-lanes/query" => return (200, st.handle_parent_lanes(body)),
        "/containers/writer-projections/query" => {
            return (200, st.handle_container_projections(body));
        }
        "/containers/documents/query" => return (200, st.handle_doc_lanes(body)),
        "/documents/writer-projections/query" => return (200, st.handle_doc_projections(body)),
        "/containers/with-metadata-document" => st.handle_create_container(body),
        "/documents" if st.refuse_documents => return (403, json!({ "error": "refused" })),
        "/documents" => st.handle_create_document(body),
        _ => {
            if let Some(doc_id) = document_of_path(path, "sync") {
                return st.handle_doc_sync(doc_id, body);
            }
            match document_of_path(path, "link") {
                Some(doc_id) => st.handle_link_document(doc_id, body),
                None => return (404, json!({ "error": "not found" })),
            }
        }
    };
    written.unwrap_or_else(|e| (400, json!({ "error": e.to_string() })))
}
