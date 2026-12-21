//! A file that waits on a note whose edits were refused: its user may only read the
//! note, as far as the device knows.

use serde_json::json;
use tearleads_client::repos::attachments::list_pending_attachments;
use tearleads_client::repos::documents::{
    DocumentSyncFailure, WRITE_ACCESS_DENIED_REFUSAL_CODE, get_document, upsert_document,
};

use crate::host_bridge::HostStoragePort;
use crate::session_state::WasmEngineState;
use crate::test_host::NativeCallbackHost;
use crate::tests::test_blob_key_b64;
use crate::tests_live_sync::{CTR_ID, DOC_ID, ORG_ID, setup_authed_engine, start_authed_engine};
use crate::tests_live_sync_fixtures::{
    DocProjectionFixture, LiveActor, build_doc_projection_fixture, call_ok,
};
use crate::tests_query_ops::exec_sql;

use super::{AttachmentHttpTrace, drive_attachment_sync_http, seed_pending_attachment_doc};

const LOCAL_ID: &str = "local-att-1";

/// The level of the note as a listing gives it.
fn set_level(host: &NativeCallbackHost, level: &str) {
    let mut storage = HostStoragePort::new(host);
    let mut note = get_document(&mut storage, "documents", LOCAL_ID)
        .unwrap()
        .unwrap();
    level.clone_into(&mut note.effective_access_level);
    note.sync_failure = DocumentSyncFailure::Failed {
        code: Some(WRITE_ACCESS_DENIED_REFUSAL_CODE.to_owned()),
        message: "refused".to_owned(),
        attempted_at: "2026-12-20T00:00:00.000Z".to_owned(),
    };
    assert!(upsert_document(&mut storage, &note).unwrap());
}

/// A restarted device with a waiting file on a note that its user may only read.
fn refused_device() -> (
    NativeCallbackHost,
    WasmEngineState,
    LiveActor,
    DocProjectionFixture,
) {
    let (host, mut state, actor) = setup_authed_engine(true);
    let fixture = build_doc_projection_fixture(&host, ORG_ID, CTR_ID, DOC_ID, &actor);
    let _ =
        seed_pending_attachment_doc(&host, &mut state, LOCAL_ID, b"Bob's file", "att-refused-1");
    set_level(&host, "read");
    let mut state = start_authed_engine(&host, &actor, true);
    let _ = call_ok(
        &host,
        &mut state,
        "installBlobKey",
        &json!({ "blobKeyBase64": test_blob_key_b64(), "blobNamespace": "ns-attach-live" }),
    );
    (host, state, actor, fixture)
}

fn waiting_files(host: &NativeCallbackHost) -> usize {
    list_pending_attachments(&mut HostStoragePort::new(host), LOCAL_ID)
        .unwrap()
        .len()
}

fn sends_a_file(trace: &AttachmentHttpTrace) -> bool {
    ["multipart_init", "part_put", "bind"]
        .iter()
        .any(|step| trace.seen_steps.contains(step))
}

#[test]
fn a_reader_gets_new_files_while_an_own_one_waits() {
    let (host, mut state, _actor, fixture) = refused_device();
    let _ = call_ok(
        &host,
        &mut state,
        "syncRequestAttachmentSync",
        &json!({ "localId": LOCAL_ID, "documentId": DOC_ID }),
    );
    let (trace, _) = drive_attachment_sync_http(&host, &mut state, &fixture.projection);
    let steps = &trace.seen_steps;
    assert!(steps.contains(&"list_attachments"), "{steps:?}");
    assert!(!sends_a_file(&trace), "{steps:?}");
    assert_eq!(waiting_files(&host), 1);
}

/// The note goes first: its pass reads the folder and finds that its user may write.
#[test]
fn a_waiting_file_is_sent_once_its_user_may_write_again() {
    let (host, mut state, _actor, fixture) = refused_device();
    set_level(&host, "write");
    let _ = call_ok(
        &host,
        &mut state,
        "syncRequestDocumentSync",
        &json!({ "localId": LOCAL_ID, "documentId": DOC_ID }),
    );
    let (trace, _) = drive_attachment_sync_http(&host, &mut state, &fixture.projection);
    assert!(sends_a_file(&trace), "{:?}", trace.seen_steps);
    assert_eq!(waiting_files(&host), 0);
    let note = get_document(&mut HostStoragePort::new(&host), "documents", LOCAL_ID);
    assert_eq!(
        note.unwrap().unwrap().sync_failure,
        DocumentSyncFailure::None
    );
}

/// If only a waiting file remains on a restored note (no queued text edit),
/// uploading the file clears `write_access_denied` too.
#[test]
fn an_attachment_only_note_clears_refusal_once_sent() {
    let (host, mut state, _actor, fixture) = refused_device();
    exec_sql(
        &host,
        r#"DELETE FROM "document_history_updates" WHERE local_id = 'local-att-1' AND origin = 'outbox'"#,
        Vec::new(),
    );
    exec_sql(
        &host,
        r#"UPDATE "document_history_updates"
           SET update_id = NULL, partial_start_version_vector = NULL, partial_end_version_vector = NULL
           WHERE local_id = 'local-att-1'"#,
        Vec::new(),
    );
    set_level(&host, "write");
    let _ = call_ok(
        &host,
        &mut state,
        "syncRequestAttachmentSync",
        &json!({ "localId": LOCAL_ID, "documentId": DOC_ID }),
    );
    let (trace, _) = drive_attachment_sync_http(&host, &mut state, &fixture.projection);
    assert!(sends_a_file(&trace), "{:?}", trace.seen_steps);
    assert_eq!(waiting_files(&host), 0);
    let note = get_document(&mut HostStoragePort::new(&host), "documents", LOCAL_ID);
    assert_eq!(
        note.unwrap().unwrap().sync_failure,
        DocumentSyncFailure::None
    );
}
