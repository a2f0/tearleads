//! An edit that names the version it was made for, through the page's protocol.

use tearleads_proto::engine::v1::{
    ApplyDocumentSessionEditRequest, ApplyDocumentSessionEditResponse, ApplySessionEditOperation,
    DocumentSessionCommitMode, DocumentSessionEdit, DocumentSessionSnapshot,
    ListSliceRevisionsRequest, ListSliceRevisionsResponse, OpenDocumentSessionRequest,
    OpenDocumentSessionResponse, SetTextSessionEdit, apply_document_session_edit_request,
    document_session_edit,
};
use tearleads_proto::v1::ErrorCode;

use crate::containers::tests_proto_containers::TestRes;
use crate::tests_proto_dispatch::ProtoHarness;

const NOTE: &str = "note";

fn set_text_request(text: &str, base: &str) -> ApplyDocumentSessionEditRequest {
    let edit = DocumentSessionEdit {
        edit: Some(document_session_edit::Edit::SetText(SetTextSessionEdit {
            text: text.to_owned(),
        })),
    };
    let operation = ApplySessionEditOperation {
        edit: Some(edit),
        commit_mode: DocumentSessionCommitMode::Immediate.into(),
        user_id: Some("user-1".to_owned()),
        base_version: Some(base.to_owned()),
    };
    ApplyDocumentSessionEditRequest {
        local_id: NOTE.to_owned(),
        operation: Some(apply_document_session_edit_request::Operation::EditOperation(operation)),
        encryption: None,
    }
}

fn set_text(h: &mut ProtoHarness, text: &str, base: &str) -> TestRes<DocumentSessionSnapshot> {
    let answer: ApplyDocumentSessionEditResponse = h.call(
        "tearleads.engine.v1.EngineDocumentSessionService/ApplyDocumentSessionEdit",
        &set_text_request(text, base),
    )?;
    answer.snapshot.ok_or_else(|| "no snapshot".into())
}

/// Two tabs share one session, and the second has not heard of the first's edit.
#[test]
fn a_tab_learns_that_its_edit_was_made_for_an_older_version() -> TestRes {
    let mut h = ProtoHarness::open_migrated()?;
    let mut open = OpenDocumentSessionRequest::default();
    NOTE.clone_into(&mut open.local_id);
    "seed".clone_into(&mut open.runtime_peer_seed);
    open.create_if_missing = true;
    open.initial_text = Some("Milk.".to_owned());
    let opened: OpenDocumentSessionResponse = h.call(
        "tearleads.engine.v1.EngineDocumentSessionService/OpenDocumentSession",
        &open,
    )?;
    let seen = opened
        .snapshot
        .as_ref()
        .ok_or("no snapshot")?
        .version_vector
        .clone();

    let first = set_text(&mut h, "Monday. Milk.", &seen)?;
    assert!(!first.overtaken);
    assert_eq!(first.persisted, Some(true));

    let before_overtaken: ListSliceRevisionsResponse = h.call(
        "tearleads.engine.v1.EngineSliceService/ListSliceRevisions",
        &ListSliceRevisionsRequest {},
    )?;
    let second = set_text(&mut h, "Milk. Bread.", &seen)?;
    let after_overtaken: ListSliceRevisionsResponse = h.call(
        "tearleads.engine.v1.EngineSliceService/ListSliceRevisions",
        &ListSliceRevisionsRequest {},
    )?;
    assert!(second.overtaken);
    assert_eq!(second.text, "Monday. Milk.");
    assert_eq!(second.persisted, Some(false));
    assert_eq!(second.queued_update_id, None);
    assert_eq!(second.version_vector, first.version_vector);
    assert_eq!(before_overtaken.revisions, after_overtaken.revisions);

    let again = set_text(&mut h, "Monday. Milk. Bread.", &second.version_vector)?;
    assert!(!again.overtaken);
    assert_eq!(again.text, "Monday. Milk. Bread.");

    let empty_err = h.expect_err_message(
        "tearleads.engine.v1.EngineDocumentSessionService/ApplyDocumentSessionEdit",
        &set_text_request("Milk.", ""),
        ErrorCode::InvalidArgument,
    )?;
    assert!(empty_err.contains("baseVersion"), "got: {empty_err}");
    Ok(())
}
