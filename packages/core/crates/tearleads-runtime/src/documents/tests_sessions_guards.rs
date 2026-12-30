use tearleads_client::ports::BulkCryptoPort as _;
use tearleads_client::repos::attachments::list_attachment_blob_projections;
use tearleads_client::repos::documents::get_document;
use tearleads_client::repos::history::list_queued_history_updates;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::crdt::{decode_base64, import_updates};
use tearleads_engine::editing::{DocumentSession, list_pending_downloads};
use tearleads_engine::sync::attachments::local_file_key;
use tearleads_engine::sync::hex_lower;
use tearleads_proto::engine::v1 as pb;
use tearleads_proto::v1::ErrorCode;

use crate::WasmEngineState;
use crate::host_bridge::HostStoragePort;
use crate::test_host::{
    apply_session_edit_proto, assert_proto_cmd_err_tag, attachment_input_proto, call_proto_err,
    close_session_proto, install_blob_key_proto, open_new_session_proto, open_session_proto,
    open_session_req, purge_container_proto, read_blob_proto, save_doc_proto_req,
    save_document_proto, set_text_edit, setup_migrated_host, upsert_child_container_proto,
    upsert_container_proto, write_blob_proto,
};

#[test]
fn wasm_unsaved_edits_refuse_a_close_and_outlive_the_deletion_of_another_folder() {
    let (host, mut state) = setup_migrated_host();
    upsert_container_proto(&host, &mut state, "ctr-keep", "org-1", Some("Keep"));
    upsert_child_container_proto(
        &host,
        &mut state,
        "ctr-del",
        "org-1",
        "ctr-keep",
        Some("Delete Me"),
    );

    for (lid, cid, text) in [
        ("doc-keep", "ctr-keep", "Keep base"),
        ("doc-del", "ctr-del", "Del base"),
    ] {
        let _ = open_new_session_proto(&host, &mut state, lid, "seed-g1", Some(cid), Some(text));
        let _ = apply_session_edit_proto(
            &host,
            &mut state,
            lid,
            set_text_edit(&format!("{text} + staged")),
            pb::DocumentSessionCommitMode::StageOnly,
        );
    }

    // 1. Default closeDocumentSession refuses unsaved stageOnly edits.
    assert_proto_cmd_err_tag(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineDocumentSessionService/CloseDocumentSession",
        &pb::CloseDocumentSessionRequest {
            local_id: "doc-keep".to_owned(),
            discard_unsaved: false,
        },
        ErrorCode::InvalidArgument,
        "unsaved_session_edits",
    );
    assert!(state.editing_sessions.is_open("doc-keep"));

    let has_unsaved = |st: &WasmEngineState, local_id: &str| {
        st.editing_sessions
            .get(local_id)
            .is_some_and(DocumentSession::unsaved_local_edits)
    };

    // 2. A folder with a note in it is not deleted, and both notes keep their edits.
    let refused = call_proto_err(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineContainerService/DeleteContainer",
        &pb::DeleteContainerRequest {
            container_id: "ctr-del".to_owned(),
            required_ancestor_id: None,
        },
    );
    assert!(
        refused.message.contains("is not empty"),
        "{}",
        refused.message
    );
    assert!(has_unsaved(&state, "doc-del") && has_unsaved(&state, "doc-keep"));

    // 3. Purged with what is in it, only the note inside goes; the other keeps its edits.
    let _ = purge_container_proto(&host, &mut state, "ctr-del");
    assert!(!state.editing_sessions.is_open("doc-del"));
    assert_proto_cmd_err_tag(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineDocumentService/ReadDocument",
        &pb::ReadDocumentRequest {
            local_id: "doc-del".to_owned(),
        },
        ErrorCode::NotFound,
        "not_found",
    );
    assert!(has_unsaved(&state, "doc-keep"));

    // doc-keep can continue editing and explicitly discard on close with discardUnsaved: true.
    let discarded = close_session_proto(&host, &mut state, "doc-keep", true);
    assert!(discarded.closed && discarded.discarded_unsaved_edits);
    assert!(!state.editing_sessions.is_open("doc-keep"));
}

#[test]
fn wasm_attachment_verifies_blob_and_prevents_pending_download()
-> Result<(), Box<dyn std::error::Error>> {
    let (host, mut state) = setup_migrated_host();
    install_blob_key_proto(&host, &mut state, &[0x42_u8; 32], "att-test");
    upsert_container_proto(&host, &mut state, "ctr-att", "org-1", Some("Files"));

    let payload = b"encrypted attachment bytes for verification";
    let sha = hex_lower(&PureRustBulkCrypto.sha256(payload));
    write_blob_proto(&host, &mut state, "blob-k1", payload);

    // Mismatched SHA-256 on SaveDocument is refused with integrity_error before persisting anything.
    let mut bad_save = save_doc_proto_req(
        "doc-bad-sha",
        "seed-att",
        Some("ctr-att"),
        None,
        Some("file"),
        None,
    );
    bad_save.attachments = vec![attachment_input_proto(
        "s1",
        Some("blob-k1"),
        None,
        "doc.bin",
        Some("application/octet-stream"),
        u64::try_from(payload.len())?,
        &"00".repeat(32),
    )];
    assert_proto_cmd_err_tag(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineDocumentService/SaveDocument",
        &bad_save,
        ErrorCode::InvalidArgument,
        "integrity_error",
    );
    {
        let mut storage = HostStoragePort::new(&host);
        assert!(get_document(&mut storage, "documents", "doc-bad-sha")?.is_none());
        assert_eq!(
            list_attachment_blob_projections(&mut storage, "doc-bad-sha")?.len(),
            0
        );
    }

    let mut open_req = open_session_req("doc-att", "seed-att", Some("ctr-att"), true);
    open_req.document_id = Some("srv-att-1".to_owned());
    open_req.document_kind = Some("file".to_owned());
    let _ = open_session_proto(&host, &mut state, &open_req);

    // Adding an attachment over Protobuf stores the encrypted blob under local_file_key(sha),
    // writes document_attachment_blob_projection, and keeps list_pending_downloads empty!
    let ok_add = apply_session_edit_proto(
        &host,
        &mut state,
        "doc-att",
        pb::document_session_edit::Edit::AddAttachments(pb::AddAttachmentsSessionEdit {
            settle_deferred_initial_update: false,
            attachments: vec![pb::DocumentAttachmentEditInput {
                slot_id: "s1".to_owned(),
                name: "doc.bin".to_owned(),
                mime_type: Some("application/octet-stream".to_owned()),
                data: payload.to_vec(),
            }],
        }),
        pb::DocumentSessionCommitMode::Immediate,
    );
    assert_eq!(ok_add.attachments.len(), 1);

    let expected_key = local_file_key(&sha);
    assert_eq!(
        read_blob_proto(&host, &mut state, &expected_key).as_deref(),
        Some(payload.as_slice())
    );
    let mut storage = HostStoragePort::new(&host);
    let projections = list_attachment_blob_projections(&mut storage, "doc-att")?;
    assert_eq!(projections.len(), 1);
    assert_eq!(
        projections.first().map(|p| p.storage_key.as_str()),
        Some(expected_key.as_str())
    );
    assert_eq!(list_pending_downloads(&mut storage)?, Vec::new());
    Ok(())
}

#[test]
fn wasm_defer_remote_sync_followed_by_save_document_exports_combined_delta()
-> Result<(), Box<dyn std::error::Error>> {
    let (host, mut state) = setup_migrated_host();
    upsert_container_proto(&host, &mut state, "ctr-1", "org-1", Some("Notes"));
    let _ = open_new_session_proto(
        &host,
        &mut state,
        "doc-def",
        "seed-def",
        Some("ctr-1"),
        Some("Seed"),
    );

    // Apply a DeferRemoteSync edit: persists to settled tail, does NOT enqueue a second update.
    let deferred = apply_session_edit_proto(
        &host,
        &mut state,
        "doc-def",
        set_text_edit("Seed + deferred"),
        pb::DocumentSessionCommitMode::DeferRemoteSync,
    );
    assert!(deferred.queued_update_id.is_none());

    // Calling saveDocument must export BOTH the deferred edit and the saveDocument edit
    // into its queued update and advance pending_base_version!
    let saved = save_document_proto(
        &host,
        &mut state,
        &save_doc_proto_req(
            "doc-def",
            "seed-def",
            Some("ctr-1"),
            None,
            None,
            Some("Seed + deferred + saved"),
        ),
    );
    assert_ne!(saved.queued_update_id, "");

    let mut storage = HostStoragePort::new(&host);
    let rec = get_document(&mut storage, "documents", "doc-def")?.ok_or("missing doc")?;
    assert_eq!(
        rec.pending_base_version.as_deref(),
        Some(rec.snapshot_end_version.as_str())
    );
    let queued = list_queued_history_updates(&mut storage, "documents", "doc-def")?;
    assert_eq!(queued.len(), 2);
    // Replaying ONLY the queued updates reproduces the complete final text (deferred op was NOT dropped!).
    let replay = loro::LoroDoc::new();
    for row in &queued {
        let bytes = decode_base64(&row.update_data)?;
        import_updates(&replay, &[bytes.as_slice()])?;
    }
    assert_eq!(
        replay.get_text("text").to_string(),
        "Seed + deferred + saved"
    );
    Ok(())
}
