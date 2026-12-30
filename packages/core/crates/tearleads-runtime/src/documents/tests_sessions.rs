use std::collections::HashMap;

use tearleads_client::ports::{SqlQuery, StoragePort as _};
use tearleads_client::repos::document_attribution::{
    AttributionAuthorityKind, IncomingAttributionSpan, IncomingAttributionUpdate,
    TransparencyProofCoords, replace_document_verified_attribution,
};
use tearleads_engine::editing::DOCUMENTS_APP_KIND;
use tearleads_proto::engine::v1 as pb;
use tearleads_proto::v1::ErrorCode;

use crate::WasmEngineState;
use crate::host_bridge::HostStoragePort;
use crate::test_host::{
    NativeCallbackHost, apply_session_action_proto, apply_session_edit_proto,
    apply_session_edit_req, assert_proto_cmd_err_tag, call_proto, close_session_proto,
    install_blob_key_proto, open_new_session_proto, open_session_proto, open_session_req,
    save_doc_proto_req, search_documents_proto, set_text_edit, setup_migrated_host, slice_rev,
    upsert_container_req_proto,
};

fn upsert_admin_container(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    id: &str,
    display_name: &str,
) {
    upsert_container_req_proto(
        host,
        state,
        &pb::UpsertContainerRequest {
            id: id.to_owned(),
            organization_id: "org-1".to_owned(),
            display_name: Some(display_name.to_owned()),
            effective_access_level: Some("admin".to_owned()),
            ..Default::default()
        },
    );
}

#[test]
fn wasm_session_lifecycle_edits_history_blame_and_eviction()
-> Result<(), Box<dyn std::error::Error>> {
    let (host, mut state) = setup_migrated_host();
    install_blob_key_proto(&host, &mut state, &[0x42_u8; 32], "session-lifecycle");
    upsert_admin_container(&host, &mut state, "c-main", "Main");

    // Create deferred session, apply pre-attach edit, then settle on attachment.
    let mut open_req = open_session_req("doc-s1", "seed-device-1", Some("c-main"), true);
    open_req.user_id = Some("user-alice".to_owned());
    open_req.organization_id = Some("org-1".to_owned());
    open_req.document_kind = Some("todo_list".to_owned());
    open_req.defer_initial_update = true;
    open_req.initial_text = Some("Launch checklist".to_owned());
    open_req.initial_seed_tag = Some("seed-1".to_owned());
    let opened = open_session_proto(&host, &mut state, &open_req);
    assert_eq!(opened.document_kind, "todo_list");
    assert!(opened.defer_initial_update);
    assert!(opened.queued_update_id.is_none());

    // Stage two edits in memory without persisting.
    let row = |id: &str, title: &str| pb::DocumentSessionEdit {
        edit: Some(pb::document_session_edit::Edit::UpsertRow(
            pb::UpsertRowSessionEdit {
                row_id: id.to_owned(),
                fields: HashMap::from([("title".to_owned(), title.to_owned())]),
                replace_all_fields: false,
                user_id: None,
                at: None,
            },
        )),
    };
    let batch = pb::document_session_edit::Edit::Batch(pb::BatchSessionEdit {
        edits: vec![
            pb::DocumentSessionEdit {
                edit: Some(pb::document_session_edit::Edit::SpliceText(
                    pb::SpliceTextSessionEdit {
                        pos: 16,
                        delete_len: 0,
                        insert: " v2".to_owned(),
                        encoding: pb::TextSpliceEncoding::Unspecified.into(),
                    },
                )),
            },
            row("r1", "Ship Wave 3"),
            row("r2", "Verify WASM budget"),
        ],
    });
    let staged = apply_session_edit_proto(
        &host,
        &mut state,
        "doc-s1",
        batch,
        pb::DocumentSessionCommitMode::StageOnly,
    );
    assert_eq!(staged.text, "Launch checklist v2");
    assert!(staged.unsaved_local_edits);
    assert_eq!(staged.rows.first().map(|r| r.id.as_str()), Some("r1"));
    assert_eq!(staged.rows.get(1).map(|r| r.id.as_str()), Some("r2"));

    // Settle deferred hold with attachment add.
    let settled = apply_session_edit_proto(
        &host,
        &mut state,
        "doc-s1",
        pb::document_session_edit::Edit::AddAttachments(pb::AddAttachmentsSessionEdit {
            settle_deferred_initial_update: true,
            attachments: vec![pb::DocumentAttachmentEditInput {
                slot_id: "slot-1".to_owned(),
                name: "plan.pdf".to_owned(),
                mime_type: Some("application/pdf".to_owned()),
                data: vec![0xAA_u8; 512],
            }],
        }),
        pb::DocumentSessionCommitMode::Immediate,
    );
    assert!(!settled.defer_initial_update);
    assert!(!settled.unsaved_local_edits);
    assert!(settled.queued_update_id.is_some());
    verify_history_blame_and_relink(&host, &mut state)
}

fn seed_session_alice_attribution(
    host: &NativeCallbackHost,
    local_id: &str,
    peer_id: String,
) -> Result<(), Box<dyn std::error::Error>> {
    let mut storage = HostStoragePort::new(host);
    replace_document_verified_attribution(
        &mut storage,
        DOCUMENTS_APP_KIND,
        local_id,
        &[IncomingAttributionUpdate {
            update_id: "upd-s1".to_owned(),
            writer_user_id: "user-alice".to_owned(),
            writer_device_id: "dev-alice".to_owned(),
            writer_key_fingerprint: "fp-alice".to_owned(),
            authority_kind: AttributionAuthorityKind::Direct,
            signed_at: "2026-04-10T10:00:00Z".to_owned(),
            server_created_at: "2026-04-10T10:00:01Z".to_owned(),
            transparency: TransparencyProofCoords::default(),
            spans: vec![IncomingAttributionSpan::plain(peer_id, 0, 1000)],
        }],
    )?;
    Ok(())
}

fn verify_history_blame_and_relink(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
) -> Result<(), Box<dyn std::error::Error>> {
    // Inspect history timeline, view, diff, founding update, and blame!
    let inspect_method = "tearleads.engine.v1.EngineDocumentSessionService/InspectDocumentHistory";
    let mut first_req = pb::InspectDocumentHistoryRequest::default();
    first_req.local_id = "doc-s1".to_owned();
    first_req.include_founding_update = true;
    let first_inspect: pb::InspectDocumentHistoryResponse =
        call_proto(host, state, inspect_method, &first_req)?;
    assert!(first_inspect.stop_count >= 1);
    assert_eq!(
        first_inspect
            .founding_update
            .as_ref()
            .and_then(|f| f.seed_tag.as_deref()),
        Some("seed-1")
    );
    let peer_id = first_inspect
        .stops
        .first()
        .ok_or("missing first stop")?
        .peer_id
        .clone();
    let last_stop_idx = i64::try_from(first_inspect.stop_count.saturating_sub(1)).unwrap_or(0);

    seed_session_alice_attribution(host, "doc-s1", peer_id)?;

    let mut full_req = pb::InspectDocumentHistoryRequest::default();
    full_req.local_id = "doc-s1".to_owned();
    full_req.stop_index = Some(last_stop_idx);
    full_req.include_diff = true;
    full_req.include_blame = Some(true);
    let full_inspect: pb::InspectDocumentHistoryResponse =
        call_proto(host, state, inspect_method, &full_req)?;
    assert_eq!(
        full_inspect.view.as_ref().map(|v| v.text.as_str()),
        Some("Launch checklist v2")
    );
    assert_eq!(
        full_inspect
            .blame
            .as_ref()
            .and_then(|b| b.text_blame.as_ref())
            .and_then(|tb| tb.writers.first())
            .map(|w| w.writer_user_id.as_str()),
        Some("user-alice")
    );
    assert_eq!(full_inspect.head_version.len(), 1);

    // Inspect an empty detached snapshot without touching storage.
    let mut detached_req = pb::InspectDocumentHistoryRequest::default();
    detached_req.local_id = "detached-doc".to_owned();
    detached_req.snapshot_bytes = Some(Vec::new());
    let detached_empty: pb::InspectDocumentHistoryResponse =
        call_proto(host, state, inspect_method, &detached_req)?;
    assert_eq!(detached_empty.stop_count, 0);
    assert_eq!(detached_empty.head_version.len(), 0);

    // Mark relinked elsewhere -> subsequent edits rejected with relinked_elsewhere.
    let relinked = apply_session_action_proto(
        host,
        state,
        "doc-s1",
        pb::DocumentSessionAction::MarkRelinkedElsewhere,
    );
    assert_eq!(
        relinked.write_access,
        i32::from(pb::DocumentSessionWriteAccess::RelinkedElsewhere)
    );
    assert!(!relinked.can_write);
    assert_proto_cmd_err_tag(
        host,
        state,
        "tearleads.engine.v1.EngineDocumentSessionService/ApplyDocumentSessionEdit",
        &apply_session_edit_req(
            "doc-s1",
            set_text_edit("denied"),
            pb::DocumentSessionCommitMode::Immediate,
        ),
        ErrorCode::InvalidArgument,
        "relinked_elsewhere",
    );

    // Closing session returns closed: true, then false on repeat.
    assert!(close_session_proto(host, state, "doc-s1", false).closed);
    assert!(!close_session_proto(host, state, "doc-s1", false).closed);
    Ok(())
}

#[test]
fn wasm_backfill_batch_and_clear_session_eviction() -> Result<(), Box<dyn std::error::Error>> {
    let (host, mut state) = setup_migrated_host();
    upsert_admin_container(&host, &mut state, "c-bf", "Backfill Folder");
    let _ = open_new_session_proto(
        &host,
        &mut state,
        "doc-bf",
        "seed-bf",
        Some("c-bf"),
        Some("SearchableBackfillPhrase"),
    );

    // Drop search rows directly to simulate stale/missing index state.
    {
        let mut storage = HostStoragePort::new(&host);
        for sql in [
            r#"DELETE FROM "document_search_content""#,
            r#"DELETE FROM "container_search_content""#,
        ] {
            let _ = storage.exec(&SqlQuery {
                sql: sql.to_owned(),
                bindings: Vec::new(),
            })?;
        }
    }

    let backfill_method = "tearleads.engine.v1.EngineDocumentService/RunIndexBackfillBatch";
    // Read-only probe reports remaining work without mutating.
    let probe: pb::RunIndexBackfillBatchResponse = call_proto(
        &host,
        &mut state,
        backfill_method,
        &pb::RunIndexBackfillBatchRequest {
            read_only: true,
            ..Default::default()
        },
    )?;
    assert_eq!(probe.processed_documents, 0);
    assert_eq!(probe.remaining_documents, 1);
    assert_eq!(probe.remaining_containers, 1);
    assert!(!probe.done);

    // Execute bounded batch and confirm search works.
    let batch: pb::RunIndexBackfillBatchResponse = call_proto(
        &host,
        &mut state,
        backfill_method,
        &pb::RunIndexBackfillBatchRequest {
            batch_limit: Some(10),
            ..Default::default()
        },
    )?;
    assert_eq!(batch.processed_documents, 1);
    assert_eq!(batch.processed_containers, 1);
    assert!(batch.done);

    let mut search_req = pb::SearchDocumentsRequest::default();
    search_req.query = "SearchableBackfillPhrase".to_owned();
    let hits = search_documents_proto(&host, &mut state, &search_req);
    assert_eq!(hits.local_ids, vec!["doc-bf"]);

    // clearSession drops all open in-memory editing sessions.
    let _: pb::ClearSessionResponse = call_proto(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineSystemService/ClearSession",
        &pb::ClearSessionRequest {},
    )?;
    assert!(!close_session_proto(&host, &mut state, "doc-bf", false).closed);
    Ok(())
}

#[test]
fn wasm_session_dirty_slices_app_kind_guard_and_unsaved_save_refusal()
-> Result<(), Box<dyn std::error::Error>> {
    let (host, mut state) = setup_migrated_host();

    // Non-'documents' appKind is rejected on openDocumentSession.
    let mut bad_req = open_session_req("c-meta", "seed-s", None, true);
    bad_req.app_kind = Some("container-metadata".to_owned());
    assert_proto_cmd_err_tag(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineDocumentSessionService/OpenDocumentSession",
        &bad_req,
        ErrorCode::InvalidArgument,
        "invalid_params",
    );

    // Creating a deferred session DOES dirty Explorer and DocumentSession.
    let exp0 = slice_rev(&host, &mut state, "explorer");
    let sess0 = slice_rev(&host, &mut state, "document-session");
    let mut open_req = open_session_req("doc-sl", "seed-s", None, true);
    open_req.defer_initial_update = true;
    open_req.initial_text = Some("Slice check".to_owned());
    let _ = open_session_proto(&host, &mut state, &open_req);
    let exp1 = slice_rev(&host, &mut state, "explorer");
    let sess1 = slice_rev(&host, &mut state, "document-session");
    assert!(exp1 > exp0 && sess1 > sess0);

    // Re-opening an already-existing session dirties NO slices.
    let _ = open_session_proto(
        &host,
        &mut state,
        &open_session_req("doc-sl", "seed-s", None, false),
    );
    assert_eq!(slice_rev(&host, &mut state, "explorer"), exp1);

    // stageOnly dirties ONLY document-session, and blocks saveDocument until flushed.
    let _ = apply_session_edit_proto(
        &host,
        &mut state,
        "doc-sl",
        set_text_edit("Staged text"),
        pb::DocumentSessionCommitMode::StageOnly,
    );
    let sess3 = slice_rev(&host, &mut state, "document-session");
    assert!(sess3 > sess1);
    assert_eq!(slice_rev(&host, &mut state, "explorer"), exp1);

    assert_proto_cmd_err_tag(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineDocumentService/SaveDocument",
        &save_doc_proto_req(
            "doc-sl",
            "seed-s",
            None,
            None,
            None,
            Some("Clobber attempt"),
        ),
        ErrorCode::InvalidArgument,
        "unsaved_session_edits",
    );

    // markRelinkedElsewhere dirties ONLY document-session (never explorer/sync-queues).
    let sq3 = slice_rev(&host, &mut state, "sync-queues");
    let _ = apply_session_action_proto(
        &host,
        &mut state,
        "doc-sl",
        pb::DocumentSessionAction::MarkRelinkedElsewhere,
    );
    assert!(slice_rev(&host, &mut state, "document-session") > sess3);
    assert_eq!(slice_rev(&host, &mut state, "explorer"), exp1);
    assert_eq!(slice_rev(&host, &mut state, "sync-queues"), sq3);

    // readOnly backfill probe dirties NO slices.
    let _: pb::RunIndexBackfillBatchResponse = call_proto(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineDocumentService/RunIndexBackfillBatch",
        &pb::RunIndexBackfillBatchRequest {
            read_only: true,
            ..Default::default()
        },
    )?;
    assert_eq!(slice_rev(&host, &mut state, "explorer"), exp1);
    Ok(())
}
