//! Tests for bounded completed download history (`ListDownloadHistory`,
//! `ClearDownloadHistory`, live-sync completion recording, logout reset) and
//! `RemoteContainerMutation` `RecoverDetachedAttachments`.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::repos::attachments::{
    AttachmentBlobProjectionRecord, list_pending_attachments, upsert_attachment_blob_projection,
};
use tearleads_core::hash::sha256_bytes;
use tearleads_engine::sync::hex_lower;
use tearleads_engine::sync::step_attach::HydratedAttachmentDownload;
use tearleads_proto::engine::v1 as pb;

use crate::host_bridge::HostStoragePort;
use crate::session_state::WasmEngineState;
use crate::sync::sync_download_history::{
    CompletedDownloadHistory, CompletedDownloadItem, MAX_COMPLETED_DOWNLOADS,
    record_completed_attachment_downloads,
};
use crate::sync::tests_live_sync::{CTR_ID, DOC_ID, ORG_ID, RUNTIME_SEED, setup_authed_engine};
use crate::test_host::{
    NativeCallbackHost, clear_download_history_proto, install_blob_key_proto,
    last_remote_workflow_result, list_download_history_proto, list_slice_revisions_proto,
    parse_workflow_data_json, remote_container_mutation_proto, save_doc_proto_req,
    save_document_proto, sync_logout_with_revoke_proto, write_blob_proto,
};

fn save_synced_note(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    local_id: &str,
    text: &str,
) {
    let mut save_req = save_doc_proto_req(
        local_id,
        RUNTIME_SEED,
        Some(CTR_ID),
        Some(ORG_ID),
        Some("note"),
        Some(text),
    );
    save_req.document_id = Some(DOC_ID.to_owned());
    let _ = save_document_proto(host, state, &save_req);
}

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

    let items: Vec<&CompletedDownloadItem> = history.items_newest_first().collect();
    assert_eq!(items.len(), 2);
    assert!(matches!(
        items[0],
        CompletedDownloadItem::Container { title, .. }
            if title.as_deref() == Some("Projects Renamed")
    ));
    assert!(matches!(
        items[1],
        CompletedDownloadItem::Document { local_id, .. } if local_id == "doc-1"
    ));

    // Verify hard cap of 2,000 items drops the oldest entries.
    for idx in 0..(MAX_COMPLETED_DOWNLOADS + 25) {
        history.record(CompletedDownloadItem::Document {
            local_id: format!("cap-{idx}"),
            document_id: format!("sdoc-{idx}"),
            title: Some(format!("Doc {idx}")),
            container_id: None,
        });
    }
    let capped: Vec<&CompletedDownloadItem> = history.items_newest_first().collect();
    assert_eq!(capped.len(), MAX_COMPLETED_DOWNLOADS);
    assert!(matches!(
        capped[0],
        CompletedDownloadItem::Document { local_id, .. }
            if local_id == &format!("cap-{}", MAX_COMPLETED_DOWNLOADS + 24)
    ));
    assert!(matches!(
        capped[MAX_COMPLETED_DOWNLOADS - 1],
        CompletedDownloadItem::Document { local_id, .. } if local_id == "cap-25"
    ));

    assert!(history.clear());
    assert_eq!(history.items_newest_first().count(), 0);
    assert!(!history.clear());
}

#[test]
fn download_history_commands_roundtrip_clear_slice_and_reset_on_logout() {
    let (host, mut state, _creds) = setup_authed_engine(true);

    assert_eq!(list_download_history_proto(&host, &mut state).len(), 0);
    assert!(!clear_download_history_proto(&host, &mut state));

    // Seed a projected document so attachment completion resolves title + containerId.
    save_synced_note(&host, &mut state, "local-dl-1", "Field Notes\nBody");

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

    let listed = list_download_history_proto(&host, &mut state);
    assert_eq!(listed.len(), 1);
    let Some(pb::completed_download_item::Item::Attachment(att)) = &listed[0].item else {
        panic!("expected attachment download item, got {:?}", listed[0]);
    };
    assert_eq!(att.slot_id, "slot-a");
    assert_eq!(att.file_name, "photo.png");
    assert_eq!(att.title, "Field Notes");
    assert_eq!(att.container_id.as_deref(), Some(CTR_ID));
    assert_eq!(att.storage_key, "blob-b1");
    assert_eq!(att.blob_id.as_deref(), Some("b1"));

    // ClearDownloadHistory bumps sync-queues slice revision.
    let before_revs = list_slice_revisions_proto(&host, &mut state);
    assert!(clear_download_history_proto(&host, &mut state));
    let after_revs = list_slice_revisions_proto(&host, &mut state);
    assert_ne!(before_revs, after_revs);
    assert_eq!(list_download_history_proto(&host, &mut state).len(), 0);

    // Re-record an item and verify SyncLogout wipes download history.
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
    let _ = sync_logout_with_revoke_proto(&host, &mut state, Some(false));
    assert_eq!(list_download_history_proto(&host, &mut state).len(), 0);
}

#[test]
fn remote_container_mutation_recover_detached_attachments_recovers_local_and_enqueues_sync() {
    let (host, mut state, _creds) = setup_authed_engine(true);
    install_blob_key_proto(&host, &mut state, &[0x42_u8; 32], "ns-recover-test");

    let plaintext = b"restored from local encrypted blob store";
    let sha = hex_lower(&sha256_bytes(plaintext));
    write_blob_proto(&host, &mut state, "blob-prior-1", plaintext);
    save_synced_note(&host, &mut state, "local-rec-1", "Restored Note\nhello");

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

    let mut req = pb::RemoteContainerMutationRequest::default();
    req.set_operation(pb::RemoteContainerMutationOperation::RecoverDetachedAttachments);
    req.local_id = Some("local-rec-1".to_owned());
    req.document_id = Some(DOC_ID.to_owned());
    req.attachments = vec![pb::RemoteDetachedAttachmentTarget {
        slot_id: "slot-r1".to_owned(),
        name: "doc.txt".to_owned(),
        mime_type: Some("text/plain".to_owned()),
        byte_length: u64::try_from(plaintext.len()).unwrap(),
        content_sha256: sha.clone(),
    }];
    let status = remote_container_mutation_proto(&host, &mut state, &req);
    let wf = last_remote_workflow_result(&status);
    assert!(wf.ok);
    assert_eq!(wf.operation, "recoverDetachedAttachments");
    let data = parse_workflow_data_json(wf);
    assert_eq!(data["recovered"][0]["slotId"], "slot-r1");
    assert_eq!(data["recovered"][0]["source"], "local");
    assert_eq!(
        data["recovered"][0]["storageKey"],
        format!("blob-local-{sha}")
    );
    assert_eq!(data["unrecoveredSlotIds"], json!([]));

    let mut storage = HostStoragePort::new(&host);
    let pending = list_pending_attachments(&mut storage, "local-rec-1").unwrap();
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].slot_id, "slot-r1");
    assert_eq!(pending[0].name, "doc.txt");
}
