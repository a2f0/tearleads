//! End-to-end Rust tests for stateful `EngineDocumentSessionService` Protobuf
//! RPCs: `OpenDocumentSession`, `ApplyDocumentSessionEdit`,
//! `CloseDocumentSession`, and `InspectDocumentHistory`.

use std::collections::HashMap;

use tearleads_proto::engine::v1::{
    ApplyDocumentSessionEditRequest, ApplyDocumentSessionEditResponse, ApplySessionEditOperation,
    BatchSessionEdit, CloseDocumentSessionRequest, CloseDocumentSessionResponse,
    DocumentSessionAction, DocumentSessionCommitMode, DocumentSessionEdit,
    DocumentSessionWriteAccess, InspectDocumentHistoryRequest, InspectDocumentHistoryResponse,
    NullableStringValue, OpenDocumentSessionRequest, OpenDocumentSessionResponse,
    PatchFieldsSessionEdit, SaveDocumentRequest, SetFieldSessionEdit, SetIconSessionEdit,
    SetTextSessionEdit, SpliceTextSessionEdit, TextSpliceEncoding, UpsertRowSessionEdit,
    apply_document_session_edit_request, document_session_edit,
};
use tearleads_proto::v1::ErrorCode;

use crate::tests_proto_containers::{TestRes, boot_root, create_child};
use crate::tests_proto_dispatch::ProtoHarness;
use crate::tests_proto_documents::doc_rpc;

fn sess_rpc(op: &str) -> String {
    format!("tearleads.engine.v1.EngineDocumentSessionService/{op}")
}

fn open_doc_session(
    h: &mut ProtoHarness,
    local_id: &str,
    container_id: &str,
    document_kind: &str,
    seed: &str,
    initial_text: &str,
) -> TestRes<OpenDocumentSessionResponse> {
    let mut req = OpenDocumentSessionRequest::default();
    req.local_id = local_id.to_owned();
    req.runtime_peer_seed = seed.to_owned();
    req.user_id = Some("user-1".to_owned());
    req.container_id = Some(container_id.to_owned());
    req.organization_id = Some("org-sess".to_owned());
    req.document_kind = Some(document_kind.to_owned());
    req.create_if_missing = true;
    req.initial_text = Some(initial_text.to_owned());
    if document_kind == "contact" {
        req.initial_fields
            .insert("firstName".to_owned(), "Ada".to_owned());
        req.initial_fields
            .insert("lastName".to_owned(), "Lovelace".to_owned());
    }
    h.call(&sess_rpc("OpenDocumentSession"), &req)
}

fn stage_splice_text(
    h: &mut ProtoHarness,
    local_id: &str,
    pos: u64,
    delete_len: u64,
    insert: &str,
) -> TestRes<ApplyDocumentSessionEditResponse> {
    h.call(
        &sess_rpc("ApplyDocumentSessionEdit"),
        &ApplyDocumentSessionEditRequest {
            local_id: local_id.to_owned(),
            operation: Some(
                apply_document_session_edit_request::Operation::EditOperation(
                    ApplySessionEditOperation {
                        edit: Some(DocumentSessionEdit {
                            edit: Some(document_session_edit::Edit::SpliceText(
                                SpliceTextSessionEdit {
                                    pos,
                                    delete_len,
                                    insert: insert.to_owned(),
                                    encoding: TextSpliceEncoding::Unicode.into(),
                                },
                            )),
                        }),
                        commit_mode: DocumentSessionCommitMode::StageOnly.into(),
                        user_id: Some("user-1".to_owned()),
                    },
                ),
            ),
            encryption: None,
        },
    )
}

#[test]
fn proto_sessions_open_edit_stage_flush_and_close() -> TestRes {
    let mut h = ProtoHarness::open_migrated()?;
    let _ = boot_root(&mut h, "root-s1", "org-sess")?;
    let _ = create_child(&mut h, "root-s1", "org-sess", "ctr-s1", "Notes", true)?;

    let opened = open_doc_session(
        &mut h,
        "sess-doc-1",
        "ctr-s1",
        "contact",
        "seed-s1",
        "Hello world",
    )?;
    let snap = opened.snapshot.ok_or("missing snapshot")?;
    assert_eq!(snap.created, Some(true));
    assert_eq!(snap.title, "Ada Lovelace");
    assert_eq!(
        snap.structured_fields.get("firstName").map(String::as_str),
        Some("Ada")
    );
    assert_eq!(snap.text, "Hello world");
    assert_eq!(
        snap.write_access,
        i32::from(DocumentSessionWriteAccess::Writable)
    );
    assert!(snap.can_write);

    let staged = stage_splice_text(&mut h, "sess-doc-1", 6, 5, "Proto")?;
    let staged_snap = staged.snapshot.ok_or("missing staged snapshot")?;
    assert_eq!(staged_snap.text, "Hello Proto");
    assert!(staged_snap.unsaved_local_edits);
    assert_eq!(staged_snap.persisted, Some(false));

    let mut blocked_save = SaveDocumentRequest::default();
    blocked_save.local_id = "sess-doc-1".to_owned();
    blocked_save.runtime_peer_seed = "seed-s1".to_owned();
    blocked_save.text = Some("overwrite".to_owned());
    let save_blocked = h.expect_err_message(
        &doc_rpc("SaveDocument"),
        &blocked_save,
        ErrorCode::InvalidArgument,
    )?;
    assert!(
        save_blocked.contains("unsaved_session_edits"),
        "got: {save_blocked}"
    );

    let close_blocked = h.expect_err_message(
        &sess_rpc("CloseDocumentSession"),
        &CloseDocumentSessionRequest {
            local_id: "sess-doc-1".to_owned(),
            discard_unsaved: false,
        },
        ErrorCode::InvalidArgument,
    )?;
    assert!(
        close_blocked.contains("unsaved_session_edits"),
        "got: {close_blocked}"
    );

    let flushed: ApplyDocumentSessionEditResponse = h.call(
        &sess_rpc("ApplyDocumentSessionEdit"),
        &ApplyDocumentSessionEditRequest {
            local_id: "sess-doc-1".to_owned(),
            operation: Some(apply_document_session_edit_request::Operation::Action(
                DocumentSessionAction::Flush.into(),
            )),
            encryption: None,
        },
    )?;
    let flushed_snap = flushed.snapshot.ok_or("missing flushed snapshot")?;
    assert!(!flushed_snap.unsaved_local_edits);
    assert_eq!(flushed_snap.persisted, Some(true));

    let closed: CloseDocumentSessionResponse = h.call(
        &sess_rpc("CloseDocumentSession"),
        &CloseDocumentSessionRequest {
            local_id: "sess-doc-1".to_owned(),
            discard_unsaved: false,
        },
    )?;
    assert!(closed.closed);
    assert!(!closed.discarded_unsaved_edits);
    Ok(())
}

fn build_sample_batch_edit() -> DocumentSessionEdit {
    let mut patch = HashMap::new();
    patch.insert(
        "firstName".to_owned(),
        NullableStringValue {
            value: Some("Grace".to_owned()),
        },
    );
    patch.insert(
        "lastName".to_owned(),
        NullableStringValue {
            value: Some("Hopper".to_owned()),
        },
    );
    let mut row_fields = HashMap::new();
    row_fields.insert("k".to_owned(), "v".to_owned());
    DocumentSessionEdit {
        edit: Some(document_session_edit::Edit::Batch(BatchSessionEdit {
            edits: vec![
                DocumentSessionEdit {
                    edit: Some(document_session_edit::Edit::SetText(SetTextSessionEdit {
                        text: "second body".to_owned(),
                    })),
                },
                DocumentSessionEdit {
                    edit: Some(document_session_edit::Edit::PatchFields(
                        PatchFieldsSessionEdit { patch },
                    )),
                },
                DocumentSessionEdit {
                    edit: Some(document_session_edit::Edit::SetField(SetFieldSessionEdit {
                        key: "nickname".to_owned(),
                        value: Some("proto".to_owned()),
                    })),
                },
                DocumentSessionEdit {
                    edit: Some(document_session_edit::Edit::SetIcon(SetIconSessionEdit {
                        icon: Some("lucide:book".to_owned()),
                    })),
                },
                DocumentSessionEdit {
                    edit: Some(document_session_edit::Edit::UpsertRow(
                        UpsertRowSessionEdit {
                            row_id: "r1".to_owned(),
                            fields: row_fields,
                            replace_all_fields: true,
                            user_id: Some("u-1".to_owned()),
                            at: None,
                        },
                    )),
                },
            ],
        })),
    }
}

#[test]
fn proto_sessions_batch_edits_and_history_inspection() -> TestRes {
    let mut h = ProtoHarness::open_migrated()?;
    let _ = boot_root(&mut h, "root-s2", "org-sess")?;
    let _ = create_child(&mut h, "root-s2", "org-sess", "ctr-s2", "Notes", true)?;
    let _ = open_doc_session(
        &mut h,
        "sess-doc-2",
        "ctr-s2",
        "contact",
        "seed-s2a",
        "first",
    )?;
    let _: CloseDocumentSessionResponse = h.call(
        &sess_rpc("CloseDocumentSession"),
        &CloseDocumentSessionRequest {
            local_id: "sess-doc-2".to_owned(),
            discard_unsaved: false,
        },
    )?;
    let _ = open_doc_session(
        &mut h,
        "sess-doc-2",
        "ctr-s2",
        "contact",
        "seed-s2b",
        "first",
    )?;

    let batched: ApplyDocumentSessionEditResponse = h.call(
        &sess_rpc("ApplyDocumentSessionEdit"),
        &ApplyDocumentSessionEditRequest {
            local_id: "sess-doc-2".to_owned(),
            operation: Some(
                apply_document_session_edit_request::Operation::EditOperation(
                    ApplySessionEditOperation {
                        edit: Some(build_sample_batch_edit()),
                        commit_mode: DocumentSessionCommitMode::Immediate.into(),
                        user_id: Some("u-1".to_owned()),
                    },
                ),
            ),
            encryption: None,
        },
    )?;
    let snap = batched.snapshot.ok_or("missing batched snapshot")?;
    assert_eq!(snap.title, "proto");
    assert_eq!(
        snap.structured_fields.get("firstName").map(String::as_str),
        Some("Grace")
    );
    assert_eq!(
        snap.structured_fields.get("lastName").map(String::as_str),
        Some("Hopper")
    );
    assert_eq!(
        snap.structured_fields.get("nickname").map(String::as_str),
        Some("proto")
    );
    assert_eq!(snap.text, "second body");
    assert_eq!(snap.icon.as_deref(), Some("lucide:book"));
    assert_eq!(snap.rows.len(), 1);

    let mut hist_req = InspectDocumentHistoryRequest::default();
    hist_req.local_id = "sess-doc-2".to_owned();
    hist_req.stop_index = Some(1);
    hist_req.include_diff = true;
    hist_req.include_founding_update = true;
    hist_req.include_blame = Some(true);
    let history: InspectDocumentHistoryResponse =
        h.call(&sess_rpc("InspectDocumentHistory"), &hist_req)?;
    assert_eq!(history.stop_count, 2);
    assert_eq!(history.view.ok_or("missing view")?.text, "second body");
    assert!(history.diff.is_some());
    assert!(history.founding_update.is_some());
    assert!(history.blame.is_some());

    let mut empty_req = InspectDocumentHistoryRequest::default();
    empty_req.local_id = "empty-snap".to_owned();
    empty_req.snapshot_bytes = Some(Vec::new());
    empty_req.include_diff = false;
    empty_req.include_founding_update = true;
    let empty_snapshot: InspectDocumentHistoryResponse =
        h.call(&sess_rpc("InspectDocumentHistory"), &empty_req)?;
    assert_eq!(empty_snapshot.stop_count, 0);
    assert!(empty_snapshot.founding_update.is_none());
    Ok(())
}
