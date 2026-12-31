//! Regression tests for durable repair obligations across restarts and
//! multi-page crawl failures, part-PUT vs revoked 403 re-verification during
//! repair, and native/WASM retry parity.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{HttpMethod, HttpRequest};
use tearleads_client::repos::attachments::list_attachment_blob_projections;
use tearleads_client::repos::document_runtime::{
    get_document_attachment_repair_requested, list_document_attachment_repairs_requested,
    mark_document_attachment_repair_requested,
};
use tearleads_client::repos::documents::{DocumentSyncFailure, get_document};
use tearleads_client::repos::watermarks::{ContainerSyncLane, get_container_sync_watermark};
use tearleads_core::canonical::{StringMap, StringSet};

use crate::blobs::{MemoryBlobStore, PureRustBulkCrypto};
use crate::sync::tests::sync_container_query_helpers::encode_document_query_response;
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, SplitMixRng, authed_mock_client, status_resp,
};
use crate::sync::tests::sync_realtime_tests::MockWs;
use crate::test_support::seed_container;

use super::repair_tests::{
    BROKEN_BINDING, BROKEN_BLOB, PAYLOAD, broken_listing, dummy_summary, run_broken_repair_pass,
    run_part_put_status_pass, run_repair_pass, seed_held_slot, writable_repair_note,
};
use super::{CLOCK, replace_loro_slots};
use crate::sync::SyncError;
use crate::sync::keys::content_key_signer_fixture::{DOC, SIGNED_AT};
use crate::sync::proj::projections_wire::HeldProjectionCitations;
use crate::sync::runner::executor_attach::execute_attachment_sync;
use crate::sync::steps::attach::step_attach::AttachmentSyncStepMachine;
use crate::sync::steps::doc::step_doc_refused_fixtures::Note;
use crate::sync::steps::step_http::{
    ConcreteStepPorts, StepHttpEnv, StepRuntimeDeps, SyncStepProgress,
};
use crate::sync::transport::coordinator::{SyncEngine, SyncEngineConfig, SyncEngineDeps};
use crate::sync::transport::http::SessionContext;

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

fn mark_durable_repair(note: &mut Note, token: &str) {
    mark_document_attachment_repair_requested(
        &mut note.device.storage,
        "documents",
        note.device.local_id,
        token,
    )
    .unwrap();
}

fn run_stage_error_pass(
    note: &mut Note,
    blobs: &mut MemoryBlobStore,
    proj: &Value,
    status: u16,
    body: &Value,
) -> super::repair_tests::RepairRun {
    run_repair_pass(note, blobs, proj, |req| {
        if req.url.ends_with(&format!("/documents/{DOC}/attachments")) {
            return Some(broken_listing());
        }
        if req.url.ends_with("/blobs/stages/multipart") {
            return Some(status_resp(status, body));
        }
        None
    })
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
    let mut ports = crate::sync::transport::coordinator_types::SyncLanePorts::new(
        &mut note.device.storage,
        &mut client,
        &PureRustBulkCrypto,
        &mut rng,
        &mut held,
    );
    let res = execute_attachment_sync(
        &mut note.device.exec,
        &mut ports,
        blobs,
        crate::sync::transport::coordinator_types::AttachmentSyncTarget::new(
            note.device.local_id,
            DOC,
            SIGNED_AT,
        ),
    );
    drop(http);
    (res, note.device.exec.take_repair_retry_document(DOC))
}

#[test]
fn part_put_403_re_verifies_access_and_retries_next_pass() {
    let (mut note, _wf, proj, mut blobs) = writable_repair_note();
    mark_durable_repair(&mut note, SIGNED_AT);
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
    mark_durable_repair(&mut note, SIGNED_AT);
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

#[test]
fn two_broken_slots_permanent_failure_on_first_still_binds_second() {
    let (mut note, _wf, proj, mut blobs) = writable_repair_note();
    let second_payload = b"second healthy attachment bytes";
    replace_loro_slots(
        &mut note.device.storage,
        note.device.local_id,
        &[("slot-1", PAYLOAD), ("slot-2", second_payload)],
    );
    let broken_blob2 = "55555555-5555-4555-8555-555555555509";
    seed_held_slot(
        &mut note,
        &mut blobs,
        "slot-2",
        broken_blob2,
        second_payload,
    );
    mark_durable_repair(&mut note, SIGNED_AT);
    let both_broken = status_resp(
        200,
        &json!({ "attachments": [
            dummy_summary("slot-1", BROKEN_BINDING, BROKEN_BLOB, true),
            dummy_summary("slot-2", "bind-broken-2", broken_blob2, true),
        ] }),
    );
    let mut stage_calls = 0usize;
    let pass1 = run_repair_pass(&mut note, &mut blobs, &proj, |req| {
        if req.url.ends_with(&format!("/documents/{DOC}/attachments")) {
            return Some(both_broken.clone());
        }
        if req.url.ends_with("/blobs/stages/multipart") {
            stage_calls += 1;
            if stage_calls == 1 {
                return Some(status_resp(413, &json!({ "error": "Payload too large" })));
            }
        }
        None
    });
    assert!(
        matches!(pass1.result, Err(SyncError::HttpStatus(ref h)) if h.status == 413),
        "unexpected pass1 result: {:?}",
        pass1.result
    );
    assert!(!pass1.needs_retry);
    assert_eq!(stage_calls, 2);
    assert_eq!(pass1.stage_posts, 1);
    assert_eq!(pass1.bind_posts, 1);
    assert_eq!(pass1.bound_prev_id.as_deref(), Some("bind-broken-2"));
    assert_eq!(durable_repairs(&mut note), Vec::<(String, String)>::new());

    let new_slot2_blob = pass1.bound_blob_id.as_deref().unwrap();
    let rows =
        list_attachment_blob_projections(&mut note.device.storage, note.device.local_id).unwrap();
    let slot2_row = rows.iter().find(|r| r.slot_id == "slot-2").unwrap();
    assert_eq!(slot2_row.blob_id.as_deref(), Some(new_slot2_blob));

    // Slot 1 was marked attempted; a repeat pass does not re-stage it.
    let pass2 = run_repair_pass(&mut note, &mut blobs, &proj, |req| {
        req.url
            .ends_with(&format!("/documents/{DOC}/attachments"))
            .then(|| {
                status_resp(
                    200,
                    &json!({ "attachments": [
                        dummy_summary("slot-1", BROKEN_BINDING, BROKEN_BLOB, true),
                        dummy_summary("slot-2", "bind-repaired-2", new_slot2_blob, false),
                    ] }),
                )
            })
    });
    pass2.result.unwrap();
    assert_eq!(pass2.stage_posts, 0);
}

#[test]
fn two_factor_required_during_repair_preserves_durable_obligation() {
    let (mut note, _wf, proj, mut blobs) = writable_repair_note();
    mark_durable_repair(&mut note, SIGNED_AT);

    // 1. Account 2FA challenge (`SyncError::TwoFactorRequired`).
    let pass1 = run_stage_error_pass(
        &mut note,
        &mut blobs,
        &proj,
        401,
        &json!({ "code": "two_factor_required", "error": "2FA required" }),
    );
    assert!(matches!(pass1.result, Err(SyncError::TwoFactorRequired(_))));
    assert!(pass1.needs_retry);
    assert_eq!(durable_repairs(&mut note).len(), 1);

    // 2. Organization 2FA challenge (`403 organization_two_factor_required`).
    let pass2 = run_stage_error_pass(
        &mut note,
        &mut blobs,
        &proj,
        403,
        &json!({ "code": "organization_two_factor_required", "error": "Org 2FA required" }),
    );
    assert!(matches!(
        pass2.result,
        Err(SyncError::HttpStatus(ref h))
            if h.status == 403 && h.code.as_deref() == Some("organization_two_factor_required")
    ));
    assert!(pass2.needs_retry);
    assert_eq!(durable_repairs(&mut note).len(), 1);

    // 3. Once 2FA is satisfied, the next pass repairs and clears the durable request.
    let pass3 = run_broken_repair_pass(&mut note, &mut blobs, &proj);
    pass3.result.unwrap();
    assert!(!pass3.needs_retry);
    assert_eq!(pass3.bind_posts, 1);
    assert_eq!(durable_repairs(&mut note), Vec::<(String, String)>::new());
}

#[test]
fn concurrent_remark_during_inflight_repair_is_not_cleared_by_cas() {
    let (mut note, _wf, proj, mut blobs) = writable_repair_note();
    let token1 = format!("{SIGNED_AT}#token-1");
    let token2 = format!("{SIGNED_AT}#token-2");
    mark_durable_repair(&mut note, &token1);

    let mut machine =
        AttachmentSyncStepMachine::new(note.device.local_id, DOC).with_check_repair(true);
    let mut rng = SplitMixRng(0xCA50);
    let mut held = HeldProjectionCitations::default();
    let mut incoming = None;
    let mut remarked = false;
    loop {
        let mut deps = StepRuntimeDeps::<ConcreteStepPorts<_, PureRustBulkCrypto, SplitMixRng>> {
            exec: &mut note.device.exec,
            storage: &mut note.device.storage,
            blob_store: Some(&mut blobs),
            crypto: &PureRustBulkCrypto,
            rng: &mut rng,
            held_citations: &mut held,
            editing_sessions: None,
            env: StepHttpEnv {
                api_origin: "https://api.tearleads.test",
                bearer_token: Some("tok-1"),
                now_iso: SIGNED_AT,
                now_ms: CLOCK.0,
            },
        };
        match machine.step(&mut deps, incoming.take()).unwrap() {
            SyncStepProgress::Done(()) => break,
            SyncStepProgress::NeedHttp(req) => {
                if !remarked {
                    mark_durable_repair(&mut note, &token2);
                    remarked = true;
                }
                let resp = if req.url.ends_with("/documents/writer-projections/query") {
                    encode_document_query_response(&proj)
                } else if req.url.ends_with(&format!("/documents/{DOC}/attachments")) {
                    status_resp(200, &json!({ "attachments": [] }))
                } else {
                    status_resp(404, &json!({ "error": format!("unexpected {}", req.url) }))
                };
                incoming = Some(Ok(resp));
            }
        }
    }
    assert!(remarked && !machine.needs_repair_retry());
    let stored = get_document_attachment_repair_requested(
        &mut note.device.storage,
        "documents",
        note.device.local_id,
    )
    .unwrap();
    assert_eq!(stored.as_deref(), Some(token2.as_str()));

    let pass2 = run_repair_pass(&mut note, &mut blobs, &proj, |req| {
        req.url
            .ends_with(&format!("/documents/{DOC}/attachments"))
            .then(|| status_resp(200, &json!({ "attachments": [] })))
    });
    pass2.result.unwrap();
    let cleared = get_document_attachment_repair_requested(
        &mut note.device.storage,
        "documents",
        note.device.local_id,
    )
    .unwrap();
    assert_eq!(cleared, None);
}
