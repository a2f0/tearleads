//! Regression tests proving remote purge commits and `clearRemoteSyncState`
//! drop stale queued, backed-off, parked, and in-flight document/attachment
//! sync lanes while preserving unrelated orgs and contradicted deletions.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, DocumentPurgeCheckpoint, advance_access_manifest_checkpoint,
    record_document_purge_checkpoint,
};
use tearleads_client::repos::documents::{DocumentSyncFailure, set_document_sync_failure};

use crate::containers::commands_container_delete_purge::on_remote_container_delete_purge_committed;
use crate::host_bridge::HostStoragePort;
use crate::sync::intents::tests_pending_sync_status::{DOC_ID_2, Harness, proto_pairs};
use crate::sync::tests_live_sync::{DOC_ID, ORG_ID};
use crate::test_host::{NativeCallbackHost, clear_remote_sync_state_proto};

const DOC_ID_3: &str = "33333333-4444-4555-8666-999999999999";
const DOC_ID_4: &str = "33333333-4444-4555-8666-aaaaaaaaaaaa";
const DOC_ID_5: &str = "33333333-4444-4555-8666-bbbbbbbbbbbb";
const DOC_ID_6: &str = "33333333-4444-4555-8666-cccccccccccc";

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
    while let Some(req_id) = step_status.pending_http_request_id {
        step_status = h.fail_http(req_id, "transient fail");
    }
    assert!(
        step_status
            .last_lane_errors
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
    let after = crate::test_host::sync_status_proto(&h.host, &mut h.state);
    assert!(
        !after
            .last_lane_errors
            .contains_key(&format!("doc:{DOC_ID_4}"))
    );
}

#[test]
fn clear_remote_sync_state_drops_stale_queued_and_inflight_document_lanes() {
    let mut h = Harness::new(true);
    h.seed("loc-reset", DOC_ID);
    // Record a real prior failure on loc-reset so offline settlement exercises
    // settle_lane error clearing (not an already-empty map).
    let _ = h.req_doc("loc-reset", DOC_ID);
    let fail_id = h.step_req();
    let failed = h.fail_http(fail_id, "transient error");
    assert!(
        failed
            .last_lane_errors
            .contains_key(&format!("doc:{DOC_ID}"))
    );

    let _ = h.req_doc("loc-reset", DOC_ID);
    let req_id = h.step_req();
    h.seed("loc-reset-2", DOC_ID_2);
    let _ = h.req_doc("loc-reset", DOC_ID);
    let _ = h.req_doc("loc-reset-2", DOC_ID_2);
    let _ = h.req_att("loc-reset-2", DOC_ID_2);
    h.assert_pending(
        &[("loc-reset-2", DOC_ID_2), ("loc-reset", DOC_ID)],
        &[("loc-reset-2", DOC_ID_2)],
    );

    let _ = clear_remote_sync_state_proto(&h.host, &mut h.state, ORG_ID, None, None).unwrap();
    h.assert_pending(&[], &[]);
    let after_reset = crate::test_host::sync_status_proto(&h.host, &mut h.state);
    assert!(
        after_reset
            .last_lane_errors
            .contains_key(&format!("doc:{DOC_ID}"))
    );

    // Going offline and back online before HTTP settles must NOT resurrect the cancelled op
    // and must clear the prior lane error on the cancelled lane.
    let _ = h.set_online(false);
    let back = h.set_online(true);
    assert_eq!(
        proto_pairs(&back.pending_document_syncs),
        Vec::<(String, String)>::new()
    );
    assert!(back.last_lane_errors.is_empty());
    h.assert_pending(&[], &[]);
    if let Some(ws_req) = back.pending_http_request_id {
        let _ = h.fail_http(ws_req, "ws ticket skipped");
    }
    let _ = h.fail_http(req_id, "late after reset");
    h.assert_pending(&[], &[]);

    // Multi-org: an unrelated org's in-flight unhydrated MetadataDocumentSync
    // is preserved across clearRemoteSyncState on ORG_ID.
    let other_ctr = tearleads_proto::engine::v1::UpsertContainerRequest {
        id: "ctr-other".to_owned(),
        organization_id: "org-other".to_owned(),
        metadata_document_id: Some(DOC_ID_3.to_owned()),
        ..Default::default()
    };
    crate::test_host::upsert_container_req_proto(&h.host, &mut h.state, &other_ctr);
    h.state
        .sync
        .as_mut()
        .unwrap()
        .request_metadata_document_sync("ctr-other".to_owned(), DOC_ID_3.to_owned());
    let _ = h.step();
    h.assert_pending(&[("ctr-other", DOC_ID_3)], &[]);
    let _ = clear_remote_sync_state_proto(&h.host, &mut h.state, ORG_ID, None, None).unwrap();
    h.assert_pending(&[("ctr-other", DOC_ID_3)], &[]);
}
