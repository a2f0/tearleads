//! Regression tests proving queued `DocumentSync` and `AttachmentSync` lanes
//! in `SyncLaneScheduler` are reported in `SyncStatus` (both JSON and Protobuf)
//! while runnable, and excluded when backed off, parked, offline, deleted,
//! logged out, or awaiting manual host sign-in.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_proto::engine::v1::PendingDocumentSync;

use crate::auth::session_renewal::{RenewalFailure, SessionEvent};
use crate::documents::commands_documents::auto_enqueue_document_sync;
use crate::host_bridge::HostStoragePort;
use crate::session_state::WasmEngineState;
use crate::sync::proto_sync_status::encode_sync_status_proto;
use crate::sync::tests_live_sync::{CTR_ID, DOC_ID, ORG_ID, RUNTIME_SEED, setup_authed_engine};
use crate::sync::tests_live_sync_fixtures::{LiveActor, call_ok};
use crate::test_host::NativeCallbackHost;

pub(crate) const DOC_ID_2: &str = "33333333-4444-4555-8666-888888888888";

pub(crate) struct Harness {
    pub(crate) host: NativeCallbackHost,
    pub(crate) state: WasmEngineState,
    actor: LiveActor,
}

impl Harness {
    pub(crate) fn new(install_creds: bool) -> Self {
        let (host, state, actor) = setup_authed_engine(install_creds);
        Self { host, state, actor }
    }

    fn reinstall_creds(&mut self) {
        let _ = self
            .actor
            .install_creds(&self.host, &mut self.state, RUNTIME_SEED);
    }

    fn install_blob_key(&mut self) {
        crate::test_host::install_blob_key_proto(
            &self.host,
            &mut self.state,
            &[0x42_u8; 32],
            "ns-pending-status",
        );
    }

    pub(crate) fn call(&mut self, method: &str, params: &Value) -> Value {
        call_ok(&self.host, &mut self.state, method, params)
    }

    pub(crate) fn seed(&mut self, local_id: &str, document_id: &str) {
        crate::test_host::upsert_container_proto(&self.host, &mut self.state, CTR_ID, ORG_ID, None);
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

    pub(crate) fn req_doc(
        &mut self,
        local_id: &str,
        document_id: &str,
    ) -> tearleads_proto::engine::v1::SyncStatus {
        crate::test_host::sync_request_doc_proto(
            &self.host,
            &mut self.state,
            &tearleads_proto::engine::v1::SyncRequestDocumentSyncRequest {
                local_id: local_id.to_owned(),
                document_id: document_id.to_owned(),
                if_needed: false,
            },
        )
    }

    pub(crate) fn req_att(
        &mut self,
        local_id: &str,
        document_id: &str,
    ) -> tearleads_proto::engine::v1::SyncStatus {
        crate::test_host::sync_request_attachment_proto(
            &self.host,
            &mut self.state,
            local_id,
            document_id,
        )
    }

    pub(crate) fn step(&mut self) -> Value {
        self.call("syncStep", &json!({}))
    }

    pub(crate) fn step_req(&mut self) -> u64 {
        self.step()["pendingHttpRequestId"].as_u64().unwrap()
    }

    pub(crate) fn set_online(&mut self, online: bool) -> Value {
        self.call("syncSetOnline", &json!({ "online": online }))
    }

    pub(crate) fn set_pause(&mut self, paused: bool) {
        crate::test_host::set_org_sync_pause_proto(&self.host, &mut self.state, ORG_ID, paused);
    }

    fn delete(&mut self, local_id: &str) {
        let _ = crate::test_host::delete_document_proto(
            &self.host,
            &mut self.state,
            local_id,
            true,
            false,
        );
    }

    pub(crate) fn fail_http(&mut self, request_id: u64, message: &str) -> Value {
        self.call(
            "syncDeliverHttpError",
            &json!({ "requestId": request_id, "message": message }),
        )
    }

    pub(crate) fn assert_pending(
        &mut self,
        expected_docs: &[(&str, &str)],
        expected_atts: &[(&str, &str)],
    ) {
        let status_rpc = crate::test_host::sync_status_proto(&self.host, &mut self.state);
        let status_proto = encode_sync_status_proto(self.state.sync.as_ref().unwrap(), &[], None);
        let want_docs = to_owned_pairs(expected_docs);
        let want_atts = to_owned_pairs(expected_atts);
        assert_eq!(proto_pairs(&status_rpc.pending_document_syncs), want_docs);
        assert_eq!(proto_pairs(&status_proto.pending_document_syncs), want_docs);
        assert_eq!(proto_pairs(&status_rpc.pending_attachment_syncs), want_atts);
        assert_eq!(
            proto_pairs(&status_proto.pending_attachment_syncs),
            want_atts
        );
    }
}

pub(crate) fn has_lane_error(status: &Value, key: &str) -> bool {
    status["lastLaneErrors"]
        .as_object()
        .unwrap()
        .contains_key(key)
}

fn to_owned_pairs(pairs: &[(&str, &str)]) -> Vec<(String, String)> {
    pairs
        .iter()
        .map(|(l, d)| ((*l).to_owned(), (*d).to_owned()))
        .collect()
}

pub(crate) fn json_pairs(status: &Value, field: &str) -> Vec<(String, String)> {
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
        proto_pairs(&req_doc.pending_document_syncs),
        to_owned_pairs(&[("loc-1", DOC_ID)])
    );
    h.assert_pending(&[("loc-1", DOC_ID)], &[]);

    let req_att = h.req_att("loc-1", DOC_ID);
    assert_eq!(
        proto_pairs(&req_att.pending_attachment_syncs),
        to_owned_pairs(&[("loc-1", DOC_ID)])
    );
    h.assert_pending(&[("loc-1", DOC_ID)], &[("loc-1", DOC_ID)]);

    // Re-installing credentials cancels the in-flight HTTP op and re-requests
    // the lane ((Running, Queued) with in_flight == None); both doc and
    // attachment syncs must stay visible until the cancelled HTTP settles.
    h.install_blob_key();
    let doc_req = h.step_req();
    h.reinstall_creds();
    h.assert_pending(&[("loc-1", DOC_ID)], &[("loc-1", DOC_ID)]);
    let restarted = h.fail_http(doc_req, "swapped")["pendingHttpRequestId"]
        .as_u64()
        .unwrap();
    let att_req = h.fail_http(restarted, "back off doc")["pendingHttpRequestId"]
        .as_u64()
        .unwrap();
    h.assert_pending(&[], &[("loc-1", DOC_ID)]);
    h.reinstall_creds();
    h.assert_pending(&[], &[("loc-1", DOC_ID)]);
    let _ = h.fail_http(att_req, "swapped att");
}

#[test]
fn queued_sync_stays_visible_behind_inflight_and_clears_on_backoff_until_retry() {
    let mut h = Harness::new(true);
    h.install_blob_key();
    h.seed("loc-1", DOC_ID);
    h.seed("loc-2", DOC_ID_2);

    // Queue doc-1 and start its HTTP pass, then queue doc-2 behind it plus a
    // trailing request on doc-1. In-flight doc-1 stays at the tail with no dupes.
    let _ = h.req_doc("loc-1", DOC_ID);
    let req1 = h.step_req();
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
    let att_req = h.step_req();
    let _ = h.fail_http(att_req, "blob timeout");
    h.assert_pending(&[], &[]);
    let _ = h.req_att("loc-2", DOC_ID_2);
    h.assert_pending(&[], &[("loc-2", DOC_ID_2)]);

    // Fresh local attachment mutation also clears blob backoff so the newly
    // attached file becomes visible in pendingAttachmentSyncs immediately.
    let att_req2 = h.step_req();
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
    let _ = crate::test_host::sync_logout_with_revoke_proto(&h.host, &mut h.state, Some(false));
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
