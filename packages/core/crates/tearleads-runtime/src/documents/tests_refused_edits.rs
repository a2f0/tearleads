//! Which work a launch asks for again while edits are refused, because their user
//! may only read the note.

#![allow(clippy::unwrap_used)]

use serde_json::json;
use tearleads_client::execution::HostEffect;
use tearleads_client::repos::document_listing_revalidations::{
    DocumentListingRevalidation, request_document_listing_revalidations,
};
use tearleads_client::repos::document_runtime::record_attachment_slots;
use tearleads_client::repos::documents::{
    BLOB_BYTES_MISSING_REFUSAL_CODE, DocumentSyncFailure, WRITE_ACCESS_DENIED_REFUSAL_CODE,
    get_document, replace_document_container_links, upsert_document,
};
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, SettledTailOrigin, append_history_updates,
};
use tearleads_core::hash::sha256_bytes;
use tearleads_engine::blobs::BlobStorePort as _;
use tearleads_engine::crdt::document_shape::{
    DocumentAttachment, add_document_attachments, initialize_document_kind,
};
use tearleads_engine::crdt::{create_document_with_peer_id, encode_base64, export_updates_since};
use tearleads_engine::sync::hex_lower;
use zeroize::Zeroizing;

use crate::host_bridge::{EngineHostCallbacks, HostRng, HostStoragePort};
use crate::queries::tests_query_ops::exec_sql;
use crate::session_state::{InstalledBlobEncryption, SyncHostDeps, WasmEngineState};
use crate::sync::tests_live_sync::{CTR_ID, DOC_ID, ORG_ID, setup_authed_engine};
use crate::sync::tests_live_sync_fixtures::build_doc_projection_fixture;
use crate::sync::tests_wave8b_runtime::{init_authed_sync, seed_doc_row};
use crate::test_host::{NativeCallbackHost, deliver_http_json_proto, find_send_http_effect};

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

fn seed_history_row(
    storage: &mut HostStoragePort<'_, NativeCallbackHost>,
    local_id: &str,
    id: &str,
    update_data: String,
    state: HistoryUpdateState,
) {
    let row = DocumentHistoryUpdate {
        id: id.to_owned(),
        app_kind: "documents".to_owned(),
        local_id: local_id.to_owned(),
        update_data,
        created_at: NOW.to_owned(),
        state,
    };
    append_history_updates(storage, &[row]).unwrap();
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
        Work::SendEdit => seed_history_row(
            &mut storage,
            NOTE,
            "queued:update-1",
            "AA==".to_owned(),
            HistoryUpdateState::QueuedLocal {
                update_id: "update-1".to_owned(),
                rekey_count: 0,
                partial: None,
            },
        ),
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

fn install_test_blob_key(state: &mut WasmEngineState) {
    state.blob_encryption = Some(InstalledBlobEncryption::new(
        Zeroizing::new([0x42; 32]),
        "scope-a".to_owned(),
    ));
}

fn setup_hint_repair_state() -> (NativeCallbackHost, WasmEngineState) {
    let host = NativeCallbackHost::open_memory().unwrap();
    let mut state = WasmEngineState::new();
    init_authed_sync(&host, &mut state);
    install_test_blob_key(&mut state);
    seed_doc_row(&host, NOTE, DOCUMENT, "vv-1");
    (host, state)
}

fn assert_attachment_lane_queued_for(
    state: &WasmEngineState,
    local_id: &str,
    document_id: &str,
    ctx: &str,
) {
    let queued = format!("{:?}", state.sync.as_ref().unwrap().engine.scheduler());
    assert!(
        queued.contains(&format!(
            "AttachmentSync {{ local_id: \"{local_id}\", document_id: \"{document_id}\" }}"
        )),
        "{ctx}: {queued}"
    );
}

fn start_hint_repair_pass(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    local_id: &str,
    doc_id: &str,
) -> Vec<HostEffect> {
    let runtime = state.sync.as_mut().unwrap();
    runtime
        .engine
        .mark_attachment_repair_check(doc_id.to_owned());
    runtime
        .engine
        .request_attachment_sync(local_id.to_owned(), doc_id.to_owned());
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
        host,
        &mut deps,
        &admitted,
        local_id,
        doc_id,
        &mut effects,
    );
    assert!(
        !runtime.engine.has_attachment_repair_check(doc_id),
        "start_live_attachment_sync must consume the hint flag into the pass"
    );
    effects
}

#[test]
fn interrupted_hint_only_repair_pass_preserves_repair_check_on_requeue() {
    let (host, mut state) = setup_hint_repair_state();
    let mut effects = start_hint_repair_pass(&host, &mut state, NOTE, DOCUMENT);
    let runtime = state.sync.as_mut().unwrap();
    runtime.cancel_inflight_http(&host, &mut effects);
    assert!(
        runtime.engine.has_attachment_repair_check(DOCUMENT),
        "interrupted repair pass must re-arm the hint-only repair check"
    );
    assert_attachment_lane_queued_for(
        &state,
        NOTE,
        DOCUMENT,
        "interrupted repair pass must requeue AttachmentSync",
    );
}

fn seed_held_hint_repair_note(host: &NativeCallbackHost, state: &WasmEngineState, local_id: &str) {
    let payload = b"held repair attachment bytes";
    let sha = hex_lower(&sha256_bytes(payload));
    seed_doc_row(host, local_id, DOC_ID, "vv-1");
    let doc = create_document_with_peer_id(81).unwrap();
    initialize_document_kind(&doc, "note").unwrap();
    let att = DocumentAttachment {
        slot_id: "slot-1".to_owned(),
        name: "slot-1.bin".to_owned(),
        mime_type: Some("application/octet-stream".to_owned()),
        byte_length: payload.len() as u64,
        content_sha256: sha.clone(),
    };
    add_document_attachments(&doc, &[att]).unwrap();
    let encoded = encode_base64(&export_updates_since(&doc, None).unwrap());
    let mut storage = HostStoragePort::new(host);
    seed_history_row(
        &mut storage,
        local_id,
        "hist-synced-held-1",
        encoded,
        HistoryUpdateState::SettledTail {
            origin: SettledTailOrigin::Remote,
            rekey_count: 0,
        },
    );
    state
        .blob_encryption
        .as_ref()
        .unwrap()
        .open_store(host)
        .unwrap()
        .write_blob("local-slot-1", payload)
        .unwrap();
    let len = payload.len();
    exec_sql(
        host,
        &format!(
            r#"INSERT INTO "document_attachment_blob_projection"
                 (local_id, slot_id, blob_id, storage_key, mime_type, byte_length, content_sha256, updated_at)
               VALUES ('{local_id}', 'slot-1', '55555555-5555-4555-8555-555555555501', 'local-slot-1',
                       'application/octet-stream', {len}, '{sha}', '{NOW}')"#
        ),
        Vec::new(),
    );
    exec_sql(
        host,
        &format!(
            r#"INSERT INTO "local_intents"
                 (id, lane, intent_type, subject_id, local_id, target_container_id, sync_status, created_at, updated_at)
               VALUES ('move-held-1', 'document.placement', 'document.move', '{DOC_ID}', '{local_id}', '{CTR_ID}', 'pending', '{NOW}', '{NOW}')"#
        ),
        Vec::new(),
    );
    exec_sql(
        host,
        &format!(
            r#"INSERT INTO "document_intent_link_targets" (intent_id, container_id, operation)
               VALUES ('move-held-1', '{CTR_ID}', 'link')"#
        ),
        Vec::new(),
    );
}

fn broken_listing_json() -> serde_json::Value {
    json!({ "attachments": [{
        "bindingId": "bind-broken-1",
        "blobId": "55555555-5555-4555-8555-555555555501",
        "slotId": "slot-1",
        "previousBindingId": null,
        "documentManifestHash": "a".repeat(64),
        "bindingEvent": { "eventId": "ev-1", "eventHash": "b".repeat(64) },
        "writeHeader": { "headerHash": "c".repeat(64) },
        "blobKekTargets": { "blobKeyTargetHash": "d".repeat(64), "targets": [] },
        "writeAuthorization": { "blobKeyTargetHash": "d".repeat(64) },
        "contentKeyBundle": { "contentKeyEpoch": 1 },
        "bytesMissing": true,
    }] })
}

#[test]
fn held_hint_only_repair_resumes_after_waiting_move_clears() {
    let (host, mut state, actor) = setup_authed_engine(true);
    install_test_blob_key(&mut state);
    let fixture = build_doc_projection_fixture(&host, ORG_ID, CTR_ID, DOC_ID, &actor);
    let local_id = "local-held-repair";
    seed_held_hint_repair_note(&host, &state, local_id);
    assert!(
        tearleads_client::repos::waiting_moves::document_waits_for_move(
            &mut HostStoragePort::new(&host),
            local_id,
            DOC_ID,
        )
        .unwrap(),
        "seeded move intent must hold document writes"
    );

    let effects = start_hint_repair_pass(&host, &mut state, local_id, DOC_ID);
    let broken_listing = broken_listing_json();
    let mut next_http = effects.iter().find_map(|eff| match eff {
        HostEffect::SendHttp {
            request_id,
            request,
        } => Some((*request_id, request.url.clone())),
        _ => None,
    });
    let (mut saw_held_listing, mut saw_rearmed_while_held, mut saw_stage_after_move) =
        (false, false, false);
    for _ in 0..10 {
        let Some((rid, url)) = next_http.take() else {
            break;
        };
        let waits = tearleads_client::repos::waiting_moves::document_waits_for_move(
            &mut HostStoragePort::new(&host),
            local_id,
            DOC_ID,
        )
        .unwrap();
        if waits {
            assert!(
                !url.ends_with("/blobs/stages/multipart"),
                "staged while held"
            );
        }
        if url.ends_with("/blobs/stages/multipart") {
            saw_stage_after_move = true;
            break;
        }
        let body = if url.ends_with("/documents/writer-projections/query") {
            &fixture.projection
        } else if url.ends_with(&format!("/documents/{DOC_ID}/attachments")) {
            saw_held_listing |= waits;
            &broken_listing
        } else {
            panic!("unexpected HTTP during held repair pass: {url}");
        };
        let step = deliver_http_json_proto(&host, &mut state, rid, 200, body);
        saw_rearmed_while_held |= waits
            && saw_held_listing
            && state
                .sync
                .as_ref()
                .unwrap()
                .engine
                .has_attachment_repair_check(DOC_ID);
        next_http = find_send_http_effect(&step).map(|http| (http.request_id, http.url.clone()));
    }
    assert!(saw_held_listing && saw_rearmed_while_held && saw_stage_after_move);
}
