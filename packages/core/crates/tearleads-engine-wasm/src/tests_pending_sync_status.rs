//! Regression tests proving queued `DocumentSync` and `AttachmentSync` lanes
//! in `SyncLaneScheduler` are reported in `SyncStatus` (both JSON and Protobuf)
//! while runnable, and excluded when backed off, parked, offline, deleted,
//! logged out, or awaiting manual host sign-in.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, DocumentPurgeCheckpoint, advance_access_manifest_checkpoint,
    record_document_purge_checkpoint,
};
use tearleads_client::repos::documents::{DocumentSyncFailure, set_document_sync_failure};
use tearleads_proto::engine::v1::PendingDocumentSync;

use crate::commands_container_delete_purge::on_remote_container_delete_purge_committed;
use crate::commands_documents::auto_enqueue_document_sync;
use crate::host_bridge::HostStoragePort;
use crate::proto_sync_status::encode_sync_status_proto;
use crate::session_renewal::{RenewalFailure, SessionEvent};
use crate::session_state::WasmEngineState;
use crate::test_host::NativeCallbackHost;
use crate::tests::test_blob_key_b64;
use crate::tests_live_sync::{CTR_ID, DOC_ID, ORG_ID, setup_authed_engine};
use crate::tests_live_sync_fixtures::call_ok;

const DOC_ID_2: &str = "33333333-4444-4555-8666-888888888888";
const DOC_ID_3: &str = "33333333-4444-4555-8666-999999999999";
const DOC_ID_4: &str = "33333333-4444-4555-8666-aaaaaaaaaaaa";
const DOC_ID_5: &str = "33333333-4444-4555-8666-bbbbbbbbbbbb";
const DOC_ID_6: &str = "33333333-4444-4555-8666-cccccccccccc";

struct Harness {
    host: NativeCallbackHost,
    state: WasmEngineState,
}

impl Harness {
    fn new(install_creds: bool) -> Self {
        let (host, state, _actor) = setup_authed_engine(install_creds);
        Self { host, state }
    }

    fn call(&mut self, method: &str, params: &Value) -> Value {
        call_ok(&self.host, &mut self.state, method, params)
    }

    fn seed(&mut self, local_id: &str, document_id: &str) {
        let _ = self.call(
            "upsertContainer",
            &json!({ "id": CTR_ID, "organizationId": ORG_ID }),
        );
        let _ = self.call(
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

    fn req_doc(&mut self, local_id: &str, document_id: &str) -> Value {
        self.call(
            "syncRequestDocumentSync",
            &json!({ "localId": local_id, "documentId": document_id }),
        )
    }

    fn req_att(&mut self, local_id: &str, document_id: &str) -> Value {
        self.call(
            "syncRequestAttachmentSync",
            &json!({ "localId": local_id, "documentId": document_id }),
        )
    }

    fn step(&mut self) -> Value {
        self.call("syncStep", &json!({}))
    }

    fn set_online(&mut self, online: bool) -> Value {
        self.call("syncSetOnline", &json!({ "online": online }))
    }

    fn set_pause(&mut self, paused: bool) {
        let _ = self.call(
            "setOrgSyncPause",
            &json!({ "organizationId": ORG_ID, "paused": paused }),
        );
    }

    fn delete(&mut self, local_id: &str) {
        let _ = self.call(
            "deleteDocument",
            &json!({ "localId": local_id, "force": true }),
        );
    }

    fn fail_http(&mut self, request_id: u64, message: &str) -> Value {
        self.call(
            "syncDeliverHttpError",
            &json!({ "requestId": request_id, "message": message }),
        )
    }

    fn assert_pending(&mut self, expected_docs: &[(&str, &str)], expected_atts: &[(&str, &str)]) {
        let status_json = self.call("syncStatus", &json!({}));
        let status_proto = encode_sync_status_proto(self.state.sync.as_ref().unwrap(), &[], None);
        let want_docs = to_owned_pairs(expected_docs);
        let want_atts = to_owned_pairs(expected_atts);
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
}

fn to_owned_pairs(pairs: &[(&str, &str)]) -> Vec<(String, String)> {
    pairs
        .iter()
        .map(|(l, d)| ((*l).to_owned(), (*d).to_owned()))
        .collect()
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

#[test]
fn queued_doc_and_attachment_syncs_appear_before_step_in_json_and_proto() {
    let mut h = Harness::new(true);
    h.seed("loc-1", DOC_ID);

    // Before syncStep runs, credentials are already installed so the request
    // sits in SyncLaneScheduler (not in rt.pending_document_syncs or driver).
    let req_doc = h.req_doc("loc-1", DOC_ID);
    assert_eq!(
        json_pairs(&req_doc, "pendingDocumentSyncs"),
        to_owned_pairs(&[("loc-1", DOC_ID)])
    );
    h.assert_pending(&[("loc-1", DOC_ID)], &[]);

    let req_att = h.req_att("loc-1", DOC_ID);
    assert_eq!(
        json_pairs(&req_att, "pendingAttachmentSyncs"),
        to_owned_pairs(&[("loc-1", DOC_ID)])
    );
    h.assert_pending(&[("loc-1", DOC_ID)], &[("loc-1", DOC_ID)]);
}

#[test]
fn queued_sync_stays_visible_behind_inflight_and_clears_on_backoff_until_retry() {
    let mut h = Harness::new(true);
    let _ = h.call(
        "installBlobKey",
        &json!({ "blobKeyBase64": test_blob_key_b64(), "blobNamespace": "ns-pending-status" }),
    );
    h.seed("loc-1", DOC_ID);
    h.seed("loc-2", DOC_ID_2);

    // Queue doc-1 and start its HTTP pass, then queue doc-2 behind it plus a
    // trailing request on doc-1. In-flight doc-1 stays at the tail with no dupes.
    let _ = h.req_doc("loc-1", DOC_ID);
    let req1 = h.step()["pendingHttpRequestId"].as_u64().unwrap();
    let _ = h.req_doc("loc-2", DOC_ID_2);
    let _ = h.req_doc("loc-1", DOC_ID);
    h.assert_pending(&[("loc-2", DOC_ID_2), ("loc-1", DOC_ID)], &[]);

    // Fail doc-1 -> BackingOff drops it while doc-2 starts running.
    let req2 = h.fail_http(req1, "network drop")["pendingHttpRequestId"]
        .as_u64()
        .unwrap();
    h.assert_pending(&[("loc-2", DOC_ID_2)], &[]);

    // Fail doc-2 -> both lanes are BackingOff; pendingDocumentSyncs must be empty.
    let _ = h.fail_http(req2, "network drop");
    h.assert_pending(&[], &[]);

    // Explicit syncRequestDocumentSync clears backoff and reports doc-1 immediately.
    let _ = h.req_doc("loc-1", DOC_ID);
    h.assert_pending(&[("loc-1", DOC_ID)], &[]);
    h.delete("loc-1");

    // Attachment sync: fail -> BackingOff clears pendingAttachmentSyncs; explicit
    // retry clears backoff and reports it again.
    let _ = h.req_att("loc-2", DOC_ID_2);
    h.assert_pending(&[], &[("loc-2", DOC_ID_2)]);
    let att_req = h.step()["pendingHttpRequestId"].as_u64().unwrap();
    let _ = h.fail_http(att_req, "blob timeout");
    h.assert_pending(&[], &[]);
    let _ = h.req_att("loc-2", DOC_ID_2);
    h.assert_pending(&[], &[("loc-2", DOC_ID_2)]);

    // Fresh local attachment mutation also clears blob backoff so the newly
    // attached file becomes visible in pendingAttachmentSyncs immediately.
    let att_req2 = h.step()["pendingHttpRequestId"].as_u64().unwrap();
    let _ = h.fail_http(att_req2, "blob timeout 2");
    h.assert_pending(&[], &[]);
    {
        let mut storage = HostStoragePort::new(&h.host);
        auto_enqueue_document_sync(
            &mut h.state,
            &mut storage,
            "loc-2",
            Some(DOC_ID_2),
            &[],
            true,
        );
    }
    h.assert_pending(&[("loc-2", DOC_ID_2)], &[("loc-2", DOC_ID_2)]);
}

#[test]
fn runtime_gates_hide_queued_scheduler_lanes_when_sync_cannot_run() {
    let mut h = Harness::new(true);
    h.seed("loc-1", DOC_ID);

    // Offline must hide queued scheduler lanes so offline callers never hang.
    let _ = h.req_doc("loc-1", DOC_ID);
    h.assert_pending(&[("loc-1", DOC_ID)], &[]);
    let _ = h.set_online(false);
    h.assert_pending(&[], &[]);

    // Returning online makes the queued lane visible/active again.
    let back = h.set_online(true);
    assert_eq!(
        json_pairs(&back, "pendingDocumentSyncs"),
        to_owned_pairs(&[("loc-1", DOC_ID)])
    );

    // Deleting an in-flight document with a trailing request immediately clears
    // it from pendingDocumentSyncs and never resurrects it when the op settles.
    let _ = h.req_doc("loc-1", DOC_ID);
    h.delete("loc-1");
    h.assert_pending(&[], &[]);
    if let Some(req_id) = back["pendingHttpRequestId"].as_u64() {
        let settled = h.fail_http(req_id, "cancelled");
        assert!(settled["pendingHttpRequestId"].is_null());
    }
    h.assert_pending(&[], &[]);

    // Paused org: syncStep parks the lane, clearing pendingDocumentSyncs; unpausing
    // replays it into the scheduler so it becomes pending again.
    h.seed("loc-2", DOC_ID_2);
    h.set_pause(true);
    let _ = h.req_doc("loc-2", DOC_ID_2);
    let _ = h.step();
    h.assert_pending(&[], &[]);
    h.set_pause(false);
    h.assert_pending(&[("loc-2", DOC_ID_2)], &[]);

    // HostSignInRequired stops automatic background sync, so queued lanes must
    // not report as pending and stall callers.
    {
        let rt = h.state.sync.as_mut().unwrap();
        rt.session_renewal
            .apply(SessionEvent::Refused { now_ms: 1 });
        rt.session_renewal.apply(SessionEvent::Failed {
            failure: RenewalFailure::Final,
            now_ms: 2,
        });
    }
    h.assert_pending(&[], &[]);

    // Logout disposes the scheduler and clears pendingDocumentSyncs.
    let _ = h.call("syncLogout", &json!({ "revokeSession": false }));
    h.assert_pending(&[], &[]);
}

#[test]
fn pre_credentials_buffered_syncs_follow_online_gate_symmetrically() {
    let mut h = Harness::new(false);
    h.seed("loc-buf", DOC_ID);
    let _ = h.req_doc("loc-buf", DOC_ID);
    let _ = h.step();
    h.assert_pending(&[("loc-buf", DOC_ID)], &[]);
    let _ = h.set_online(false);
    h.assert_pending(&[], &[]);
    let _ = h.set_online(true);
    h.assert_pending(&[("loc-buf", DOC_ID)], &[]);
}

fn mark_remotely_purged(
    storage: &mut HostStoragePort<'_, NativeCallbackHost>,
    local_id: &str,
    document_id: &str,
    organization_id: &str,
) {
    record_document_purge_checkpoint(
        storage,
        &DocumentPurgeCheckpoint {
            document_id: document_id.to_owned(),
            organization_id: organization_id.to_owned(),
            document_manifest_hash: "a".repeat(64),
            purge_event_hash: "b".repeat(64),
            updated_at: "2026-12-21T00:00:00Z".to_owned(),
        },
    )
    .unwrap();
    set_document_sync_failure(
        storage,
        "documents",
        local_id,
        &DocumentSyncFailure::RemotelyPurged {
            message: "purged".to_owned(),
            attempted_at: "2026-12-21T00:00:00Z".to_owned(),
        },
        "2026-12-21T00:00:00Z",
    )
    .unwrap();
}

#[test]
fn remote_purge_commit_drops_queued_lanes_for_single_and_tree_purges() {
    let mut h = Harness::new(true);
    h.seed("loc-1", DOC_ID);
    h.seed("loc-2", DOC_ID_2);
    let _ = h.req_doc("loc-1", DOC_ID);
    let _ = h.req_att("loc-1", DOC_ID);
    let _ = h.req_doc("loc-2", DOC_ID_2);
    h.assert_pending(
        &[("loc-1", DOC_ID), ("loc-2", DOC_ID_2)],
        &[("loc-1", DOC_ID)],
    );

    // Single-document PurgeDocument commit tears down local rows and drops queued lanes.
    {
        let mut storage = HostStoragePort::new(&h.host);
        tearleads_client::repos::documents::delete_document_local_records(
            &mut storage,
            "documents",
            "loc-1",
        )
        .unwrap();
    }
    on_remote_container_delete_purge_committed(
        &h.host,
        h.state.sync.as_mut().unwrap(),
        Some("loc-1"),
        &json!({ "mode": "remote", "documentId": DOC_ID }),
    );
    h.assert_pending(&[("loc-2", DOC_ID_2)], &[]);

    // Tree purge drops RemotelyPurged lanes (queued, backed off + lane error,
    // and parked behind a paused org) while preserving unpurged siblings and
    // unrelated contradicted-deletion check lanes.
    for (lid, did) in [
        ("loc-3", DOC_ID_3),
        ("loc-4", DOC_ID_4),
        ("loc-5", DOC_ID_5),
        ("loc-6", DOC_ID_6),
    ] {
        h.seed(lid, did);
    }
    let _ = h.req_att("loc-2", DOC_ID_2);
    let _ = h.req_doc("loc-4", DOC_ID_4);
    let mut step_status = h.step();
    while let Some(req_id) = step_status["pendingHttpRequestId"].as_u64() {
        step_status = h.fail_http(req_id, "transient fail");
    }
    assert!(
        step_status["lastLaneErrors"]
            .as_object()
            .unwrap()
            .contains_key(&format!("doc:{DOC_ID_4}"))
    );
    h.set_pause(true);
    let _ = h.req_doc("loc-5", DOC_ID_5);
    let _ = h.step();
    h.set_pause(false);
    h.assert_pending(&[("loc-5", DOC_ID_5)], &[]);
    h.set_pause(true);
    let _ = h.step();
    for (lid, did) in [
        ("loc-2", DOC_ID_2),
        ("loc-3", DOC_ID_3),
        ("loc-6", DOC_ID_6),
    ] {
        let _ = h.req_doc(lid, did);
    }
    {
        let mut storage = HostStoragePort::new(&h.host);
        for (lid, did) in [
            ("loc-2", DOC_ID_2),
            ("loc-4", DOC_ID_4),
            ("loc-5", DOC_ID_5),
        ] {
            mark_remotely_purged(&mut storage, lid, did, ORG_ID);
        }
        advance_access_manifest_checkpoint(
            &mut storage,
            &AccessManifestCheckpoint {
                object_kind: "document".to_owned(),
                organization_id: ORG_ID.to_owned(),
                object_id: DOC_ID_6.to_owned(),
                epoch: 1,
                manifest_hash: "c".repeat(64),
                updated_at: "2026-12-21T00:00:00Z".to_owned(),
            },
        )
        .unwrap();
        mark_remotely_purged(&mut storage, "loc-6", DOC_ID_6, "org-foreign-contradicted");
    }
    on_remote_container_delete_purge_committed(
        &h.host,
        h.state.sync.as_mut().unwrap(),
        None,
        &json!({ "mode": "remote", "purgedDocumentCount": 3, "deletedContainerIds": [] }),
    );
    h.set_pause(false);
    h.assert_pending(&[("loc-3", DOC_ID_3), ("loc-6", DOC_ID_6)], &[]);
    let after = h.call("syncStatus", &json!({}));
    assert!(
        !after["lastLaneErrors"]
            .as_object()
            .unwrap()
            .contains_key(&format!("doc:{DOC_ID_4}"))
    );
}

#[test]
fn clear_remote_sync_state_drops_stale_queued_and_inflight_document_lanes() {
    let mut h = Harness::new(true);
    h.seed("loc-reset", DOC_ID);
    h.seed("loc-reset-2", DOC_ID_2);
    let _ = h.req_doc("loc-reset", DOC_ID);
    let req_id = h.step()["pendingHttpRequestId"].as_u64().unwrap();
    let _ = h.req_doc("loc-reset", DOC_ID);
    let _ = h.req_doc("loc-reset-2", DOC_ID_2);
    let _ = h.req_att("loc-reset-2", DOC_ID_2);
    h.assert_pending(
        &[("loc-reset-2", DOC_ID_2), ("loc-reset", DOC_ID)],
        &[("loc-reset-2", DOC_ID_2)],
    );

    let _ = h.call("clearRemoteSyncState", &json!({ "organizationId": ORG_ID }));
    h.assert_pending(&[], &[]);

    // Going offline and back online before HTTP settles must NOT resurrect the cancelled op
    // and clears any prior lane error on the cancelled lane.
    let _ = h.set_online(false);
    let back = h.set_online(true);
    assert_eq!(
        json_pairs(&back, "pendingDocumentSyncs"),
        Vec::<(String, String)>::new()
    );
    assert!(back["lastLaneErrors"].as_object().unwrap().is_empty());
    h.assert_pending(&[], &[]);
    if let Some(ws_req) = back["pendingHttpRequestId"].as_u64() {
        let _ = h.fail_http(ws_req, "ws ticket skipped");
    }
    let _ = h.fail_http(req_id, "late after reset");
    h.assert_pending(&[], &[]);

    // Multi-org: an unrelated org's in-flight unhydrated MetadataDocumentSync
    // is preserved across clearRemoteSyncState on ORG_ID.
    let _ = h.call(
        "upsertContainer",
        &json!({
            "id": "ctr-other",
            "organizationId": "org-other",
            "metadataDocumentId": DOC_ID_3,
        }),
    );
    h.state
        .sync
        .as_mut()
        .unwrap()
        .request_metadata_document_sync("ctr-other".to_owned(), DOC_ID_3.to_owned());
    let _ = h.step();
    h.assert_pending(&[("ctr-other", DOC_ID_3)], &[]);
    let _ = h.call("clearRemoteSyncState", &json!({ "organizationId": ORG_ID }));
    h.assert_pending(&[("ctr-other", DOC_ID_3)], &[]);
}
