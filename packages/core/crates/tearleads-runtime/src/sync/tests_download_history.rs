//! Tests for bounded completed download history (`listDownloadHistory`,
//! `clearDownloadHistory`, live-sync completion recording, logout reset) and
//! `remoteContainerMutation` `operation: "recoverDetachedAttachments"`.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::repos::attachments::{
    AttachmentBlobProjectionRecord, list_pending_attachments, upsert_attachment_blob_projection,
};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_engine::sync::hex_lower;
use tearleads_engine::sync::step_attach::HydratedAttachmentDownload;

use crate::host_bridge::HostStoragePort;
use crate::sync::sync_download_history::{
    CompletedDownloadHistory, CompletedDownloadItem, MAX_COMPLETED_DOWNLOADS,
    record_completed_attachment_downloads,
};
use crate::sync::tests_live_sync::{CTR_ID, DOC_ID, ORG_ID, RUNTIME_SEED, setup_authed_engine};
use crate::sync::tests_live_sync_fixtures::call_ok;
use crate::tests::test_blob_key_b64;

#[test]
fn download_history_deduplicates_orders_newest_first_and_enforces_2000_cap() {
    let mut history = CompletedDownloadHistory::default();
    assert!(!history.clear());

    history.record(CompletedDownloadItem::Container {
        local_id: "ctr-1".to_owned(),
        document_id: "meta-1".to_owned(),
        title: Some("Projects".to_owned()),
    });
    history.record(CompletedDownloadItem::Document {
        local_id: "doc-1".to_owned(),
        document_id: "sdoc-1".to_owned(),
        title: Some("Alpha".to_owned()),
        container_id: Some("ctr-1".to_owned()),
    });
    // Repeat moves ctr-1 to the front (newest) with updated title.
    history.record(CompletedDownloadItem::Container {
        local_id: "ctr-1".to_owned(),
        document_id: "meta-1".to_owned(),
        title: Some("Projects Renamed".to_owned()),
    });

    let encoded = history.encode_newest_first();
    assert_eq!(encoded.len(), 2);
    assert_eq!(encoded[0]["objectKind"], "container");
    assert_eq!(encoded[0]["title"], "Projects Renamed");
    assert_eq!(encoded[1]["objectKind"], "document");
    assert_eq!(encoded[1]["localId"], "doc-1");

    // Verify hard cap of 2,000 items drops the oldest entries.
    for idx in 0..(MAX_COMPLETED_DOWNLOADS + 25) {
        history.record(CompletedDownloadItem::Document {
            local_id: format!("cap-{idx}"),
            document_id: format!("sdoc-{idx}"),
            title: Some(format!("Doc {idx}")),
            container_id: None,
        });
    }
    let capped = history.encode_newest_first();
    assert_eq!(capped.len(), MAX_COMPLETED_DOWNLOADS);
    assert_eq!(
        capped[0]["localId"],
        format!("cap-{}", MAX_COMPLETED_DOWNLOADS + 24)
    );
    assert_eq!(capped[MAX_COMPLETED_DOWNLOADS - 1]["localId"], "cap-25");

    assert!(history.clear());
    assert_eq!(
        history.encode_newest_first(),
        Vec::<serde_json::Value>::new()
    );
    assert!(!history.clear());
}

#[test]
fn download_history_commands_roundtrip_clear_slice_and_reset_on_logout() {
    let (host, mut state, _creds) = setup_authed_engine(true);

    let empty = call_ok(&host, &mut state, "listDownloadHistory", &json!({}));
    assert_eq!(empty["items"], json!([]));
    let clear_noop = call_ok(&host, &mut state, "clearDownloadHistory", &json!({}));
    assert_eq!(clear_noop["cleared"], json!(false));

    // Seed a projected document so attachment completion resolves title + containerId.
    let _ = call_ok(
        &host,
        &mut state,
        "saveDocument",
        &json!({
            "appKind": "documents",
            "localId": "local-dl-1",
            "documentId": DOC_ID,
            "containerId": CTR_ID,
            "organizationId": ORG_ID,
            "documentKind": "note",
            "text": "Field Notes\nBody",
            "runtimePeerSeed": RUNTIME_SEED,
        }),
    );

    {
        let mut storage = HostStoragePort::new(&host);
        let sync = state.sync.as_mut().unwrap();
        record_completed_attachment_downloads(
            &mut sync.download_history,
            &mut storage,
            "local-dl-1",
            DOC_ID,
            vec![HydratedAttachmentDownload {
                slot_id: "slot-a".to_owned(),
                file_name: "photo.png".to_owned(),
                storage_key: "blob-b1".to_owned(),
                blob_id: "b1".to_owned(),
            }],
        );
    }

    let listed = call_ok(&host, &mut state, "listDownloadHistory", &json!({}));
    assert_eq!(listed["items"].as_array().unwrap().len(), 1);
    assert_eq!(listed["items"][0]["objectKind"], "attachment");
    assert_eq!(listed["items"][0]["slotId"], "slot-a");
    assert_eq!(listed["items"][0]["fileName"], "photo.png");
    assert_eq!(listed["items"][0]["title"], "Field Notes");
    assert_eq!(listed["items"][0]["containerId"], CTR_ID);
    assert_eq!(listed["items"][0]["storageKey"], "blob-b1");
    assert_eq!(listed["items"][0]["blobId"], "b1");

    // clearDownloadHistory bumps sync-queues slice revision.
    let before_revs = call_ok(&host, &mut state, "listSliceRevisions", &json!({}));
    let cleared = call_ok(&host, &mut state, "clearDownloadHistory", &json!({}));
    assert_eq!(cleared["cleared"], json!(true));
    let after_revs = call_ok(&host, &mut state, "listSliceRevisions", &json!({}));
    assert_ne!(before_revs, after_revs);
    assert_eq!(
        call_ok(&host, &mut state, "listDownloadHistory", &json!({}))["items"],
        json!([])
    );

    // Re-record an item and verify syncLogout wipes download history.
    state
        .sync
        .as_mut()
        .unwrap()
        .download_history
        .record(CompletedDownloadItem::Container {
            local_id: CTR_ID.to_owned(),
            document_id: "meta-doc".to_owned(),
            title: Some("Root".to_owned()),
        });
    let _ = call_ok(
        &host,
        &mut state,
        "syncLogout",
        &json!({ "revokeSession": false }),
    );
    assert_eq!(
        call_ok(&host, &mut state, "listDownloadHistory", &json!({}))["items"],
        json!([])
    );
}

#[test]
fn remote_container_mutation_recover_detached_attachments_recovers_local_and_enqueues_sync() {
    let (host, mut state, _creds) = setup_authed_engine(true);
    let _ = call_ok(
        &host,
        &mut state,
        "installBlobKey",
        &json!({
            "blobKeyBase64": test_blob_key_b64(),
            "blobNamespace": "ns-recover-test"
        }),
    );

    let plaintext = b"restored from local encrypted blob store";
    let sha = hex_lower(&sha256_bytes(plaintext));
    let _ = call_ok(
        &host,
        &mut state,
        "writeBlob",
        &json!({
            "storageKey": "blob-prior-1",
            "dataBase64": encode_canonical_base64(plaintext)
        }),
    );
    let _ = call_ok(
        &host,
        &mut state,
        "saveDocument",
        &json!({
            "appKind": "documents",
            "localId": "local-rec-1",
            "documentId": DOC_ID,
            "containerId": CTR_ID,
            "organizationId": ORG_ID,
            "documentKind": "note",
            "title": "Restored Note",
            "text": "hello",
            "runtimePeerSeed": RUNTIME_SEED,
        }),
    );
    {
        let mut storage = HostStoragePort::new(&host);
        upsert_attachment_blob_projection(
            &mut storage,
            &AttachmentBlobProjectionRecord {
                local_id: "local-rec-1".to_owned(),
                slot_id: "slot-r1".to_owned(),
                blob_id: Some("prior-1".to_owned()),
                storage_key: "blob-prior-1".to_owned(),
                mime_type: Some("text/plain".to_owned()),
                byte_length: i64::try_from(plaintext.len()).unwrap(),
                content_sha256: sha.clone(),
                updated_at: "2026-04-07T00:00:00.000Z".to_owned(),
                detached_at: Some("2026-04-07T00:00:01.000Z".to_owned()),
            },
        )
        .unwrap();
    }

    let res = call_ok(
        &host,
        &mut state,
        "remoteContainerMutation",
        &json!({
            "operation": "recoverDetachedAttachments",
            "localId": "local-rec-1",
            "documentId": DOC_ID,
            "attachments": [{
                "slotId": "slot-r1",
                "name": "doc.txt",
                "mimeType": "text/plain",
                "byteLength": plaintext.len(),
                "contentSha256": sha,
            }]
        }),
    );
    let wf = &res["lastWorkflowResult"];
    assert_eq!(wf["ok"], json!(true));
    assert_eq!(wf["operation"], "recoverDetachedAttachments");
    assert_eq!(wf["data"]["recovered"][0]["slotId"], "slot-r1");
    assert_eq!(wf["data"]["recovered"][0]["source"], "local");
    assert_eq!(
        wf["data"]["recovered"][0]["storageKey"],
        format!("blob-local-{sha}")
    );
    assert_eq!(wf["data"]["unrecoveredSlotIds"], json!([]));

    let mut storage = HostStoragePort::new(&host);
    let pending = list_pending_attachments(&mut storage, "local-rec-1").unwrap();
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].slot_id, "slot-r1");
    assert_eq!(pending[0].name, "doc.txt");
}
