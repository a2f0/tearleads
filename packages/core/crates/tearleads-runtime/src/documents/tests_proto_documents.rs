//! End-to-end Rust tests for stateful `EngineDocumentService` Protobuf RPCs:
//! `SaveDocument`, `ReadDocument`, `DeleteDocument`, `ListDocuments`,
//! `ListDocumentContainerLinks`, `ListDocumentHistory`, `PurgeDocument`, `RelinkDocument`,
//! `RestoreDocumentContent`, `RunIndexBackfillBatch`, and `InspectDocumentBlame`.

use std::collections::HashMap;

use serde_json::json;
use tearleads_client::ports::{BulkCryptoPort as _, SqlQuery, StoragePort as _};
use tearleads_client::repos::documents::replace_document_container_links;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::crdt::document_shape::DocumentRow;
use tearleads_engine::sync::hex_lower;
use tearleads_proto::engine::v1::{
    DeleteDocumentRequest, DeleteDocumentResponse, DocumentAttachmentInput, DocumentRowInput,
    InspectDocumentBlameRequest, InspectDocumentBlameResponse, InstallBlobKeyRequest,
    InstallBlobKeyResponse, ListDocumentContainerLinksRequest, ListDocumentContainerLinksResponse,
    ListDocumentHistoryRequest, ListDocumentHistoryResponse, ListDocumentsRequest,
    ListDocumentsResponse, LocalCopyCondition, NullableStringValue, PurgeDocumentRequest,
    PurgeDocumentResponse, ReadDocumentRequest, ReadDocumentResponse, RelinkDocumentRequest,
    RelinkDocumentResponse, RestoreDocumentContentRequest, RestoreDocumentContentResponse,
    RestoreDocumentPayload, RestoreIconUpdate, RunIndexBackfillBatchRequest,
    RunIndexBackfillBatchResponse, SaveDocumentRequest, SaveDocumentResponse, SyncLifecycle,
    WriteBlobRequest, WriteBlobResponse, document_raw_field_value, host_effect,
    purge_document_response, restore_document_content_request,
};
use tearleads_proto::v1::ErrorCode;

use crate::containers::tests_proto_containers::{TestRes, boot_root, create_child, run_json_cmd};
use crate::documents::commands_sessions_encode::encode_rows;
use crate::documents::proto_documents_encode::encode_row_data;
use crate::host_bridge::HostStoragePort;
use crate::sync::tests_live_sync_fixtures::LiveActor;
use crate::tests_proto_dispatch::ProtoHarness;

pub(crate) fn doc_rpc(op: &str) -> String {
    format!("tearleads.engine.v1.EngineDocumentService/{op}")
}

fn save_basic_note(
    h: &mut ProtoHarness,
    local_id: &str,
    container_id: &str,
    seed: &str,
    text: &str,
) -> TestRes<SaveDocumentResponse> {
    let mut req = SaveDocumentRequest::default();
    req.local_id = local_id.to_owned();
    req.container_id = Some(container_id.to_owned());
    req.organization_id = Some("org-doc".to_owned());
    req.document_kind = Some("note".to_owned());
    req.text = Some(text.to_owned());
    req.runtime_peer_seed = seed.to_owned();
    req.user_id = Some("user-1".to_owned());
    h.call(&doc_rpc("SaveDocument"), &req)
}

fn save_doc_with_attachment(h: &mut ProtoHarness) -> TestRes<SaveDocumentResponse> {
    let mut install_req = InstallBlobKeyRequest::default();
    install_req.blob_key = vec![0x42_u8; 32];
    install_req.blob_namespace = "ns-doc-test".to_owned();
    let _: InstallBlobKeyResponse = h.call(
        "tearleads.engine.v1.EngineSystemService/InstallBlobKey",
        &install_req,
    )?;

    let blob_bytes = b"hello proto attachment".to_vec();
    let blob_sha = hex_lower(&PureRustBulkCrypto.sha256(&blob_bytes));
    let mut write_req = WriteBlobRequest::default();
    write_req.storage_key = "att/doc-1/slot-1".to_owned();
    write_req.data = blob_bytes.clone();
    let _: WriteBlobResponse = h.call(
        "tearleads.engine.v1.EngineBlobService/WriteBlob",
        &write_req,
    )?;

    let mut fields = HashMap::new();
    fields.insert(
        "title".to_owned(),
        NullableStringValue {
            value: Some("Quarterly Plan".to_owned()),
        },
    );
    let mut row_fields = HashMap::new();
    row_fields.insert("col".to_owned(), "v1".to_owned());
    let mut req = SaveDocumentRequest::default();
    req.local_id = "doc-1".to_owned();
    req.container_id = Some("ctr-a".to_owned());
    req.organization_id = Some("org-doc".to_owned());
    req.document_kind = Some("note".to_owned());
    req.icon = Some("lucide:file-text".to_owned());
    req.text = Some("Initial body".to_owned());
    req.fields = fields;
    req.rows = vec![DocumentRowInput {
        id: "row-1".to_owned(),
        fields: row_fields,
    }];
    req.attachments = vec![DocumentAttachmentInput {
        slot_id: "slot-1".to_owned(),
        storage_key: Some("att/doc-1/slot-1".to_owned()),
        blob_id: None,
        name: "spec.txt".to_owned(),
        mime_type: Some("text/plain".to_owned()),
        byte_length: u64::try_from(blob_bytes.len())?,
        content_sha256: blob_sha,
    }];
    req.runtime_peer_seed = "seed-doc".to_owned();
    req.user_id = Some("user-1".to_owned());
    h.call(&doc_rpc("SaveDocument"), &req)
}

#[test]
fn proto_documents_crud_links_history_and_delete() -> TestRes {
    let mut h = ProtoHarness::open_migrated()?;
    let _ = boot_root(&mut h, "root-d1", "org-doc")?;
    let _ = create_child(&mut h, "root-d1", "org-doc", "ctr-a", "Folder A", true)?;
    let _ = create_child(&mut h, "root-d1", "org-doc", "ctr-b", "Folder B", true)?;

    let saved = save_doc_with_attachment(&mut h)?;
    assert_eq!(saved.local_id, "doc-1");
    assert_eq!(saved.title, "Initial body");
    assert_ne!(saved.queued_update_id, "");

    let read: ReadDocumentResponse = h.call(
        &doc_rpc("ReadDocument"),
        &ReadDocumentRequest {
            local_id: "doc-1".to_owned(),
        },
    )?;
    assert_eq!(read.text, "Initial body");
    assert_eq!(read.rows.len(), 1);
    assert_eq!(read.attachments.len(), 1);
    assert!(matches!(
        read.fields.get("title").and_then(|v| v.value.as_ref()),
        Some(document_raw_field_value::Value::StringValue(s)) if s == "Quarterly Plan"
    ));

    let listed: ListDocumentsResponse = h.call(
        &doc_rpc("ListDocuments"),
        &ListDocumentsRequest {
            container_id: "ctr-a".to_owned(),
        },
    )?;
    assert_eq!(listed.documents.len(), 1);
    assert_eq!(listed.documents[0].title, "Initial body");

    let mut storage = HostStoragePort::new(&h.host);
    let linked = ["ctr-b", "ctr-a"];
    replace_document_container_links(&mut storage, "doc-1", &linked, "2026-04-02T00:00:00Z")?;
    let links: ListDocumentContainerLinksResponse = h.call(
        &doc_rpc("ListDocumentContainerLinks"),
        &ListDocumentContainerLinksRequest {
            local_id: "doc-1".to_owned(),
        },
    )?;
    assert_eq!(links.container_ids, vec!["ctr-a", "ctr-b"]);

    let hist: ListDocumentHistoryResponse = h.call(
        &doc_rpc("ListDocumentHistory"),
        &ListDocumentHistoryRequest {
            local_id: "doc-1".to_owned(),
            include_payloads: true,
            limit: Some(10),
        },
    )?;
    assert_eq!(hist.updates.len(), 1);
    assert!(hist.updates[0].update_data.is_some());

    let pending_err = h.expect_err_message(
        &doc_rpc("DeleteDocument"),
        &DeleteDocumentRequest {
            local_id: "doc-1".to_owned(),
            purge_blobs: true,
            force: false,
            encryption: None,
            only_if: 0,
        },
        ErrorCode::InvalidArgument,
    )?;
    assert!(
        pending_err.contains("pending_local_writes"),
        "got: {pending_err}"
    );

    let deleted: DeleteDocumentResponse = h.call(
        &doc_rpc("DeleteDocument"),
        &DeleteDocumentRequest {
            local_id: "doc-1".to_owned(),
            purge_blobs: true,
            force: true,
            encryption: None,
            only_if: 0,
        },
    )?;
    assert!(deleted.deleted);
    assert_eq!(deleted.purged_blob_count, 1);
    assert_eq!(deleted.failed_blob_keys, Vec::<String>::new());
    Ok(())
}

/// What the sync does between the user's look and the click.
fn change_doc_1(h: &ProtoHarness, sql: &str) -> TestRes {
    let query = SqlQuery {
        sql: format!("{sql} WHERE local_id = 'doc-1'"),
        bindings: Vec::new(),
    };
    let _ = h.host.db.borrow_mut().exec(&query)?;
    Ok(())
}

/// Deletes `doc-1` if it is still `only_if`, and returns whether it is gone.
fn delete_only_if(
    h: &mut ProtoHarness,
    only_if: LocalCopyCondition,
) -> Result<bool, Box<dyn std::error::Error>> {
    let request = DeleteDocumentRequest {
        local_id: "doc-1".to_owned(),
        purge_blobs: true,
        force: true,
        encryption: None,
        only_if: only_if.into(),
    };
    let deleted: DeleteDocumentResponse = h.call(&doc_rpc("DeleteDocument"), &request)?;
    let read = ReadDocumentRequest {
        local_id: "doc-1".to_owned(),
    };
    let read: Result<ReadDocumentResponse, _> = h.call(&doc_rpc("ReadDocument"), &read);
    assert_eq!(read.is_err(), deleted.deleted);
    Ok(deleted.deleted)
}

#[test]
fn a_copy_is_deleted_only_if_it_is_still_what_the_user_was_shown() -> TestRes {
    let mut h = ProtoHarness::open_migrated()?;
    let _ = boot_root(&mut h, "root-d3", "org-doc")?;
    let _ = create_child(&mut h, "root-d3", "org-doc", "ctr-a", "Folder A", true)?;
    let _ = save_doc_with_attachment(&mut h)?;
    // It is in a folder, and then the server takes it.
    assert!(!delete_only_if(&mut h, LocalCopyCondition::WithoutFolder)?);
    change_doc_1(&h, r#"UPDATE "documents" SET document_id = 'server-1'"#)?;
    assert!(!delete_only_if(&mut h, LocalCopyCondition::NeverSent)?);
    // Without a folder it can go, although the server has it.
    change_doc_1(
        &h,
        r#"UPDATE "document_projection" SET container_id = NULL"#,
    )?;
    assert!(delete_only_if(&mut h, LocalCopyCondition::WithoutFolder)?);

    let _ = save_doc_with_attachment(&mut h)?;
    assert!(delete_only_if(&mut h, LocalCopyCondition::NeverSent)?);
    Ok(())
}

#[test]
fn proto_documents_relink_restore_backfill_and_blame() -> TestRes {
    let mut h = ProtoHarness::open_migrated()?;
    let _ = boot_root(&mut h, "root-d2", "org-doc")?;
    let _ = create_child(&mut h, "root-d2", "org-doc", "ctr-1", "One", true)?;
    let _ = create_child(&mut h, "root-d2", "org-doc", "ctr-2", "Two", true)?;
    let _ = save_basic_note(&mut h, "doc-rr", "ctr-1", "seed-doc-1", "v1 body")?;
    let _ = save_basic_note(&mut h, "doc-rr", "ctr-1", "seed-doc-2", "v2 body")?;

    let relinked: RelinkDocumentResponse = h.call(
        &doc_rpc("RelinkDocument"),
        &RelinkDocumentRequest {
            local_id: Some("doc-rr".to_owned()),
            target_container_id: Some("ctr-2".to_owned()),
            source_container_id: Some("ctr-1".to_owned()),
            ..RelinkDocumentRequest::default()
        },
    )?;
    assert_eq!(relinked.primary_container_id, "ctr-2");
    assert!(relinked.changed);

    let mut stop_req = RestoreDocumentContentRequest::default();
    stop_req.local_id = "doc-rr".to_owned();
    stop_req.source = Some(restore_document_content_request::Source::StopIndex(0));
    stop_req.runtime_peer_seed = "seed-doc".to_owned();
    stop_req.user_id = Some("user-1".to_owned());
    let stop_outcome: RestoreDocumentContentResponse =
        h.call(&doc_rpc("RestoreDocumentContent"), &stop_req)?;
    assert!(stop_outcome.changed);
    let read_after_stop: ReadDocumentResponse = h.call(
        &doc_rpc("ReadDocument"),
        &ReadDocumentRequest {
            local_id: "doc-rr".to_owned(),
        },
    )?;
    assert_eq!(read_after_stop.text, "v1 body");

    let mut sf = HashMap::new();
    sf.insert("title".to_owned(), "Explicit Title".to_owned());
    let mut explicit_req = RestoreDocumentContentRequest::default();
    explicit_req.local_id = "doc-rr".to_owned();
    explicit_req.source = Some(restore_document_content_request::Source::Content(
        RestoreDocumentPayload {
            text: "explicit body".to_owned(),
            structured_fields: sf,
            rows: Vec::new(),
            icon_update: Some(RestoreIconUpdate {
                icon: Some("lucide:star".to_owned()),
            }),
            attachments_list: None,
        },
    ));
    explicit_req.runtime_peer_seed = "seed-doc".to_owned();
    explicit_req.user_id = Some("user-1".to_owned());
    let explicit_outcome: RestoreDocumentContentResponse =
        h.call(&doc_rpc("RestoreDocumentContent"), &explicit_req)?;
    assert!(explicit_outcome.changed);

    let blame: InspectDocumentBlameResponse = h.call(
        &doc_rpc("InspectDocumentBlame"),
        &InspectDocumentBlameRequest {
            local_id: "doc-rr".to_owned(),
            ..InspectDocumentBlameRequest::default()
        },
    )?;
    assert!(blame.stop_count >= 3);
    assert_eq!(blame.blame.ok_or("missing blame")?.document_kind, "note");

    let backfill: RunIndexBackfillBatchResponse = h.call(
        &doc_rpc("RunIndexBackfillBatch"),
        &RunIndexBackfillBatchRequest {
            batch_limit: Some(50),
            read_only: false,
            after_document_local_id: None,
        },
    )?;
    assert!(backfill.done);
    Ok(())
}

#[test]
fn proto_documents_local_and_remote_purge() -> TestRes {
    let mut h = ProtoHarness::open_migrated()?;
    let _ = boot_root(&mut h, "root-p", "org-doc")?;
    let _ = create_child(&mut h, "root-p", "org-doc", "ctr-p", "Purge Me", true)?;
    let _ = save_basic_note(&mut h, "doc-local-purge", "ctr-p", "seed-doc", "gone")?;

    let local_res: PurgeDocumentResponse = h.call(
        &doc_rpc("PurgeDocument"),
        &PurgeDocumentRequest {
            local_id: "doc-local-purge".to_owned(),
            document_id: None,
            expected_container_id: None,
            expected_trash_id: None,
        },
    )?;
    assert!(matches!(
        local_res.outcome,
        Some(purge_document_response::Outcome::Local(ref r)) if r.deleted && r.document_id == "doc-local-purge"
    ));

    let mut save_remote = SaveDocumentRequest::default();
    save_remote.local_id = "doc-remote-purge".to_owned();
    save_remote.document_id = Some("srv-doc-1".to_owned());
    save_remote.container_id = Some("ctr-p".to_owned());
    save_remote.organization_id = Some("org-doc".to_owned());
    save_remote.document_kind = Some("note".to_owned());
    save_remote.text = Some("synced".to_owned());
    save_remote.runtime_peer_seed = "seed-doc".to_owned();
    save_remote.user_id = Some("user-1".to_owned());
    let _: SaveDocumentResponse = h.call(&doc_rpc("SaveDocument"), &save_remote)?;

    let actor = LiveActor::new(0x33, "org-doc", "u-1", "dev-1");
    run_json_cmd(
        &mut h,
        "syncInit",
        &json!({ "apiOrigin": "https://api.example", "userId": "u-1", "deviceId": "dev-1" }),
    )?;
    run_json_cmd(
        &mut h,
        "syncSetSession",
        &json!({ "userId": "u-1", "token": "tok-1", "issuedAtMs": 1_775_044_800_000_u64 }),
    )?;
    run_json_cmd(
        &mut h,
        "syncInstallCredentials",
        &actor.credentials_json("seed-doc"),
    )?;

    let remote_res: PurgeDocumentResponse = h.call(
        &doc_rpc("PurgeDocument"),
        &PurgeDocumentRequest {
            local_id: "doc-remote-purge".to_owned(),
            document_id: Some("srv-doc-1".to_owned()),
            expected_container_id: None,
            expected_trash_id: None,
        },
    )?;
    let Some(purge_document_response::Outcome::RemoteSyncStatus(status)) = remote_res.outcome
    else {
        return Err("expected remote SyncStatus outcome".into());
    };
    assert_eq!(status.lifecycle, i32::from(SyncLifecycle::Active));
    assert!(status.pending_http_request_id.is_some());
    assert!(status.effects.iter().any(|eff| matches!(
        eff.effect,
        Some(host_effect::Effect::SendHttp(ref req))
            if req.url.contains("srv-doc-1")
                || req
                    .body
                    .as_deref()
                    .and_then(|b| std::str::from_utf8(b).ok())
                    .is_some_and(|s| s.contains("srv-doc-1"))
    )));
    Ok(())
}

/// A peer id can be larger than the numbers that JavaScript holds exactly.
#[test]
fn a_row_is_sent_with_the_peers_that_wrote_it() {
    let row = DocumentRow {
        id: "home".to_owned(),
        fields: ["city", "label"]
            .map(|key| (key.to_owned(), "typed".to_owned()))
            .into_iter()
            .collect(),
        created_by: "user-ada".to_owned(),
        created_at: "2026-01-01T00:00:00.000Z".to_owned(),
        updated_by: "user-ben".to_owned(),
        updated_at: "2026-01-02T00:00:00.000Z".to_owned(),
        created_by_peer: Some(7),
        updated_by_peer: Some(u64::MAX),
        field_editors: [("city", Some(u64::MAX)), ("label", None)]
            .map(|(key, peer)| (key.to_owned(), peer))
            .into_iter()
            .collect(),
    };
    let last_peer = "18446744073709551615";

    assert_eq!(
        encode_rows(std::slice::from_ref(&row)),
        [json!({
            "id": "home",
            "fields": { "city": "typed", "label": "typed" },
            "createdBy": "user-ada",
            "createdAt": "2026-01-01T00:00:00.000Z",
            "createdByPeer": "7",
            "updatedBy": "user-ben",
            "updatedAt": "2026-01-02T00:00:00.000Z",
            "updatedByPeer": last_peer,
            "fieldEditors": { "city": last_peer },
        })]
    );
    let sent = encode_row_data(row);
    assert_eq!(sent.created_by.as_deref(), Some("user-ada"));
    assert_eq!(sent.created_by_peer.as_deref(), Some("7"));
    assert_eq!(sent.updated_by.as_deref(), Some("user-ben"));
    assert_eq!(sent.updated_by_peer.as_deref(), Some(last_peer));
    let editors = HashMap::from([("city".to_owned(), last_peer.to_owned())]);
    assert_eq!(sent.field_editors, editors);
}
