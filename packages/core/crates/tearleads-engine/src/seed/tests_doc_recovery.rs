#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::RefCell;
use std::collections::BTreeMap;

use serde_json::{Value, json};
use tearleads_client::ports::{HttpRequest, HttpResponse, SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::documents::{
    get_document, get_document_projection, list_document_container_links,
};
use tearleads_client::repos::history::get_history_checkpoint;
use tearleads_core::canonical::StringMap;

use crate::blobs::{BlobStorePort, MemoryBlobStore, PureRustBulkCrypto};
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::tests::sync_container_query_helpers::{
    encode_container_query_response, encode_document_query_response,
};
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, UserActor, ack_from_mutation_request, authed_mock_client, make_ctx,
    make_root_plan, signer_keys_for, status_resp,
};
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db, seed_container};

use super::SeedError;
use super::deterministic::{derive_stable_document_id, seed_local_id};
use super::runner::{
    SeedContinuityOnlineInput, SeedContinuityOnlineReport, seed_continuity_online,
};
use super::spec::{MemoryAssetSource, load_continuity_assets};
use super::tests_idempotency::{child_projection_from_create, updated_projection_from_mutation};
use super::tests_metadata_guards::{NoRoster, build_meta_doc_projection};
use super::tests_online_resume::{
    build_mini_online_source, doc_create_ack, handle_attachment_upload_http,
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
    let doc_id = req
        .url
        .split("/documents/")
        .nth(1)
        .unwrap()
        .strip_suffix("/sync")
        .unwrap()
        .to_owned();
    let body: Value = serde_json::from_slice(&req.body).unwrap();
    let outgoing = body["outgoingUpdates"].as_array().unwrap();
    if outgoing.is_empty() {
        st.sync_pulls += 1;
        let updates = st.stored_updates.get(&doc_id).cloned().unwrap_or_default();
        let through_id = updates
            .last()
            .and_then(|u| u.get("id"))
            .cloned()
            .unwrap_or(Value::Null);
        return status_resp(
            200,
            &json!({
                "documentId": doc_id,
                "commitLsn": "0/16B3749",
                "commitLsnMode": "tracked",
                "acceptedOutgoingUpdateIds": [],
                "contentKeyBundles": [],
                "pullPage": {
                    "hasMore": false,
                    "nextCursor": Value::Null,
                    "throughUpdateCount": updates.len(),
                    "throughUpdateId": through_id,
                },
                "updates": updates,
            }),
        );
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
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        let mut ctr_req = body["container"].clone();
        let cid = ctr_req["event"]["objectId"].as_str().unwrap().to_owned();
        if st.force_409_existing && st.projections.contains_key(&cid) {
            return Some(status_resp(
                409,
                &json!({ "code": "conflict", "error": "container already exists" }),
            ));
        }
        let parent_id = ctr_req["body"]["parentContainerId"]
            .as_str()
            .unwrap()
            .to_owned();
        let sys_slot = body.get("systemSlot").and_then(Value::as_str);
        let ctr_ack = ack_from_mutation_request(&ctr_req, None, None, Some(&parent_id), sys_slot);
        if let Some(slot) = sys_slot {
            ctr_req["body"]["systemSlot"] = json!(slot);
        }
        let parent_proj = st.projections.get(&parent_id).unwrap().clone();
        let child_proj = child_projection_from_create(&parent_proj, &ctr_req, &ctr_ack);
        let (meta_id, meta_proj) =
            build_meta_doc_projection(&body["metadataDocument"], &child_proj);
        st.projections.insert(cid, child_proj);
        st.doc_projections.insert(meta_id, meta_proj);
        return Some(status_resp(
            201,
            &json!({
                "container": ctr_ack,
                "metadataDocument": doc_create_ack(&body["metadataDocument"]),
            }),
        ));
    }
    if req.url.ends_with("/move") {
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        let cid = body["event"]["objectId"].as_str().unwrap().to_owned();
        let prev_proj = st.projections.get(&cid).unwrap().clone();
        let prev_state = &prev_proj["path"].as_array().unwrap().last().unwrap()["state"];
        let prev_kr = &prev_proj["containerKeks"]
            .as_array()
            .unwrap()
            .last()
            .unwrap()["keyring"];
        let kr_opt = (!prev_kr.is_null()).then_some(prev_kr);
        let ack = ack_from_mutation_request(&body, Some(prev_state), kr_opt, None, None);
        let pid = body["body"]["parentContainerId"].as_str().unwrap();
        let target_parent = st.projections.get(pid).cloned();
        let next_proj = updated_projection_from_mutation(
            &prev_proj,
            target_parent.as_ref(),
            &body,
            &ack,
            false,
        );
        st.projections.insert(cid, next_proj);
        return Some(status_resp(200, &ack));
    }
    None
}

pub(super) fn handle_doc_recovery_http(
    req: &HttpRequest,
    srv: &RefCell<DocRecoveryServer>,
) -> HttpResponse {
    let mut st = srv.borrow_mut();
    if req.url.ends_with("/containers/writer-projections/query") {
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        let cid = body["containerIds"][0].as_str().unwrap();
        return encode_container_query_response(&[st.projections.get(cid).unwrap()]);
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
    if let Some(resp) = handle_container_create_or_move(req, &mut st) {
        return resp;
    }
    if req.url.ends_with("/sync") && req.url.contains("/documents/") {
        return handle_sync_endpoint(req, &mut st);
    }
    if req.url.ends_with("/documents") {
        st.doc_posts += 1;
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        let doc_id = body["event"]["objectId"].as_str().unwrap().to_owned();
        if st.force_409_existing && st.doc_projections.contains_key(&doc_id) {
            return status_resp(
                409,
                &json!({ "code": "conflict", "error": "document already exists" }),
            );
        }
        let cid = body["body"]["containerId"].as_str().unwrap();
        let ctr_proj = st.projections.get(cid).unwrap().clone();
        let (stored_id, doc_proj) = build_meta_doc_projection(&body, &ctr_proj);
        st.doc_projections.insert(stored_id.clone(), doc_proj);
        if let Some(updates) = body
            .get("initialSync")
            .and_then(|s| s.get("outgoingUpdates"))
            .and_then(Value::as_array)
        {
            push_served_updates(&mut st.stored_updates, &stored_id, updates);
        }
        return status_resp(201, &doc_create_ack(&body));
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

#[allow(clippy::too_many_arguments)]
pub(super) fn run_recovery_online<H: tearleads_client::ports::HttpPort>(
    db: &mut dyn StoragePort,
    blobs: &mut MemoryBlobStore,
    sync_client: &mut crate::sync::http::SyncHttpClient<'_, H, FixedClock>,
    rng: &mut TestRng,
    clock: &FixedClock,
    source: &mut MemoryAssetSource,
    held: &mut HeldProjectionCitations,
    alice: &UserActor,
    root_proj: &Value,
    signing_key: &[u8; 32],
) -> Result<SeedContinuityOnlineReport, SeedError> {
    let crypto = PureRustBulkCrypto;
    let caller_keys = alice.caller_keys();
    let user_targets = StringMap::from([("user-alice".to_owned(), alice.target.clone())]);
    let empty_groups = StringMap::new();
    let signers = signer_keys_for(&[alice]);
    seed_continuity_online(
        db,
        blobs,
        sync_client,
        &crypto,
        rng,
        clock,
        source,
        held,
        SeedContinuityOnlineInput {
            organization_id: "org-1",
            root_id: "ctr-root",
            root_projection: root_proj.clone(),
            signing_private_key: signing_key,
            epoch1_user_encryption_secret_key: &alice.kem_sk,
            reference_date: Some("2026-04-01"),
            mutation_ctx: make_ctx(alice, &caller_keys, &user_targets, &empty_groups, &signers),
            container_projections: BTreeMap::new(),
            known_keks: StringMap::new(),
            existing_grants: Vec::new(),
            owner_self_contact_local_id: None,
            owner_encapsulation_public_key_b64: None,
        },
        NoRoster::None,
    )
}

fn count_pending_attachments(db: &mut impl StoragePort) -> i64 {
    let res = db
        .exec(&SqlQuery {
            sql: r#"SELECT COUNT(*) FROM "document_pending_attachments""#.to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    match res.rows.first().and_then(|r| r.columns.values().next()) {
        Some(SqlValue::Integer(n)) => *n,
        other => panic!("unexpected count result: {other:?}"),
    }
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
    let dir = TempTestDir::new("seed-online-409-doc-recovery");
    let mut rng = TestRng(151);
    let clock = FixedClock(1_775_001_600_000);
    let alice = UserActor::new(&mut rng, "org-1", "user-alice", "dev-alice");
    let root = make_root_plan(&mut rng, "org-1", "ctr-root", &alice);
    let signing_key = [61_u8; 32];
    let srv = RefCell::new(DocRecoveryServer {
        projections: BTreeMap::from([("ctr-root".to_owned(), root.writer_projection.clone())]),
        doc_projections: BTreeMap::new(),
        stored_updates: BTreeMap::new(),
        force_409_existing: false,
        fail_first_stage: true,
        doc_posts: 0,
        sync_writes: 0,
        sync_pulls: 0,
        blob_stages: 0,
    });
    let mut http = DynamicMockHttp::new(|req: &HttpRequest| handle_doc_recovery_http(req, &srv));
    let mut sync_client = authed_mock_client(&mut http, &clock);
    let mut held = HeldProjectionCitations::default();
    let mut source = build_mini_online_source();
    let assets = load_continuity_assets(&mut source).unwrap();
    let file_local =
        seed_local_id(&signing_key, "ctr-root", &assets.dataset_sha256, "file/0").unwrap();

    // Device 1 creates Contacts, contact/0, note/0, file/0, then fails staging file/0's attachment.
    let mut db1 = open_chacha_db(&dir, "dev1.db", 153);
    let mut blobs1 = MemoryBlobStore::new();
    seed_container(&mut db1, "ctr-root", "org-1", None, true);
    let err1 = run_recovery_online(
        &mut db1,
        &mut blobs1,
        &mut sync_client,
        &mut rng,
        &clock,
        &mut source,
        &mut held,
        &alice,
        &root.writer_projection,
        &signing_key,
    );
    assert!(matches!(err1, Err(SeedError::Sync(_))));
    assert_pending_stage_cleaned_up(&mut db1, &mut blobs1, &file_local);

    // Device 2 starts with a fresh DB (crash before local save) and hits 409 on Contacts + 3 docs.
    srv.borrow_mut().force_409_existing = true;
    let mut db2 = open_chacha_db(&dir, "dev2.db", 155);
    let mut blobs2 = MemoryBlobStore::new();
    seed_container(&mut db2, "ctr-root", "org-1", None, true);
    let r2 = run_recovery_online(
        &mut db2,
        &mut blobs2,
        &mut sync_client,
        &mut rng,
        &clock,
        &mut source,
        &mut held,
        &alice,
        &root.writer_projection,
        &signing_key,
    )
    .unwrap();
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
    let r3 = run_recovery_online(
        &mut db2,
        &mut blobs2,
        &mut sync_client,
        &mut rng,
        &clock,
        &mut source,
        &mut held,
        &alice,
        &root.writer_projection,
        &signing_key,
    )
    .unwrap();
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
