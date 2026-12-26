//! Regression tests for durable repair obligations across restarts and
//! multi-page crawl failures, part-PUT vs revoked 403 re-verification during
//! repair, and native/WASM retry parity.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{HttpMethod, HttpRequest};
use tearleads_client::repos::document_runtime::{
    list_document_attachment_repairs_requested, mark_document_attachment_repair_requested,
};
use tearleads_client::repos::documents::{DocumentSyncFailure, get_document};
use tearleads_client::repos::watermarks::{ContainerSyncLane, get_container_sync_watermark};
use tearleads_core::canonical::{StringMap, StringSet};

use crate::blobs::{MemoryBlobStore, PureRustBulkCrypto};
use crate::sync_container_query_helpers::encode_document_query_response;
use crate::sync_container_test_helpers::{
    DynamicMockHttp, SplitMixRng, authed_mock_client, status_resp,
};
use crate::sync_realtime_tests::MockWs;
use crate::test_support::seed_container;

use super::super::SyncError;
use super::super::content_key_signer_fixture::{DOC, SIGNED_AT};
use super::super::coordinator::{SyncEngine, SyncEngineConfig, SyncEngineDeps};
use super::super::executor_attach::execute_attachment_sync;
use super::super::http::SessionContext;
use super::super::projections_wire::HeldProjectionCitations;
use super::super::step_doc_refused_fixtures::Note;
use super::CLOCK;
use super::repair_tests::{
    broken_listing, run_broken_repair_pass, run_part_put_status_pass, run_repair_pass,
    writable_repair_note,
};

fn new_test_engine(note: &Note) -> SyncEngine {
    let user_id = note.device.exec.author().signer_user_id.clone();
    let mut engine = SyncEngine::new(SyncEngineConfig {
        api_origin: "https://api.tearleads.test".to_owned(),
        app_kind: "documents".to_owned(),
        user_id: user_id.clone(),
        device_id: note.device.exec.author().signer_device_id.clone(),
    });
    engine
        .set_session(SessionContext {
            user_id,
            token: "tok-1".to_owned(),
            issued_at_ms: CLOCK.0,
            login_ws_ticket: None,
        })
        .unwrap();
    engine.load_organization_pauses(StringSet::new(), StringMap::new());
    engine
}

fn durable_repairs(note: &mut Note) -> Vec<(String, String)> {
    list_document_attachment_repairs_requested(&mut note.device.storage, "documents", 10).unwrap()
}

fn run_native_stage_status(
    note: &mut Note,
    proj: &Value,
    blobs: &mut MemoryBlobStore,
    stage_status: u16,
) -> (Result<(), SyncError>, bool) {
    let mut http = DynamicMockHttp::new(|req: &HttpRequest| {
        if req.url.ends_with("/documents/writer-projections/query") {
            return encode_document_query_response(proj);
        }
        if req.url.ends_with(&format!("/documents/{DOC}/attachments")) {
            return broken_listing();
        }
        if req.url.ends_with("/blobs/stages/multipart") {
            return status_resp(stage_status, &json!({ "error": "injected" }));
        }
        status_resp(404, &json!({ "error": "not found" }))
    });
    note.device.exec.mark_repair_check_document(DOC);
    let mut client = authed_mock_client(&mut http, &CLOCK);
    let mut rng = SplitMixRng(u64::from(stage_status));
    let mut held = HeldProjectionCitations::default();
    let res = execute_attachment_sync(
        &mut note.device.exec,
        &mut note.device.storage,
        &mut client,
        blobs,
        &PureRustBulkCrypto,
        &mut rng,
        &mut held,
        note.device.local_id,
        DOC,
        SIGNED_AT,
    );
    drop(http);
    (res, note.device.exec.take_repair_retry_document(DOC))
}

#[test]
fn part_put_403_re_verifies_access_and_retries_next_pass() {
    let (mut note, _wf, proj, mut blobs) = writable_repair_note();
    mark_document_attachment_repair_requested(
        &mut note.device.storage,
        "documents",
        note.device.local_id,
        SIGNED_AT,
    )
    .unwrap();
    let pass1 = run_part_put_status_pass(&mut note, &mut blobs, &proj, 403, "SignatureExpired");
    assert!(matches!(pass1.result, Err(SyncError::HttpStatus(ref h)) if h.status == 403));
    assert!(
        pass1.needs_retry,
        "writable part PUT 403 must stay retryable"
    );
    assert_eq!(durable_repairs(&mut note).len(), 1);

    let pass2 = run_broken_repair_pass(&mut note, &mut blobs, &proj);
    pass2.result.unwrap();
    assert!(!pass2.needs_retry);
    assert_eq!(pass2.bind_posts, 1);
    assert_eq!(durable_repairs(&mut note), Vec::<(String, String)>::new());
}

#[test]
fn revoked_writer_403_during_repair_stops_and_clears_durable_obligation() {
    let (mut note, write_folder, write_proj, mut blobs) = writable_repair_note();
    let read_folder = note.share(&write_folder, "read");
    let read_proj = note.at(&read_folder);
    mark_document_attachment_repair_requested(
        &mut note.device.storage,
        "documents",
        note.device.local_id,
        SIGNED_AT,
    )
    .unwrap();
    let mut proj_calls = 0usize;
    let revoked = run_repair_pass(&mut note, &mut blobs, &write_proj, |req| {
        if req.url.ends_with("/documents/writer-projections/query") {
            proj_calls += 1;
            let chosen = if proj_calls <= 2 {
                &write_proj
            } else {
                &read_proj
            };
            return Some(encode_document_query_response(chosen));
        }
        if req.url.ends_with(&format!("/documents/{DOC}/attachments")) {
            return Some(broken_listing());
        }
        if req.method == HttpMethod::Post && req.url.ends_with("/attachment-bindings") {
            return Some(status_resp(403, &json!({ "error": "Forbidden" })));
        }
        None
    });
    revoked.result.unwrap();
    assert!(!revoked.needs_retry);
    assert_eq!(durable_repairs(&mut note), Vec::<(String, String)>::new());
    let failure = get_document(&mut note.device.storage, "documents", note.device.local_id)
        .unwrap()
        .unwrap()
        .sync_failure;
    assert_eq!(failure, DocumentSyncFailure::None);

    // Even if re-granted later in the same session, the settled binding stays skipped.
    let regranted_folder = note.share(&read_folder, "write");
    let regranted_proj = note.at(&regranted_folder);
    let after = run_broken_repair_pass(&mut note, &mut blobs, &regranted_proj);
    after.result.unwrap();
    assert_eq!(after.stage_posts, 0);
}

fn page1_missing_blob_body(lane_id: &str, ctr_id: &str, doc_mh: &str) -> Value {
    json!({
        "results": [{
            "laneId": lane_id,
            "page": {
                "items": [{
                    "id": DOC,
                    "currentAccessEpoch": 1,
                    "currentAccessStateHash": doc_mh,
                    "effectiveAccessLevel": "write",
                    "linkedContainerIds": [ctr_id],
                    "updateCount": 1,
                    "hasMissingBlobBytes": true,
                    "createdAt": SIGNED_AT,
                    "updatedAt": SIGNED_AT,
                }],
                "tombstones": [],
                "hasMore": true,
                "nextWatermark": {
                    "updatedAt": "2026-04-02T00:01:00.000Z",
                    "id": DOC,
                    "discoveryOrder": 42
                }
            }
        }]
    })
}

#[test]
fn durable_repair_obligation_survives_multipage_crawl_failure_and_restart() {
    let (mut note, _wf, proj, mut blobs) = writable_repair_note();
    let ctr_id = proj["documentManifest"]["state"]["linkedContainerIds"][0]
        .as_str()
        .unwrap()
        .to_owned();
    let org_id = proj["organizationId"].as_str().unwrap().to_owned();
    seed_container(&mut note.device.storage, &ctr_id, &org_id, None, true);
    let doc_mh = proj["documentManifest"]["manifestHash"]
        .as_str()
        .unwrap()
        .to_owned();
    let mut page_calls = 0usize;
    let mut http = DynamicMockHttp::new(|req: &HttpRequest| {
        if req.url.ends_with("/containers/documents/query") {
            page_calls += 1;
            if page_calls == 1 {
                let req_body: Value = serde_json::from_slice(&req.body).unwrap();
                let lane_id = req_body["lanes"][0]["laneId"].as_str().unwrap();
                return status_resp(200, &page1_missing_blob_body(lane_id, &ctr_id, &doc_mh));
            }
            return status_resp(503, &json!({ "error": "page 2 unavailable" }));
        }
        status_resp(404, &json!({ "error": format!("unexpected {}", req.url) }))
    });
    let mut engine = new_test_engine(&note);
    engine.request_document_lane_crawl(ctr_id.clone());
    let mut ws = MockWs::new();
    let mut rng = SplitMixRng(0xD0C2);
    let mut deps = SyncEngineDeps {
        storage: &mut note.device.storage,
        http: &mut http,
        ws: &mut ws,
        blob_store: &mut blobs,
        crypto: &PureRustBulkCrypto,
        clock: &CLOCK,
        rng: &mut rng,
    };
    let report = engine
        .step(&mut deps, &mut note.device.exec, SIGNED_AT)
        .unwrap();
    assert_eq!(
        report.executed_lane_key.as_deref(),
        Some(format!("struct:docs:{ctr_id}").as_str())
    );
    assert_eq!(
        report.lane_succeeded,
        Some(false),
        "page 2 must fail with 503: {report:?}"
    );
    drop(http);
    assert_eq!(
        page_calls, 2,
        "must have fetched page 1 and failed on page 2; report={report:?}"
    );

    assert!(
        get_container_sync_watermark(
            &mut note.device.storage,
            &ContainerSyncLane::Documents(ctr_id),
        )
        .unwrap()
        .is_some()
    );
    assert!(
        engine.take_attachment_repair_check(DOC),
        "page 1 repair check must survive page 2 failure"
    );
    assert_eq!(
        durable_repairs(&mut note),
        vec![(note.device.local_id.to_owned(), DOC.to_owned())]
    );

    let mut restarted = new_test_engine(&note);
    restarted.enqueue_durable_outbound_syncs(&mut note.device.storage, "documents", 256);
    assert!(
        restarted.take_attachment_repair_check(DOC),
        "restarted engine must re-arm repair check from SQLite"
    );
}

#[test]
fn native_executor_retry_parity_matches_needs_repair_retry() {
    let (mut note, _wf, proj, mut blobs) = writable_repair_note();
    let (res_503, retry_503) = run_native_stage_status(&mut note, &proj, &mut blobs, 503);
    assert!(res_503.is_err());
    assert!(retry_503, "transient 503 must arm native retry");

    let (res_400, retry_400) = run_native_stage_status(&mut note, &proj, &mut blobs, 400);
    assert!(res_400.is_err());
    assert!(!retry_400, "permanent 400 must not arm native retry");
}
