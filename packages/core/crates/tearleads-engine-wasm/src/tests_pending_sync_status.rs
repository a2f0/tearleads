//! Regression tests proving queued `DocumentSync` and `AttachmentSync` lanes
//! in `SyncLaneScheduler` are reported in `SyncStatus` (both JSON and Protobuf)
//! while runnable, and excluded when backed off, parked, offline, deleted,
//! logged out, or awaiting manual host sign-in.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_proto::engine::v1::PendingDocumentSync;

use crate::proto_sync_status::encode_sync_status_proto;
use crate::session_renewal::{RenewalFailure, SessionEvent};
use crate::session_state::WasmEngineState;
use crate::test_host::NativeCallbackHost;
use crate::tests::test_blob_key_b64;
use crate::tests_live_sync::{CTR_ID, DOC_ID, ORG_ID, setup_authed_engine};
use crate::tests_live_sync_fixtures::call_ok;

const DOC_ID_2: &str = "33333333-4444-4555-8666-888888888888";

fn seed_synced_doc(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    local_id: &str,
    document_id: &str,
) {
    let _ = call_ok(
        host,
        state,
        "upsertContainer",
        &json!({ "id": CTR_ID, "organizationId": ORG_ID }),
    );
    let _ = call_ok(
        host,
        state,
        "saveDocument",
        &json!({
            "localId": local_id,
            "containerId": CTR_ID,
            "documentId": document_id,
            "runtimePeerSeed": "seed-pending-status",
            "text": "initial",
        }),
    );
}

fn json_pairs(status: &Value, field: &str) -> Vec<(String, String)> {
    status[field]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| {
            (
                entry["localId"].as_str().unwrap().to_owned(),
                entry["documentId"].as_str().unwrap().to_owned(),
            )
        })
        .collect()
}

fn proto_pairs(entries: &[PendingDocumentSync]) -> Vec<(String, String)> {
    entries
        .iter()
        .map(|e| (e.local_id.clone(), e.document_id.clone()))
        .collect()
}

fn assert_pending(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    expected_docs: &[(&str, &str)],
    expected_atts: &[(&str, &str)],
) {
    let status_json = call_ok(host, state, "syncStatus", &json!({}));
    let rt = state.sync.as_ref().unwrap();
    let status_proto = encode_sync_status_proto(rt, &[], None);
    let want_docs: Vec<(String, String)> = expected_docs
        .iter()
        .map(|(l, d)| ((*l).to_owned(), (*d).to_owned()))
        .collect();
    let want_atts: Vec<(String, String)> = expected_atts
        .iter()
        .map(|(l, d)| ((*l).to_owned(), (*d).to_owned()))
        .collect();
    assert_eq!(json_pairs(&status_json, "pendingDocumentSyncs"), want_docs);
    assert_eq!(proto_pairs(&status_proto.pending_document_syncs), want_docs);
    assert_eq!(
        json_pairs(&status_json, "pendingAttachmentSyncs"),
        want_atts
    );
    assert_eq!(
        proto_pairs(&status_proto.pending_attachment_syncs),
        want_atts
    );
}

#[test]
fn queued_doc_and_attachment_syncs_appear_before_step_in_json_and_proto() {
    let (host, mut state, _actor) = setup_authed_engine(true);
    seed_synced_doc(&host, &mut state, "loc-1", DOC_ID);

    // Before syncStep runs, credentials are already installed so the request
    // sits in SyncLaneScheduler (not in rt.pending_document_syncs or driver).
    let req_doc = call_ok(
        &host,
        &mut state,
        "syncRequestDocumentSync",
        &json!({ "localId": "loc-1", "documentId": DOC_ID }),
    );
    assert_eq!(
        json_pairs(&req_doc, "pendingDocumentSyncs"),
        vec![("loc-1".to_owned(), DOC_ID.to_owned())]
    );
    assert_pending(&host, &mut state, &[("loc-1", DOC_ID)], &[]);

    let req_att = call_ok(
        &host,
        &mut state,
        "syncRequestAttachmentSync",
        &json!({ "localId": "loc-1", "documentId": DOC_ID }),
    );
    assert_eq!(
        json_pairs(&req_att, "pendingAttachmentSyncs"),
        vec![("loc-1".to_owned(), DOC_ID.to_owned())]
    );
    assert_pending(
        &host,
        &mut state,
        &[("loc-1", DOC_ID)],
        &[("loc-1", DOC_ID)],
    );
}

#[test]
fn queued_sync_stays_visible_behind_inflight_and_clears_on_backoff_until_retry() {
    let (host, mut state, _actor) = setup_authed_engine(true);
    let _ = call_ok(
        &host,
        &mut state,
        "installBlobKey",
        &json!({ "blobKeyBase64": test_blob_key_b64(), "blobNamespace": "ns-pending-status" }),
    );
    seed_synced_doc(&host, &mut state, "loc-1", DOC_ID);
    seed_synced_doc(&host, &mut state, "loc-2", DOC_ID_2);

    // Queue doc-1 and start its HTTP pass, then queue doc-2 behind it plus a
    // trailing request on doc-1. In-flight doc-1 stays at the tail with no dupes.
    let _ = call_ok(
        &host,
        &mut state,
        "syncRequestDocumentSync",
        &json!({ "localId": "loc-1", "documentId": DOC_ID }),
    );
    let step1 = call_ok(&host, &mut state, "syncStep", &json!({}));
    let req1 = step1["pendingHttpRequestId"].as_u64().unwrap();
    let _ = call_ok(
        &host,
        &mut state,
        "syncRequestDocumentSync",
        &json!({ "localId": "loc-2", "documentId": DOC_ID_2 }),
    );
    let _ = call_ok(
        &host,
        &mut state,
        "syncRequestDocumentSync",
        &json!({ "localId": "loc-1", "documentId": DOC_ID }),
    );
    assert_pending(
        &host,
        &mut state,
        &[("loc-2", DOC_ID_2), ("loc-1", DOC_ID)],
        &[],
    );

    // Fail doc-1 -> doc-1 enters BackingOff (must drop out of pendingDocumentSyncs),
    // while doc-2 is admitted next into HTTP.
    let err1 = call_ok(
        &host,
        &mut state,
        "syncDeliverHttpError",
        &json!({ "requestId": req1, "message": "network drop" }),
    );
    let req2 = err1["pendingHttpRequestId"].as_u64().unwrap();
    assert_pending(&host, &mut state, &[("loc-2", DOC_ID_2)], &[]);

    // Fail doc-2 -> both lanes are now BackingOff; pendingDocumentSyncs must be empty.
    let _ = call_ok(
        &host,
        &mut state,
        "syncDeliverHttpError",
        &json!({ "requestId": req2, "message": "network drop" }),
    );
    assert_pending(&host, &mut state, &[], &[]);

    // Explicit syncRequestDocumentSync clears backoff and reports doc-1 immediately.
    let _ = call_ok(
        &host,
        &mut state,
        "syncRequestDocumentSync",
        &json!({ "localId": "loc-1", "documentId": DOC_ID }),
    );
    assert_pending(&host, &mut state, &[("loc-1", DOC_ID)], &[]);
    // Drop doc-1 so attachment sync can run cleanly next.
    let _ = call_ok(
        &host,
        &mut state,
        "deleteDocument",
        &json!({ "localId": "loc-1", "force": true }),
    );

    // Attachment sync: fail -> BackingOff clears pendingAttachmentSyncs; explicit
    // retry clears backoff and reports it again.
    let _ = call_ok(
        &host,
        &mut state,
        "syncRequestAttachmentSync",
        &json!({ "localId": "loc-2", "documentId": DOC_ID_2 }),
    );
    assert_pending(&host, &mut state, &[], &[("loc-2", DOC_ID_2)]);
    let att_step = call_ok(&host, &mut state, "syncStep", &json!({}));
    let att_req = att_step["pendingHttpRequestId"].as_u64().unwrap();
    let _ = call_ok(
        &host,
        &mut state,
        "syncDeliverHttpError",
        &json!({ "requestId": att_req, "message": "blob timeout" }),
    );
    assert_pending(&host, &mut state, &[], &[]);
    let _ = call_ok(
        &host,
        &mut state,
        "syncRequestAttachmentSync",
        &json!({ "localId": "loc-2", "documentId": DOC_ID_2 }),
    );
    assert_pending(&host, &mut state, &[], &[("loc-2", DOC_ID_2)]);
}

#[test]
fn runtime_gates_hide_queued_scheduler_lanes_when_sync_cannot_run() {
    let (host, mut state, _actor) = setup_authed_engine(true);
    seed_synced_doc(&host, &mut state, "loc-1", DOC_ID);

    // Offline must hide queued scheduler lanes so offline callers never hang.
    let _ = call_ok(
        &host,
        &mut state,
        "syncRequestDocumentSync",
        &json!({ "localId": "loc-1", "documentId": DOC_ID }),
    );
    assert_pending(&host, &mut state, &[("loc-1", DOC_ID)], &[]);
    let _ = call_ok(
        &host,
        &mut state,
        "syncSetOnline",
        &json!({ "online": false }),
    );
    assert_pending(&host, &mut state, &[], &[]);

    // Returning online makes the queued lane visible/active again.
    let back = call_ok(
        &host,
        &mut state,
        "syncSetOnline",
        &json!({ "online": true }),
    );
    assert_eq!(
        json_pairs(&back, "pendingDocumentSyncs"),
        vec![("loc-1".to_owned(), DOC_ID.to_owned())]
    );

    // Deleting an in-flight document immediately clears it from pendingDocumentSyncs.
    let _ = call_ok(
        &host,
        &mut state,
        "deleteDocument",
        &json!({ "localId": "loc-1", "force": true }),
    );
    assert_pending(&host, &mut state, &[], &[]);

    // Drain the cancelled HTTP op before checking pause / sign-in / logout gates.
    if let Some(req_id) = back["pendingHttpRequestId"].as_u64() {
        let _ = call_ok(
            &host,
            &mut state,
            "syncDeliverHttpError",
            &json!({ "requestId": req_id, "message": "cancelled" }),
        );
    }

    // Paused org: syncStep parks the lane, clearing pendingDocumentSyncs; unpausing
    // replays it into the scheduler so it becomes pending again.
    seed_synced_doc(&host, &mut state, "loc-2", DOC_ID_2);
    let _ = call_ok(
        &host,
        &mut state,
        "setOrgSyncPause",
        &json!({ "organizationId": ORG_ID, "paused": true }),
    );
    let _ = call_ok(
        &host,
        &mut state,
        "syncRequestDocumentSync",
        &json!({ "localId": "loc-2", "documentId": DOC_ID_2 }),
    );
    let _ = call_ok(&host, &mut state, "syncStep", &json!({}));
    assert_pending(&host, &mut state, &[], &[]);
    let _ = call_ok(
        &host,
        &mut state,
        "setOrgSyncPause",
        &json!({ "organizationId": ORG_ID, "paused": false }),
    );
    assert_pending(&host, &mut state, &[("loc-2", DOC_ID_2)], &[]);

    // HostSignInRequired stops automatic background sync, so queued scheduler
    // lanes must not report as pending and stall callers.
    {
        let rt = state.sync.as_mut().unwrap();
        rt.session_renewal
            .apply(SessionEvent::Refused { now_ms: 1 });
        rt.session_renewal.apply(SessionEvent::Failed {
            failure: RenewalFailure::Final,
            now_ms: 2,
        });
    }
    assert_pending(&host, &mut state, &[], &[]);

    // Logout disposes the scheduler and clears pendingDocumentSyncs.
    let _ = call_ok(
        &host,
        &mut state,
        "syncLogout",
        &json!({ "revokeSession": false }),
    );
    assert_pending(&host, &mut state, &[], &[]);
}
