//! Regression tests for attachment-only write-access downgrade (when
//! `sync_failure` is still `None`), 403 upload verification, and live-vs-removed
//! slot detection during read-only hydration.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{HttpPort, HttpRequest, SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::attachments::{
    PendingAttachmentRecord, list_pending_attachments, upsert_pending_attachment,
};
use tearleads_client::repos::document_runtime::{
    record_attachment_slots, restore_attachment_slots,
};
use tearleads_client::repos::documents::{
    BLOB_BYTES_MISSING_REFUSAL_CODE, DocumentSyncFailure, WRITE_ACCESS_DENIED_REFUSAL_CODE,
    get_document, set_document_sync_failure,
};
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, SettledTailOrigin, append_history_updates,
};
use tearleads_core::hash::sha256_bytes;
use tearleads_sqlite::NativeSqliteConnection;

use crate::blobs::{MemoryBlobStore, PureRustBulkCrypto};
use crate::crdt::document_shape::{
    DocumentAttachment, add_document_attachments, initialize_document_kind,
    remove_document_attachments,
};
use crate::crdt::{
    create_document_with_peer_id, encode_base64, encode_version_vector, export_updates_since,
};
use crate::sync::tests::sync_container_query_helpers::encode_document_query_response;
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, SplitMixRng, authed_mock_client, signer_keys_for, status_resp,
};
use crate::test_support::FixedClock;

use crate::sync::SyncError;
use crate::sync::documents::tail_settlement::reconstruct_document_from_storage;
use crate::sync::hex_lower;
use crate::sync::keys::content_key_signer_fixture::{DOC, SIGNED_AT};
use crate::sync::proj::projections_wire::HeldProjectionCitations;
use crate::sync::steps::attach::step_attach::AttachmentSyncStepMachine;
use crate::sync::steps::doc::step_doc_refused_fixtures::Note;
use crate::sync::steps::doc::step_doc_refused_group_tests::{
    GroupReply, LOCAL, run_attachment_group_pass, world,
};
use crate::sync::steps::repair::step_repair_stale_tests::lane_of;
use crate::sync::steps::step_http::run_step_machine_blocking_with_blobs;
use crate::sync::steps::step_machine_repair_tests::seed_typed_places_from_projection;
use crate::sync::transport::lane_ports::SyncLanePorts;
use crate::sync::trust::served_organization_tests::DOCUMENT;

pub(in crate::sync) const CLOCK: FixedClock = FixedClock(1_775_044_800_000);

fn run_attach_machine<H: HttpPort>(
    exec: &mut crate::sync::runner::executor::DefaultSyncLaneExecutor,
    storage: &mut NativeSqliteConnection,
    blobs: &mut MemoryBlobStore,
    http: &mut H,
    machine: &mut AttachmentSyncStepMachine,
    rng_seed: u64,
    now_iso: &str,
) -> Result<(), SyncError> {
    let mut client = authed_mock_client(http, &CLOCK);
    let mut rng = SplitMixRng(rng_seed);
    let mut held = HeldProjectionCitations::default();
    let mut ports = SyncLanePorts::new(
        storage,
        &mut client,
        &PureRustBulkCrypto,
        &mut rng,
        &mut held,
    );
    run_step_machine_blocking_with_blobs(exec, &mut ports, blobs, now_iso, |d, i| {
        machine.step(d, i)
    })
}

pub(in crate::sync) fn replace_loro_slots(
    storage: &mut NativeSqliteConnection,
    local_id: &str,
    slots: &[(&str, &[u8])],
) {
    let del = SqlQuery {
        sql: r#"DELETE FROM "document_history_updates" WHERE local_id = ?1"#.to_owned(),
        bindings: vec![SqlValue::Text(local_id.to_owned())],
    };
    let _ = storage.exec(&del).unwrap();
    let doc = create_document_with_peer_id(81).unwrap();
    initialize_document_kind(&doc, "note").unwrap();
    if !slots.is_empty() {
        let items: Vec<DocumentAttachment> = slots
            .iter()
            .map(|(slot_id, data)| DocumentAttachment {
                slot_id: (*slot_id).to_owned(),
                name: format!("{slot_id}.bin"),
                mime_type: Some("application/octet-stream".to_owned()),
                byte_length: data.len() as u64,
                content_sha256: hex_lower(&sha256_bytes(data)),
            })
            .collect();
        add_document_attachments(&doc, &items).unwrap();
    }
    let bytes = export_updates_since(&doc, None).unwrap();
    let row = DocumentHistoryUpdate {
        id: "hist-synced-1".to_owned(),
        app_kind: "documents".to_owned(),
        local_id: local_id.to_owned(),
        update_data: encode_base64(&bytes),
        created_at: SIGNED_AT.to_owned(),
        state: HistoryUpdateState::SettledTail {
            origin: SettledTailOrigin::Remote,
            rekey_count: 0,
        },
    };
    append_history_updates(storage, &[row]).unwrap();
}

pub(in crate::sync) fn seed_unfailed_pending_attachment(
    storage: &mut NativeSqliteConnection,
    blobs: &mut MemoryBlobStore,
    local_id: &str,
    slot_id: &str,
    data: &[u8],
) {
    let key = format!("blob-{slot_id}");
    blobs.insert_raw(&key, data.to_vec());
    let pending = PendingAttachmentRecord {
        upload: None,
        requeued: false,
        mime_type: Some("application/octet-stream".to_owned()),
        byte_length: i64::try_from(data.len()).unwrap(),
        slot_id: slot_id.to_owned(),
        name: format!("{slot_id}.bin"),
        storage_key: key,
        local_id: local_id.to_owned(),
        created_at: SIGNED_AT.to_owned(),
        content_sha256: hex_lower(&sha256_bytes(data)),
    };
    upsert_pending_attachment(storage, &pending).unwrap();
}

struct AttachOutcome {
    result: Result<(), SyncError>,
    init_posts: usize,
    attach_lists: usize,
    proj_reads: usize,
}

fn run_note_attach(
    note: &mut Note,
    blobs: &mut MemoryBlobStore,
    states: &[&Value],
    refuse_init: bool,
) -> AttachOutcome {
    if let Some(first) = states.first() {
        seed_typed_places_from_projection(
            &mut note.device.storage,
            "documents",
            note.device.local_id,
            first,
        );
    }
    let (mut init_posts, mut attach_lists, mut proj_reads) = (0usize, 0usize, 0usize);
    let mut http = DynamicMockHttp::new(|req: &HttpRequest| {
        if req.url.ends_with("/documents/writer-projections/query") {
            let state = states[proj_reads.min(states.len() - 1)];
            proj_reads += 1;
            return encode_document_query_response(state);
        }
        if req.url.ends_with("/blobs/stages/multipart") {
            init_posts += 1;
            if refuse_init {
                return status_resp(
                    403,
                    &json!({ "code": "write_access_denied", "error": "Forbidden" }),
                );
            }
        }
        if req.url.ends_with(&format!("/documents/{DOC}/attachments")) {
            attach_lists += 1;
            return status_resp(200, &json!({ "attachments": [] }));
        }
        status_resp(404, &json!({ "error": "not found" }))
    });
    let mut machine = AttachmentSyncStepMachine::new(note.device.local_id, DOC);
    let result = run_attach_machine(
        &mut note.device.exec,
        &mut note.device.storage,
        blobs,
        &mut http,
        &mut machine,
        0xA77A,
        SIGNED_AT,
    );
    drop(http);
    AttachOutcome {
        result,
        init_posts,
        attach_lists,
        proj_reads,
    }
}

fn unfailed_attachment_note(own: &[u8], remote: &[u8]) -> (Note, Value, Value, MemoryBlobStore) {
    let mut note = Note::new();
    let write_folder = note.share(&note.folder.created.clone(), "write");
    let read_folder = note.share(&write_folder, "read");
    let write_proj = note.at(&write_folder);
    let read_proj = note.at(&read_folder);
    let mut blobs = MemoryBlobStore::new();
    let local_id = note.device.local_id;
    replace_loro_slots(
        &mut note.device.storage,
        local_id,
        &[("slot-own", own), ("slot-remote", remote)],
    );
    seed_unfailed_pending_attachment(
        &mut note.device.storage,
        &mut blobs,
        local_id,
        "slot-own",
        own,
    );
    (note, write_proj, read_proj, blobs)
}

/// When a Loro update naming an attachment slot synced before downgrade (leaving
/// `queued_history_updates` empty and `sync_failure == None`), `AttachmentSync`
/// must verify read-only access, persist `write_access_denied`, skip uploads,
/// and still hydrate remote attachments.
#[test]
fn attachment_only_downgrade_with_no_prior_failure_hydrates_and_records_refusal() {
    let (mut note, _write_proj, read_proj, mut blobs) = unfailed_attachment_note(b"own", b"remote");
    let local_id = note.device.local_id;
    assert_eq!(note.stored_reason(), None);

    let out = run_note_attach(&mut note, &mut blobs, &[&read_proj], false);
    out.result.unwrap();
    assert_eq!(out.init_posts, 0);
    assert!(
        out.attach_lists >= 1,
        "hydration must still list remote attachments"
    );
    assert_eq!(
        note.stored_reason().as_deref(),
        Some(WRITE_ACCESS_DENIED_REFUSAL_CODE)
    );
    assert_eq!(
        list_pending_attachments(&mut note.device.storage, local_id)
            .unwrap()
            .len(),
        1
    );
}

/// When an attachment upload starts from a stale write projection and hits 403
/// (`sync_failure == None`), `AttachmentSync` re-fetches a fresh verified
/// projection: if read-only, it records `write_access_denied` and hydrates
/// cleanly; if still writable, it hydrates and propagates the 403 without
/// storing `write_access_denied`.
#[test]
fn attachment_upload_403_verifies_fresh_projection_before_recording_refusal() {
    for downgraded in [true, false] {
        let (mut note, write_proj, read_proj, mut blobs) =
            unfailed_attachment_note(b"own-bytes", b"remote-bytes");
        let next_proj = if downgraded { &read_proj } else { &write_proj };
        let local_id = note.device.local_id;

        let out = run_note_attach(&mut note, &mut blobs, &[&write_proj, next_proj], true);
        assert_eq!(out.init_posts, 1, "downgraded={downgraded}");
        assert_eq!(out.proj_reads, 2, "downgraded={downgraded}");
        assert!(
            out.attach_lists >= 1,
            "hydration must still run (downgraded={downgraded})"
        );
        assert_eq!(
            list_pending_attachments(&mut note.device.storage, local_id)
                .unwrap()
                .len(),
            1
        );
        if downgraded {
            out.result.unwrap();
            assert_eq!(
                note.stored_reason().as_deref(),
                Some(WRITE_ACCESS_DENIED_REFUSAL_CODE)
            );
        } else {
            assert!(matches!(
                out.result, Err(SyncError::HttpStatus(http)) if http.status == 403));
            assert_eq!(note.stored_reason(), None);
        }
    }
}

fn assert_upload_403_records_write_access_denied(
    note: &mut Note,
    blobs: &mut MemoryBlobStore,
    write_proj: &Value,
    read_proj: &Value,
) {
    let out = run_note_attach(note, blobs, &[write_proj, read_proj], true);
    out.result.unwrap();
    assert_eq!(out.init_posts, 1);
    assert_eq!(out.proj_reads, 2);
    assert!(out.attach_lists >= 1);
    assert_eq!(
        note.stored_reason().as_deref(),
        Some(WRITE_ACCESS_DENIED_REFUSAL_CODE)
    );
}

/// If a pre-upload write-access check from a cached read-only projection
/// resolves to `Held` and enters upload, a subsequent 403 on upload must still
/// run post-refusal verification, record `write_access_denied`, and hydrate.
#[test]
fn pre_upload_cached_check_held_still_verifies_upload_403() {
    let (mut note, write_proj, read_proj, mut blobs) =
        unfailed_attachment_note(b"own-bytes", b"remote-bytes");
    note.device
        .exec
        .insert_verified_doc_projection(DOC.to_owned(), read_proj.clone());
    assert_upload_403_records_write_access_denied(&mut note, &mut blobs, &write_proj, &read_proj);
}

#[test]
fn blob_bytes_missing_is_overwritten_by_attachment_upload_403_write_access_denied() {
    let (mut note, write_proj, read_proj, mut blobs) =
        unfailed_attachment_note(b"own-bytes", b"remote-bytes");
    let local_id = note.device.local_id;
    let missing = DocumentSyncFailure::Failed {
        code: Some(BLOB_BYTES_MISSING_REFUSAL_CODE.to_owned()),
        message: "Blob bytes not found".to_owned(),
        attempted_at: SIGNED_AT.to_owned(),
    };
    assert!(
        set_document_sync_failure(
            &mut note.device.storage,
            "documents",
            local_id,
            &missing,
            SIGNED_AT
        )
        .unwrap()
    );
    assert_upload_403_records_write_access_denied(&mut note, &mut blobs, &write_proj, &read_proj);
}

fn append_slot_removal(storage: &mut NativeSqliteConnection, local_id: &str, slot_id: &str) {
    let recon = reconstruct_document_from_storage(storage, "documents", local_id, 82).unwrap();
    let before = encode_version_vector(&recon.doc);
    remove_document_attachments(&recon.doc, &[slot_id]).unwrap();
    let delta = export_updates_since(&recon.doc, Some(&before)).unwrap();
    append_history_updates(
        storage,
        &[DocumentHistoryUpdate {
            id: format!("hist-remove-{slot_id}"),
            app_kind: "documents".to_owned(),
            local_id: local_id.to_owned(),
            update_data: encode_base64(&delta),
            created_at: SIGNED_AT.to_owned(),
            state: HistoryUpdateState::SettledTail {
                origin: SettledTailOrigin::Remote,
                rekey_count: 0,
            },
        }],
    )
    .unwrap();
}

/// When a remote writer removes and detaches an attachment on a read-only note
/// (zero local edits, zero pending uploads), a reader's `DocumentSync` and
/// `AttachmentSync` passes must prune the stale `document_recorded_attachment_slots`
/// row via read-only `GET /attachments` without refreshing write groups, posting
/// `detach`, or storing a false `write_access_denied` refusal.
#[test]
fn remote_attachment_removal_on_read_only_note_prunes_slot_without_refusal() {
    let mut w = world(false);
    let (alice, bob) = (w.org.alice.actor(), w.org.bob.actor());
    let mut lane = lane_of(&bob);
    for (identity, key) in signer_keys_for(&[&alice, &bob]) {
        lane.register_trusted_signer_key(identity, key).unwrap();
    }
    replace_loro_slots(&mut w.org.storage, LOCAL, &[("slot-remote", b"remote")]);
    record_attachment_slots(
        &mut w.org.storage,
        "documents",
        LOCAL,
        DOCUMENT,
        &["slot-remote".to_owned()],
        SIGNED_AT,
    )
    .unwrap();
    // Warm verified org/group policies once so subsequent passes only touch
    // `/principals/{ADMINS}` if write-group refresh is triggered.
    let (warmup, _, _) = run_attachment_group_pass(
        &mut lane,
        &mut w.org.storage,
        &w.note,
        &w.before,
        GroupReply::Current,
        false,
    );
    warmup.unwrap();
    append_slot_removal(&mut w.org.storage, LOCAL, "slot-remote");

    // DocumentSync must not treat the remotely removed slot as refused local work.
    let (doc_res, doc_group_reads, _) = run_attachment_group_pass(
        &mut lane,
        &mut w.org.storage,
        &w.note,
        &w.before,
        GroupReply::Status(503),
        false,
    );
    doc_res.unwrap();
    assert_eq!(doc_group_reads, 0);
    assert_eq!(
        get_document(&mut w.org.storage, "documents", LOCAL)
            .unwrap()
            .unwrap()
            .sync_failure,
        DocumentSyncFailure::None
    );

    // AttachmentSync reconciles `GET /attachments` read-only, prunes the stale
    // recorded slot, never refreshes write groups, and leaves `sync_failure == None`.
    let (att_res, att_group_reads, att_lists) = run_attachment_group_pass(
        &mut lane,
        &mut w.org.storage,
        &w.note,
        &w.before,
        GroupReply::Status(503),
        true,
    );
    att_res.unwrap();
    assert_eq!(att_group_reads, 0);
    assert_eq!(att_lists, 1);
    assert_eq!(
        restore_attachment_slots(&mut w.org.storage, "documents", LOCAL, DOCUMENT).unwrap(),
        Vec::<String>::new()
    );
    assert_eq!(
        get_document(&mut w.org.storage, "documents", LOCAL)
            .unwrap()
            .unwrap()
            .sync_failure,
        DocumentSyncFailure::None
    );

    // Subsequent AttachmentSync pass needs neither group refresh nor GET /attachments.
    let (res2, group_reads2, lists2) = run_attachment_group_pass(
        &mut lane,
        &mut w.org.storage,
        &w.note,
        &w.before,
        GroupReply::Status(503),
        true,
    );
    res2.unwrap();
    assert_eq!(group_reads2, 0);
    assert_eq!(lists2, 0);
}

#[path = "step_attach_repair_tests.rs"]
mod repair_tests;

#[path = "step_attach_repair_durable_tests.rs"]
mod repair_durable_tests;

#[path = "step_attach_repair_access_tests.rs"]
mod repair_access_tests;
