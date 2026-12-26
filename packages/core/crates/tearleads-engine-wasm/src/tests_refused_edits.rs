//! Which work a launch asks for again while edits are refused, because their user
//! may only read the note.

#![allow(clippy::unwrap_used)]

use tearleads_client::execution::HostEffect;
use tearleads_client::repos::document_discovery::{
    DocumentListingRevalidation, request_document_listing_revalidations,
};
use tearleads_client::repos::document_runtime::record_attachment_slots;
use tearleads_client::repos::documents::{
    BLOB_BYTES_MISSING_REFUSAL_CODE, DocumentSyncFailure, WRITE_ACCESS_DENIED_REFUSAL_CODE,
    get_document, replace_document_container_links, upsert_document,
};
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, append_history_updates,
};

use crate::host_bridge::{EngineHostCallbacks, HostRng, HostStoragePort};
use crate::session_state::{InstalledBlobEncryption, SyncHostDeps, WasmEngineState};
use crate::sync_effects::AttachmentSyncOpState;
use crate::sync_requeue::HeldWrites;
use crate::test_host::NativeCallbackHost;
use crate::tests_query_ops::exec_sql;
use crate::tests_wave8b_runtime::{init_authed_sync, seed_doc_row};
use tearleads_engine::sync::step_attach::AttachmentSyncStepMachine;
use zeroize::Zeroizing;

const NOW: &str = "2026-12-20T00:00:00.000Z";
const NOTE: &str = "note-1";
const DOCUMENT: &str = "doc-1";

/// What the note has to do.
#[derive(Debug, Clone, Copy)]
enum Work {
    SendEdit,
    SendFile,
    ReadText,
    FetchFile,
}

/// Whether a launch asks for `work` on a note that a listing gives `level` access
/// to, and whose last pass failed with `code`.
fn is_asked_for(work: Work, level: &str, code: Option<&str>) -> bool {
    let host = NativeCallbackHost::open_memory().unwrap();
    let mut state = WasmEngineState::new();
    init_authed_sync(&host, &mut state);
    seed_doc_row(&host, NOTE, DOCUMENT, "vv-1");
    let mut storage = HostStoragePort::new(&host);
    let mut note = get_document(&mut storage, "documents", NOTE)
        .unwrap()
        .unwrap();
    level.clone_into(&mut note.effective_access_level);
    if let Some(code) = code {
        note.sync_failure = DocumentSyncFailure::Failed {
            code: Some(code.to_owned()),
            message: "refused".to_owned(),
            attempted_at: NOW.to_owned(),
        };
    }
    assert!(upsert_document(&mut storage, &note).unwrap());
    match work {
        Work::SendEdit => append_history_updates(
            &mut storage,
            &[DocumentHistoryUpdate {
                id: "queued:update-1".to_owned(),
                app_kind: "documents".to_owned(),
                local_id: NOTE.to_owned(),
                update_data: "AA==".to_owned(),
                created_at: NOW.to_owned(),
                state: HistoryUpdateState::QueuedLocal {
                    update_id: "update-1".to_owned(),
                    rekey_count: 0,
                    partial: None,
                },
            }],
        )
        .unwrap(),
        Work::SendFile => exec_sql(
            &host,
            r#"INSERT INTO "document_pending_attachments" (local_id, slot_id, storage_key, name, mime_type, byte_length, content_sha256, created_at, requeued)
               VALUES ('note-1', 'slot-1', 'blob-1', 'photo.png', 'image/png', 512, 'aa', '2026-12-20T00:00:00.000Z', 0)"#,
            Vec::new(),
        ),
        Work::ReadText => {
            replace_document_container_links(&mut storage, DOCUMENT, &["ctr-1"], NOW).unwrap();
            let owed = DocumentListingRevalidation {
                local_id: NOTE.to_owned(),
                document_id: DOCUMENT.to_owned(),
                advertised_update_count: 2,
                advertised_access_epoch: 1,
                revision: "rev-1".to_owned(),
                requested_at: NOW.to_owned(),
            };
            request_document_listing_revalidations(&mut storage, &[owed]).unwrap();
        }
        Work::FetchFile => {
            let slots = ["slot-1".to_owned()];
            let recorded =
                record_attachment_slots(&mut storage, "documents", NOTE, DOCUMENT, &slots, NOW);
            assert!(recorded.unwrap());
        }
    }

    let runtime = state.sync.as_mut().unwrap();
    let expected_lane = match work {
        Work::SendEdit => {
            runtime.enqueue_durable_outbound_syncs(&mut storage, &mut HostRng::new(&host), false);
            format!("DocumentSync {{ local_id: \"{NOTE}\", document_id: \"{DOCUMENT}\" }}")
        }
        Work::SendFile => {
            runtime.enqueue_durable_outbound_syncs(&mut storage, &mut HostRng::new(&host), false);
            format!("AttachmentSync {{ local_id: \"{NOTE}\", document_id: \"{DOCUMENT}\" }}")
        }
        Work::ReadText => {
            runtime.enqueue_durable_discovery_syncs(&mut storage);
            format!("DocumentSync {{ local_id: \"{NOTE}\", document_id: \"{DOCUMENT}\" }}")
        }
        Work::FetchFile => {
            runtime.enqueue_durable_discovery_syncs(&mut storage);
            format!("AttachmentSync {{ local_id: \"{NOTE}\", document_id: \"{DOCUMENT}\" }}")
        }
    };
    let queued = format!("{:?}", runtime.engine.scheduler());
    queued.contains(&expected_lane)
}

const REFUSED: Option<&str> = Some(WRITE_ACCESS_DENIED_REFUSAL_CODE);

/// The level of a listing is unsigned. It only decides when to ask: the pass itself
/// sends nothing that the verified folder does not allow.
#[test]
fn a_refused_edit_or_file_waits_until_a_listing_gives_write_again() {
    for work in [Work::SendEdit, Work::SendFile] {
        assert!(!is_asked_for(work, "read", REFUSED), "{work:?}");
        assert!(is_asked_for(work, "write", REFUSED), "{work:?}");
        assert!(is_asked_for(work, "admin", REFUSED), "{work:?}");
    }
}

#[test]
fn new_text_and_files_reach_a_reader_whose_edit_was_refused() {
    for work in [Work::ReadText, Work::FetchFile] {
        assert!(is_asked_for(work, "read", REFUSED), "{work:?}");
    }
}

const MISSING_BLOB: Option<&str> = Some(BLOB_BYTES_MISSING_REFUSAL_CODE);

#[test]
fn blob_bytes_missing_keeps_edits_files_reads_and_hydration_eligible_on_launch() {
    for work in [
        Work::SendEdit,
        Work::SendFile,
        Work::ReadText,
        Work::FetchFile,
    ] {
        assert!(is_asked_for(work, "write", MISSING_BLOB), "{work:?}");
    }
    for work in [Work::ReadText, Work::FetchFile] {
        assert!(is_asked_for(work, "read", MISSING_BLOB), "{work:?}");
    }
}

/// Any other failure waits for another reason to sync, as before.
#[test]
fn another_failure_is_not_tried_again_by_a_launch() {
    for work in [
        Work::SendEdit,
        Work::SendFile,
        Work::ReadText,
        Work::FetchFile,
    ] {
        assert!(!is_asked_for(work, "write", Some("quota")), "{work:?}");
        assert!(is_asked_for(work, "write", None), "{work:?}");
    }
}

fn setup_hint_repair_state() -> (NativeCallbackHost, WasmEngineState) {
    let host = NativeCallbackHost::open_memory().unwrap();
    let mut state = WasmEngineState::new();
    init_authed_sync(&host, &mut state);
    state.blob_encryption = Some(InstalledBlobEncryption::new(
        Zeroizing::new([0x42; 32]),
        "scope-a".to_owned(),
    ));
    seed_doc_row(&host, NOTE, DOCUMENT, "vv-1");
    state
        .sync
        .as_mut()
        .unwrap()
        .engine
        .mark_attachment_repair_check(DOCUMENT.to_owned());
    (host, state)
}

fn assert_attachment_lane_queued(state: &WasmEngineState, ctx: &str) {
    let queued = format!("{:?}", state.sync.as_ref().unwrap().engine.scheduler());
    assert!(
        queued.contains(&format!(
            "AttachmentSync {{ local_id: \"{NOTE}\", document_id: \"{DOCUMENT}\" }}"
        )),
        "{ctx}: {queued}"
    );
}

#[test]
fn interrupted_hint_only_repair_pass_preserves_repair_check_on_requeue() {
    let (host, mut state) = setup_hint_repair_state();
    let runtime = state.sync.as_mut().unwrap();
    runtime
        .engine
        .request_attachment_sync(NOTE.to_owned(), DOCUMENT.to_owned());
    let admitted = runtime
        .engine
        .scheduler_mut()
        .admit_next(host.now_ms())
        .expect("attachment lane admitted");

    let mut effects: Vec<HostEffect> = Vec::new();
    let mut deps = SyncHostDeps {
        blob_encryption: state.blob_encryption.as_ref(),
        editing_sessions: &mut state.editing_sessions,
    };
    let _ = runtime.start_live_attachment_sync(
        &host,
        &mut deps,
        &admitted,
        NOTE,
        DOCUMENT,
        &mut effects,
    );
    assert!(
        !runtime.engine.has_attachment_repair_check(DOCUMENT),
        "start_live_attachment_sync consumes the repair flag into the in-flight machine"
    );

    runtime.cancel_inflight_http(&host, &mut effects);
    assert!(
        runtime.engine.has_attachment_repair_check(DOCUMENT),
        "interrupted repair pass must re-arm the hint-only repair check"
    );
    assert_attachment_lane_queued(
        &state,
        "interrupted repair pass must requeue AttachmentSync",
    );
}

#[test]
fn held_hint_only_repair_resumes_after_waiting_move_clears() {
    let (host, mut state) = setup_hint_repair_state();
    let held = HeldWrites::of_attachments(&AttachmentSyncOpState {
        request_id: 1,
        admitted_key: format!("blob:{DOCUMENT}"),
        admitted_token: 1,
        local_id: NOTE.to_owned(),
        document_id: DOCUMENT.to_owned(),
        machine: AttachmentSyncStepMachine::new(NOTE, DOCUMENT)
            .with_check_repair(true)
            .with_hydrate_only(false),
        cancelled: false,
    });
    assert!(held.is_none(), "unheld machine produces no HeldWrites");

    // Simulate a held attachment pass resuming once its waiting move clears.
    let runtime = state.sync.as_mut().unwrap();
    runtime.note_held_writes(Some(HeldWrites::for_attachments_test(NOTE, DOCUMENT)));
    runtime.resume_writes_after_moves(&host);
    assert_attachment_lane_queued(
        &state,
        "hint-only held repair must re-enqueue AttachmentSync after move clears",
    );
}
