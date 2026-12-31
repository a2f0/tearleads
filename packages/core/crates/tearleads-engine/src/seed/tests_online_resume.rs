#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::RefCell;
use std::collections::BTreeMap;

use serde_json::{Value, json};
use tearleads_client::ports::{HttpPort, HttpRequest, HttpResponse};
use tearleads_core::canonical::{
    KeyingHashDomain, StringMap, keying_domain_hash, parse_canonical_json,
};

use crate::blobs::{MemoryBlobStore, PureRustBulkCrypto};
use crate::sync::SyncError;
use crate::sync::hex_lower;
use crate::sync::mutations::{SyncLanePorts, derive_document_link_set_manifest_from_state};
use crate::sync::projections_wire::{
    HeldProjectionCitations, compute_access_manifest_bundle_digest,
    to_served_access_manifest_bundle,
};
use crate::sync::tests::sync_container_query_helpers::encode_container_query_response;
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, UserActor, ack_from_mutation_request, authed_mock_client, make_ctx,
    make_root_plan, signer_keys_for, status_resp,
};
use crate::test_support::{
    FixedClock, TempTestDir, TestRng, make_bind_ack_from_request, open_chacha_db, seed_container,
};

use super::SeedError;
use super::deterministic::seed_digest_bytes;
use super::runner::{SeedContinuityOnlineInput, seed_continuity_online};
use super::spec::MemoryAssetSource;
use super::tests_idempotency::child_projection_from_create;
use super::tests_metadata_guards::NoRoster;

pub(super) fn build_mini_online_source() -> MemoryAssetSource {
    let seed_json = json!({
        "schemaVersion": 10,
        "identitySeedPhrase": "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
        "contacts": [
            { "id": "rosa", "fields": { "firstName": "Rosa", "lastName": "Diaz" } }
        ],
        "notes": [{ "text": "Welcome Note" }],
        "files": [{
            "kind": "pdf",
            "fields": { "title": "Receipt" },
            "attachments": [{ "file": "receipt.pdf", "mimeType": "application/pdf" }]
        }],
        "groups": [{ "name": "Family", "members": ["rosa"] }],
        "folders": [{
            "name": "SharedDocs",
            "grants": [{ "group": "Family", "access": "write" }],
            "notes": [{ "text": "Shared folder note" }]
        }]
    })
    .to_string();
    pack_online_source(seed_json)
}

pub(super) fn pack_online_source(seed_json: String) -> MemoryAssetSource {
    let pdf = b"%PDF-1.7-SEED-RECEIPT".to_vec();
    let expectations = r#"{"schemaVersion":1}"#.to_owned();
    let manifest = json!({
        "files": [
            { "path": "tearleads/seed.json", "bytes": seed_json.len(), "sha256": seed_digest_bytes(seed_json.as_bytes()) },
            { "path": "tearleads/expectations.json", "bytes": expectations.len(), "sha256": seed_digest_bytes(expectations.as_bytes()) },
            { "path": "tearleads/receipt.pdf", "bytes": pdf.len(), "sha256": seed_digest_bytes(&pdf) }
        ]
    })
    .to_string();
    let mut src = MemoryAssetSource::new();
    src.insert("manifest.json", manifest.into_bytes());
    src.insert("tearleads/seed.json", seed_json.into_bytes());
    src.insert("tearleads/expectations.json", expectations.into_bytes());
    src.insert("tearleads/receipt.pdf", pdf);
    src
}

struct StatefulOnlineMock {
    projections: BTreeMap<String, Value>,
    fail_first_stage: bool,
    force_doc_409: bool,
    doc_posts: usize,
    container_creates: usize,
    projection_queries: usize,
}

fn handle_stateful_online_http(
    state: &RefCell<StatefulOnlineMock>,
    req: &HttpRequest,
) -> HttpResponse {
    let mut st = state.borrow_mut();
    if req.url.ends_with("/containers/writer-projections/query") {
        st.projection_queries += 1;
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        let cid = body["containerIds"][0].as_str().unwrap();
        let proj = st.projections.get(cid).unwrap();
        return encode_container_query_response(&[proj]);
    }
    if req.url.ends_with("/documents/writer-projections/query") {
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        let did = body["documentIds"][0].as_str().unwrap();
        return status_resp(
            200,
            &json!({
                "bundles": {}, "omittedBundles": [], "policyEvidenceByOrganization": {},
                "results": [{
                    "documentId": did,
                    "failure": { "status": 404, "code": "not_found", "error": "unavailable" }
                }]
            }),
        );
    }
    if req.url.ends_with("/containers/with-metadata-document") {
        st.container_creates += 1;
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        let mut ctr_req = body["container"].clone();
        let parent_id = ctr_req["body"]["parentContainerId"]
            .as_str()
            .unwrap()
            .to_owned();
        let sys_slot = body.get("systemSlot").and_then(Value::as_str);
        let ctr_ack = ack_from_mutation_request(&ctr_req, None, None, Some(&parent_id), sys_slot);
        if let Some(slot) = sys_slot {
            ctr_req["body"]["systemSlot"] = json!(slot);
        }
        let cid = ctr_ack["containerId"].as_str().unwrap().to_owned();
        let parent_proj = st.projections.get(&parent_id).unwrap().clone();
        let child_proj = child_projection_from_create(&parent_proj, &ctr_req, &ctr_ack);
        st.projections.insert(cid, child_proj);
        return status_resp(
            201,
            &json!({
                "container": ctr_ack,
                "metadataDocument": doc_create_ack(&body["metadataDocument"]),
            }),
        );
    }
    if req.url.ends_with("/purge") && req.url.contains("/documents/") {
        return status_resp(
            404,
            &json!({ "code": "not_found", "error": "no purge proof" }),
        );
    }
    if req.url.ends_with("/sync") && req.url.contains("/documents/") {
        return handle_document_sync_ack(req);
    }
    if req.url.ends_with("/documents") {
        st.doc_posts += 1;
        if st.force_doc_409 {
            return status_resp(
                409,
                &json!({ "code": "conflict", "error": "document already exists" }),
            );
        }
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        return status_resp(201, &doc_create_ack(&body));
    }
    if req.url.ends_with("/blobs/stages/multipart") && st.fail_first_stage {
        st.fail_first_stage = false;
        return status_resp(
            503,
            &json!({ "code": "temporary", "error": "transient stage failure" }),
        );
    }
    handle_attachment_upload_http(req)
}

fn build_stateful_http(state: &RefCell<StatefulOnlineMock>) -> impl HttpPort + '_ {
    DynamicMockHttp::new(move |req: &HttpRequest| handle_stateful_online_http(state, req))
}

#[derive(Clone, Copy)]
pub(super) struct OnlineSeedActor<'a> {
    pub(super) clock: &'a FixedClock,
    pub(super) alice: &'a UserActor,
    pub(super) root_proj: &'a Value,
    pub(super) signing_key: &'a [u8; 32],
}

impl<'a> OnlineSeedActor<'a> {
    pub(super) fn new(
        clock: &'a FixedClock,
        alice: &'a UserActor,
        root_proj: &'a Value,
        signing_key: &'a [u8; 32],
    ) -> Self {
        Self {
            clock,
            alice,
            root_proj,
            signing_key,
        }
    }
}

fn run_online_pass<H: HttpPort>(
    db: &mut impl tearleads_client::ports::StoragePort,
    blobs: &mut MemoryBlobStore,
    run: &mut OnlineSeedRun<'_, '_, H>,
) -> Result<super::runner::SeedContinuityOnlineReport, SeedError> {
    let crypto = PureRustBulkCrypto;
    let caller_keys = run.actor.alice.caller_keys();
    let mut user_targets = StringMap::new();
    user_targets.insert("user-alice".to_owned(), run.actor.alice.target.clone());
    let empty_groups = StringMap::new();
    let signers = signer_keys_for(&[run.actor.alice]);
    let mut initial_projs = BTreeMap::new();
    initial_projs.insert("ctr-root".to_owned(), run.actor.root_proj.clone());
    let mut lane = SyncLanePorts::new(db, run.sync_client, &crypto, run.rng, run.held);
    seed_continuity_online(
        &mut lane,
        blobs,
        run.actor.clock,
        run.source,
        SeedContinuityOnlineInput {
            organization_id: "org-1",
            root_id: "ctr-root",
            root_projection: run.actor.root_proj.clone(),
            signing_private_key: run.actor.signing_key,
            epoch1_user_encryption_secret_key: &run.actor.alice.kem_sk,
            reference_date: Some("2026-04-01"),
            mutation_ctx: make_ctx(
                run.actor.alice,
                &caller_keys,
                &user_targets,
                &empty_groups,
                &signers,
            ),
            container_projections: initial_projs,
            known_keks: StringMap::new(),
            existing_grants: Vec::new(),
            owner_self_contact_local_id: None,
            owner_encapsulation_public_key_b64: None,
        },
        NoRoster::None,
    )
}

pub(super) struct OnlineSeedRun<'a, 'c, H: HttpPort> {
    pub(super) sync_client: &'a mut crate::sync::http::SyncHttpClient<'c, H, FixedClock>,
    pub(super) rng: &'a mut TestRng,
    pub(super) source: &'a mut super::spec::MemoryAssetSource,
    pub(super) held: &'a mut HeldProjectionCitations,
    pub(super) actor: OnlineSeedActor<'a>,
}

impl<'a, 'c, H: HttpPort> OnlineSeedRun<'a, 'c, H> {
    pub(super) fn new(
        sync_client: &'a mut crate::sync::http::SyncHttpClient<'c, H, FixedClock>,
        rng: &'a mut TestRng,
        source: &'a mut super::spec::MemoryAssetSource,
        held: &'a mut HeldProjectionCitations,
        actor: OnlineSeedActor<'a>,
    ) -> Self {
        Self {
            sync_client,
            rng,
            source,
            held,
            actor,
        }
    }
}

#[test]
fn online_seeding_retries_vacant_attachments_and_reruns_with_empty_projections() {
    let dir = TempTestDir::new("seed-online-resume-att");
    let mut db = open_chacha_db(&dir, "resume.db", 91);
    let mut blobs = MemoryBlobStore::new();
    let mut rng = TestRng(93);
    let clock = FixedClock(1_775_001_600_000);
    let alice = UserActor::new(&mut rng, "org-1", "user-alice", "dev-alice");
    let root = make_root_plan(&mut rng, "org-1", "ctr-root", &alice);
    seed_container(&mut db, "ctr-root", "org-1", None, true);

    let mut initial_projs = BTreeMap::new();
    initial_projs.insert("ctr-root".to_owned(), root.writer_projection.clone());
    let srv = RefCell::new(StatefulOnlineMock {
        projections: initial_projs,
        fail_first_stage: true,
        force_doc_409: false,
        doc_posts: 0,
        container_creates: 0,
        projection_queries: 0,
    });
    let mut http = build_stateful_http(&srv);
    let mut sync_client = authed_mock_client(&mut http, &clock);
    let mut source = build_mini_online_source();
    let mut held = HeldProjectionCitations::default();

    let signing_key = [33_u8; 32];
    let actor = OnlineSeedActor::new(&clock, &alice, &root.writer_projection, &signing_key);
    let mut run = OnlineSeedRun::new(&mut sync_client, &mut rng, &mut source, &mut held, actor);

    // Run 1 persists contact/0, note/0, and file/0, then fails staging attachment.
    let err = run_online_pass(&mut db, &mut blobs, &mut run).unwrap_err();
    assert!(matches!(err, SeedError::Sync(_)));
    assert_eq!(srv.borrow().doc_posts, 3);

    // Run 2 (with only ctr-root in container_projections) fetches Contacts projection,
    // retries vacant attachment on file/0, and creates SharedDocs + its note.
    let run2 = run_online_pass(&mut db, &mut blobs, &mut run).unwrap();
    assert_eq!(run2.documents_skipped_existing, 3);
    assert_eq!(run2.documents_created, 1);
    assert_eq!(run2.attachments_uploaded, 1);
    assert_eq!(run2.folders_created, 1);
    assert_eq!(srv.borrow().doc_posts, 4);

    // Run 3 (with only ctr-root in container_projections) fetches both Contacts and
    // SharedDocs projections from the server and performs zero mutations.
    let creates_before = srv.borrow().container_creates;
    let queries_before = srv.borrow().projection_queries;
    let run3 = run_online_pass(&mut db, &mut blobs, &mut run).unwrap();
    assert_eq!(run3.folders_existing, 1);
    assert_eq!(run3.folders_created, 0);
    assert_eq!(run3.documents_skipped_existing, 4);
    assert_eq!(run3.documents_created, 0);
    assert_eq!(run3.attachments_uploaded, 0);
    assert_eq!(srv.borrow().container_creates, creates_before);
    assert_eq!(srv.borrow().doc_posts, 4);
    assert_eq!(srv.borrow().projection_queries, queries_before + 2);
}

#[test]
fn online_seeding_fails_cleanly_when_409_doc_projection_is_unavailable() {
    let dir = TempTestDir::new("seed-online-409");
    let mut db = open_chacha_db(&dir, "conflict.db", 95);
    let mut blobs = MemoryBlobStore::new();
    let mut rng = TestRng(97);
    let clock = FixedClock(1_775_001_600_000);
    let alice = UserActor::new(&mut rng, "org-1", "user-alice", "dev-alice");
    let root = make_root_plan(&mut rng, "org-1", "ctr-root", &alice);
    seed_container(&mut db, "ctr-root", "org-1", None, true);

    let mut initial_projs = BTreeMap::new();
    initial_projs.insert("ctr-root".to_owned(), root.writer_projection.clone());
    let srv = RefCell::new(StatefulOnlineMock {
        projections: initial_projs,
        fail_first_stage: false,
        force_doc_409: true,
        doc_posts: 0,
        container_creates: 0,
        projection_queries: 0,
    });
    let mut http = build_stateful_http(&srv);
    let mut sync_client = authed_mock_client(&mut http, &clock);
    let mut source = build_mini_online_source();
    let mut held = HeldProjectionCitations::default();

    let signing_key = [35_u8; 32];
    let actor = OnlineSeedActor::new(&clock, &alice, &root.writer_projection, &signing_key);
    let mut run = OnlineSeedRun::new(&mut sync_client, &mut rng, &mut source, &mut held, actor);
    let err = run_online_pass(&mut db, &mut blobs, &mut run).unwrap_err();
    assert!(matches!(
        err,
        SeedError::Sync(SyncError::HttpStatus(http)) if http.status == 404
    ));
}

pub(super) fn handle_document_sync_ack(req: &HttpRequest) -> HttpResponse {
    let body: Value = serde_json::from_slice(&req.body).unwrap();
    let doc_id = req
        .url
        .split("/documents/")
        .nth(1)
        .unwrap()
        .strip_suffix("/sync")
        .unwrap();
    let accepted: Vec<Value> = body
        .get("outgoingUpdates")
        .and_then(Value::as_array)
        .map(|arr| arr.iter().map(|u| u["id"].clone()).collect())
        .unwrap_or_default();
    status_resp(
        200,
        &json!({
            "documentId": doc_id,
            "commitLsn": "0/16B3749",
            "commitLsnMode": "tracked",
            "acceptedOutgoingUpdateIds": accepted,
            "contentKeyBundles": [],
            "pullPage": {
                "hasMore": false,
                "nextCursor": Value::Null,
                "throughUpdateCount": 0,
                "throughUpdateId": Value::Null,
            },
            "updates": [],
        }),
    )
}

pub(super) fn handle_attachment_upload_http(req: &HttpRequest) -> HttpResponse {
    if req.url.ends_with("/blobs/stages/multipart") {
        let p: Value = serde_json::from_slice(&req.body).unwrap();
        let fp0 = &p["firstParts"][0];
        return status_resp(
            201,
            &json!({
                "stageId": "stage-seed-1",
                "uploadId": "upload-seed-1",
                "organizationId": p["organizationId"],
                "byteLength": p["byteLength"],
                "sha256": p["sha256"],
                "expiresAt": "2026-04-02T00:00:00.000Z",
                "uploadedParts": [],
                "partUploads": [{
                    "partNumber": 1,
                    "byteLength": fp0["byteLength"],
                    "contentMd5": fp0["contentMd5"],
                    "source": {
                        "kind": "signed-url",
                        "url": "https://upload.tearleads.test/part/1",
                        "expiresAt": "2026-04-01T01:00:00.000Z",
                    },
                }],
            }),
        );
    }
    if req.url.contains("upload.tearleads.test/part/") {
        return HttpResponse {
            status: 200,
            headers: vec![tearleads_client::ports::HttpHeader {
                name: "ETag".to_owned(),
                value: "\"etag-part-1\"".to_owned(),
            }],
            body: Vec::new(),
        };
    }
    if req.url.ends_with("/complete") {
        return status_resp(200, &json!({ "ok": true }));
    }
    if req.url.ends_with("/attachments") && req.url.contains("/documents/") {
        return status_resp(200, &json!({ "attachments": [] }));
    }
    if req.url.ends_with("/attachment-bindings") {
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        let blob_id = req
            .url
            .split("/blobs/")
            .nth(1)
            .unwrap()
            .split('/')
            .next()
            .unwrap();
        return status_resp(201, &make_bind_ack_from_request(&body, blob_id));
    }
    panic!("unexpected scripted URL in online seed test: {}", req.url);
}

pub(super) fn doc_create_ack(req: &Value) -> Value {
    let ev = &req["event"];
    let body = &req["body"];
    let ev_hash = hex_lower(&keying_domain_hash(
        KeyingHashDomain::AccessEvent,
        &parse_canonical_json(&serde_json::to_string(ev).unwrap()).unwrap(),
    ));
    let derived = derive_document_link_set_manifest_from_state(&json!({
        "version": 1,
        "documentId": ev["objectId"],
        "organizationId": ev["organizationId"],
        "epoch": 1,
        "previousManifestHash": Value::Null,
        "eventHash": ev_hash,
        "linkedContainerIds": [body["containerId"]],
    }))
    .unwrap();
    let full = json!({
        "event": { "body": body, "event": ev, "eventHash": ev_hash },
        "manifest": derived.manifest,
        "manifestHash": derived.manifest_hash,
        "state": derived.state,
    });
    let digest =
        compute_access_manifest_bundle_digest(&to_served_access_manifest_bundle(&full).unwrap())
            .unwrap();
    let mut ack = json!({
        "id": ev["objectId"],
        "bundleDigest": digest,
        "contentKeyEpoch": 1,
        "eventHash": ev_hash,
        "manifestHash": derived.manifest_hash,
        "targetHash": req["contentKeyBundle"]["targetHash"],
        "createdAt": "2026-04-01T00:00:00.000Z",
    });
    if let Some(updates) = req
        .get("initialSync")
        .and_then(|s| s.get("outgoingUpdates"))
        .and_then(Value::as_array)
    {
        let ids: Vec<Value> = updates.iter().map(|u| u["id"].clone()).collect();
        ack["initialSync"] = json!({
            "acceptedOutgoingUpdateIds": ids,
            "commitLsn": "0/16B3748",
        });
    }
    ack
}
