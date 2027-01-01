#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::RefCell;
use std::collections::BTreeMap;

use serde_json::{Value, json};
use tearleads_client::ports::{HttpRequest, HttpResponse, StoragePort};
use tearleads_client::repos::documents::{
    get_document, get_document_projection, list_document_container_links,
};
use tearleads_client::repos::history::get_history_checkpoint;

use crate::blobs::{BlobStorePort, MemoryBlobStore};
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::tests::sync_container_query_helpers::encode_document_query_response;
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, authed_mock_client, status_resp,
};

use super::SeedError;
use super::deterministic::{derive_stable_document_id, seed_local_id};
use super::runner::SeedContinuityOnlineReport;
use super::spec::load_continuity_assets;
use super::tests_online_helpers::{
    OnlineSeedFixture, apply_container_move_http, count_pending_attachments,
    document_sync_pull_response, extract_doc_id_from_url, handle_container_query_http,
    handle_create_container_with_meta_http, handle_document_create_with_projection,
    run_online_seed_pass,
};
use super::tests_online_resume::{
    OnlineSeedRun, build_mini_online_source, handle_attachment_upload_http,
    handle_document_sync_ack,
};

pub(super) struct DocRecoveryServer {
    pub(super) projections: BTreeMap<String, Value>,
    pub(super) doc_projections: BTreeMap<String, Value>,
    pub(super) stored_updates: BTreeMap<String, Vec<Value>>,
    pub(super) force_409_existing: bool,
    pub(super) fail_first_stage: bool,
    pub(super) doc_posts: usize,
    pub(super) sync_writes: usize,
    pub(super) sync_pulls: usize,
    pub(super) blob_stages: usize,
}

impl DocRecoveryServer {
    pub(super) fn new(projections: BTreeMap<String, Value>) -> Self {
        Self {
            projections,
            doc_projections: BTreeMap::new(),
            stored_updates: BTreeMap::new(),
            force_409_existing: false,
            fail_first_stage: false,
            doc_posts: 0,
            sync_writes: 0,
            sync_pulls: 0,
            blob_stages: 0,
        }
    }
}

pub(super) fn push_served_updates(
    store: &mut BTreeMap<String, Vec<Value>>,
    doc_id: &str,
    outgoing: &[Value],
) {
    let entry = store.entry(doc_id.to_owned()).or_default();
    for u in outgoing {
        entry.push(json!({
            "id": u["id"],
            "documentId": doc_id,
            "accessEpoch": 1,
            "authorFingerprint": u["writeHeader"]["writerKeyFingerprint"],
            "dependencyVersionVector": u["dependencyVersionVector"],
            "partialStartVersionVector": u["partialStartVersionVector"],
            "partialEndVersionVector": u["partialEndVersionVector"],
            "plaintextHash": u["plaintextHash"],
            "encryptedData": u["encryptedData"],
            "writeHeader": u["writeHeader"],
            "createdAt": "2026-04-01T00:00:00.000Z",
        }));
    }
}

fn handle_sync_endpoint(req: &HttpRequest, st: &mut DocRecoveryServer) -> HttpResponse {
    let doc_id = extract_doc_id_from_url(&req.url, "/sync").to_owned();
    let body: Value = serde_json::from_slice(&req.body).unwrap();
    let outgoing = body["outgoingUpdates"].as_array().unwrap();
    if outgoing.is_empty() {
        st.sync_pulls += 1;
        let updates = st.stored_updates.get(&doc_id).cloned().unwrap_or_default();
        return document_sync_pull_response(&doc_id, &updates);
    }
    st.sync_writes += 1;
    push_served_updates(&mut st.stored_updates, &doc_id, outgoing);
    handle_document_sync_ack(req)
}

fn handle_container_create_or_move(
    req: &HttpRequest,
    st: &mut DocRecoveryServer,
) -> Option<HttpResponse> {
    if req.url.ends_with("/containers/with-metadata-document") {
        return Some(handle_create_container_with_meta_http(
            req,
            &mut st.projections,
            Some(&mut st.doc_projections),
            st.force_409_existing.then_some("container already exists"),
        ));
    }
    if req.url.ends_with("/move") {
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        let ack = apply_container_move_http(&body, &mut st.projections);
        return Some(status_resp(200, &ack));
    }
    None
}

pub(super) fn handle_doc_recovery_http(
    req: &HttpRequest,
    srv: &RefCell<DocRecoveryServer>,
) -> HttpResponse {
    let mut guard = srv.borrow_mut();
    let st = &mut *guard;
    if req.url.ends_with("/containers/writer-projections/query") {
        return handle_container_query_http(req, &st.projections);
    }
    if req.url.ends_with("/documents/writer-projections/query") {
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        let did = body["documentIds"][0].as_str().unwrap();
        let mut projection = st.doc_projections.get(did).unwrap().clone();
        // Like the API, answer with the containers as they are now.
        for path in projection["authorizingContainerPaths"]
            .as_array_mut()
            .unwrap()
        {
            if let Some(current) = st.projections.get(path["containerId"].as_str().unwrap()) {
                *path = current.clone();
            }
        }
        return encode_document_query_response(&projection);
    }
    if let Some(resp) = handle_container_create_or_move(req, st) {
        return resp;
    }
    if req.url.ends_with("/sync") && req.url.contains("/documents/") {
        return handle_sync_endpoint(req, st);
    }
    if req.url.ends_with("/documents") {
        st.doc_posts += 1;
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        return handle_document_create_with_projection(
            &body,
            &st.projections,
            &mut st.doc_projections,
            &mut st.stored_updates,
            st.force_409_existing.then_some("document already exists"),
        );
    }
    if req.url.ends_with("/blobs/stages/multipart") {
        st.blob_stages += 1;
        if st.fail_first_stage {
            st.fail_first_stage = false;
            return status_resp(
                503,
                &json!({ "code": "temporary", "error": "transient stage failure" }),
            );
        }
    }
    handle_attachment_upload_http(req)
}

pub(super) fn run_recovery_online<H: tearleads_client::ports::HttpPort>(
    db: &mut dyn StoragePort,
    blobs: &mut MemoryBlobStore,
    run: &mut OnlineSeedRun<'_, '_, H>,
) -> Result<SeedContinuityOnlineReport, SeedError> {
    run_online_seed_pass(db, blobs, run, BTreeMap::new())
}

fn assert_recovered_file_persisted(db: &mut impl StoragePort, file_local: &str, file_doc_id: &str) {
    let recovered_row = get_document(db, "documents", file_local).unwrap().unwrap();
    assert_eq!(recovered_row.document_id.as_deref(), Some(file_doc_id));
    assert!(recovered_row.access_state_hash.is_some());
    assert!(recovered_row.last_commit_lsn.is_some());
    assert!(recovered_row.peer_salt.is_some());
    assert!(
        get_history_checkpoint(db, "documents", file_local)
            .unwrap()
            .is_some()
    );
    assert!(get_document_projection(db, file_local).unwrap().is_some());
    assert_eq!(
        list_document_container_links(db, file_doc_id).unwrap(),
        vec!["ctr-root".to_owned()]
    );
}

fn assert_pending_stage_cleaned_up(
    db: &mut impl StoragePort,
    blobs: &mut MemoryBlobStore,
    file_local: &str,
) {
    assert_eq!(count_pending_attachments(db), 0);
    let att_slot = derive_stable_document_id(&format!("{file_local}/attachment/0"));
    assert!(
        blobs
            .read_blob(&format!("pending-{file_local}-{att_slot}"))
            .unwrap()
            .is_none()
    );
}

#[test]
fn online_409_recovers_documents_resumes_attachments_and_reruns_cleanly() {
    let mut fx = OnlineSeedFixture::new("seed-online-409-doc-recovery", 151, [61_u8; 32]);
    let mut mock = DocRecoveryServer::new(BTreeMap::from([(
        "ctr-root".to_owned(),
        fx.env.root.writer_projection.clone(),
    )]));
    mock.fail_first_stage = true;
    let srv = RefCell::new(mock);
    let mut http = DynamicMockHttp::new(|req: &HttpRequest| handle_doc_recovery_http(req, &srv));
    let mut sync_client = authed_mock_client(&mut http, &fx.env.clock);
    let (mut source, mut held) = (
        build_mini_online_source(),
        HeldProjectionCitations::default(),
    );
    let assets = load_continuity_assets(&mut source).unwrap();
    let file_local = seed_local_id(
        &fx.env.signing_key,
        "ctr-root",
        &assets.dataset_sha256,
        "file/0",
    )
    .unwrap();
    let mut run = fx
        .env
        .run(&mut sync_client, &mut fx.rng, &mut source, &mut held);

    // Device 1 creates Contacts, contact/0, note/0, file/0, then fails staging file/0's attachment.
    let (mut db1, mut blobs1) = fx.env.open_seeded_db("dev1.db", 153);
    let err1 = run_recovery_online(&mut db1, &mut blobs1, &mut run);
    assert!(matches!(err1, Err(SeedError::Sync(_))));
    assert_pending_stage_cleaned_up(&mut db1, &mut blobs1, &file_local);

    // Device 2 starts with a fresh DB (crash before local save) and hits 409 on Contacts + 3 docs.
    srv.borrow_mut().force_409_existing = true;
    let (mut db2, mut blobs2) = fx.env.open_seeded_db("dev2.db", 155);
    let r2 = run_recovery_online(&mut db2, &mut blobs2, &mut run).unwrap();
    assert_eq!(
        (
            r2.documents_skipped_existing,
            r2.documents_created,
            r2.attachments_uploaded,
            r2.folders_created
        ),
        (3, 1, 1, 1)
    );
    let file_doc_id = derive_stable_document_id(&file_local);
    assert_recovered_file_persisted(&mut db2, &file_local, &file_doc_id);

    // Rerun on Device 2 performs zero doc POSTs, zero pulls, and zero attachment uploads.
    let before = {
        let s = srv.borrow();
        (s.doc_posts, s.sync_pulls, s.blob_stages)
    };
    let r3 = run_recovery_online(&mut db2, &mut blobs2, &mut run).unwrap();
    assert_eq!(
        (
            r3.documents_skipped_existing,
            r3.documents_created,
            r3.attachments_uploaded
        ),
        (4, 0, 0)
    );
    let after = {
        let s = srv.borrow();
        (s.doc_posts, s.sync_pulls, s.blob_stages)
    };
    assert_eq!(after, before);
}
