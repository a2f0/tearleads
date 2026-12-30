//! A file that waits on a note whose edits were refused: its user may only read the
//! note, as far as the device knows.

use serde_json::json;
use tearleads_client::repos::attachments::list_pending_attachments;
use tearleads_client::repos::documents::{
    DocumentSyncFailure, WRITE_ACCESS_DENIED_REFUSAL_CODE, get_document, upsert_document,
};
use tearleads_engine::sync::projections_wire::{
    DecodedDocumentProjectionItem, HeldProjectionCitations,
    decode_document_writer_projections_batch,
};

use crate::documents::tests_child_projection_fixtures::{Reader, build_shared_container_fixture};
use crate::host_bridge::{HostRng, HostStoragePort};
use crate::queries::tests_query_ops::exec_sql;
use crate::session_state::WasmEngineState;
use crate::sync::tests_live_sync::{
    CTR_ID, DOC_ID, ORG_ID, RUNTIME_SEED, setup_authed_engine, start_authed_engine,
};
use crate::sync::tests_live_sync_fixtures::{
    DocProjectionFixture, LiveActor, build_doc_projection_fixture,
    build_doc_projection_for_container, call_ok, install_credentials_with_foreign_signer,
};
use crate::test_host::NativeCallbackHost;
use crate::tests::test_blob_key_b64;

use super::{AttachmentHttpTrace, drive_attachment_sync_http, seed_pending_attachment_doc};

pub(crate) const LOCAL_ID: &str = "local-att-1";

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

/// A restarted device with a waiting file on a note whose signed projection
/// grants this user only `"read"`, even if the unsigned SQLite listing row still
/// says `listing_level`.
pub(crate) fn read_only_refused_device(
    listing_level: &str,
) -> (NativeCallbackHost, WasmEngineState, DocProjectionFixture) {
    let (host, mut state, bob) = setup_authed_engine(false);
    let alice = LiveActor::new(19, ORG_ID, "alice-owner", "dev-alice");
    install_credentials_with_foreign_signer(&host, &mut state, &bob, &alice, RUNTIME_SEED);
    let fixture = {
        let mut rng = HostRng::new(&host);
        let ctr = build_shared_container_fixture(
            &mut rng,
            ORG_ID,
            CTR_ID,
            None,
            None,
            &alice.author,
            &[Reader::Admin(&alice.target), Reader::Read(&bob.target)],
        );
        build_doc_projection_for_container(&mut rng, ORG_ID, CTR_ID, &ctr, None, DOC_ID, &alice)
    };
    let _ =
        seed_pending_attachment_doc(&host, &mut state, LOCAL_ID, b"Bob's file", "att-refused-1");
    set_level(&host, listing_level);
    let mut state = start_authed_engine(&host, &bob, false);
    install_credentials_with_foreign_signer(&host, &mut state, &bob, &alice, RUNTIME_SEED);
    let _ = call_ok(
        &host,
        &mut state,
        "installBlobKey",
        &json!({ "blobKeyBase64": test_blob_key_b64(), "blobNamespace": "ns-attach-live" }),
    );
    (host, state, fixture)
}

#[test]
fn a_reader_gets_new_files_while_an_own_one_waits() {
    // Verified read-only projection must hold uploads back whether the unsigned
    // SQLite listing column says `"read"` or is still stale/spoofed `"write"`.
    for listing_level in ["read", "write"] {
        let (host, mut state, fixture) = read_only_refused_device(listing_level);
        let _ = call_ok(
            &host,
            &mut state,
            "syncRequestAttachmentSync",
            &json!({ "localId": LOCAL_ID, "documentId": DOC_ID }),
        );
        let (trace, _) = drive_attachment_sync_http(&host, &mut state, &fixture.projection);
        let steps = &trace.seen_steps;
        assert!(
            steps.contains(&"list_attachments"),
            "{listing_level}: {steps:?}"
        );
        assert!(!sends_a_file(&trace), "{listing_level}: {steps:?}");
        assert_eq!(waiting_files(&host), 1, "{listing_level}");
    }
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

fn clear_queued_text_edits(host: &NativeCallbackHost) {
    exec_sql(
        host,
        r#"DELETE FROM "document_history_updates" WHERE local_id = 'local-att-1' AND origin = 'outbox'"#,
        Vec::new(),
    );
    exec_sql(
        host,
        r#"UPDATE "document_history_updates"
           SET update_id = NULL, partial_start_version_vector = NULL, partial_end_version_vector = NULL
           WHERE local_id = 'local-att-1'"#,
        Vec::new(),
    );
}

/// If only a waiting file remains on a restored note (no queued text edit),
/// uploading the file clears `write_access_denied` too.
#[test]
fn an_attachment_only_note_clears_refusal_once_sent() {
    let (host, mut state, _actor, fixture) = refused_device();
    clear_queued_text_edits(&host);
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

/// Without restarting the engine, a cached read-only projection in the live
/// executor must not prevent an attachment-only refused note from fetching the
/// restored write projection, uploading its waiting file, and clearing refusal.
#[test]
fn a_live_cached_attachment_only_note_recovers_without_restart() {
    let (host, mut state, actor) = setup_authed_engine(true);
    let alice = LiveActor::new(23, ORG_ID, "alice-cached", "dev-alice-cached");
    let read_fixture = {
        let mut rng = HostRng::new(&host);
        let ctr = build_shared_container_fixture(
            &mut rng,
            ORG_ID,
            CTR_ID,
            None,
            None,
            &alice.author,
            &[Reader::Admin(&alice.target), Reader::Read(&actor.target)],
        );
        build_doc_projection_for_container(&mut rng, ORG_ID, CTR_ID, &ctr, None, DOC_ID, &alice)
    };
    let batch = decode_document_writer_projections_batch(
        &read_fixture.projection,
        &[DOC_ID.to_owned()],
        &HeldProjectionCitations::default(),
    )
    .unwrap();
    let DecodedDocumentProjectionItem::Projection {
        projection: cached_read_proj,
        ..
    } = &batch.results[0]
    else {
        panic!("expected decoded read-only projection");
    };
    let write_fixture = build_doc_projection_fixture(&host, ORG_ID, CTR_ID, DOC_ID, &actor);
    let _ = call_ok(
        &host,
        &mut state,
        "installBlobKey",
        &json!({ "blobKeyBase64": test_blob_key_b64(), "blobNamespace": "ns-attach-live" }),
    );
    let _ =
        seed_pending_attachment_doc(&host, &mut state, LOCAL_ID, b"Bob's file", "att-refused-1");
    clear_queued_text_edits(&host);
    set_level(&host, "read");

    // Prime the live executor cache with the read-only projection (no restart).
    state
        .sync
        .as_mut()
        .unwrap()
        .executor
        .as_mut()
        .unwrap()
        .prime_verified_doc_projection(DOC_ID.to_owned(), cached_read_proj.clone());

    let _ = call_ok(
        &host,
        &mut state,
        "syncRequestAttachmentSync",
        &json!({ "localId": LOCAL_ID, "documentId": DOC_ID }),
    );
    let (trace, _) = drive_attachment_sync_http(&host, &mut state, &write_fixture.projection);
    assert!(sends_a_file(&trace), "{:?}", trace.seen_steps);
    assert_eq!(waiting_files(&host), 0);
    let note = get_document(&mut HostStoragePort::new(&host), "documents", LOCAL_ID);
    assert_eq!(
        note.unwrap().unwrap().sync_failure,
        DocumentSyncFailure::None
    );
}
