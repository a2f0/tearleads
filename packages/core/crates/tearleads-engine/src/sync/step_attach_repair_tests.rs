//! Engine-level step-machine tests for holder-side missing-blob repair
//! (`step_attach_repair`), covering transient-error retryability, uncoded 409
//! conflict verification, local corruption / pending-upload / already-replaced
//! skips, `attachment_document_changed` requeueing, and mixed-slot refusal
//! settlement.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{HttpHeader, HttpMethod, HttpRequest, HttpResponse};
use tearleads_client::repos::attachments::{
    AttachmentBlobProjectionRecord, list_attachment_blob_projections,
    upsert_attachment_blob_projection,
};
use tearleads_client::repos::documents::{
    DocumentSyncFailure, WRITE_ACCESS_DENIED_REFUSAL_CODE, get_document, set_document_sync_failure,
};
use tearleads_core::hash::sha256_bytes;

use crate::blobs::{BlobStorePort, MemoryBlobStore, PureRustBulkCrypto};
use crate::sync_container_query_helpers::encode_document_query_response;
use crate::sync_container_test_helpers::{
    DynamicMockHttp, SplitMixRng, authed_mock_client, status_resp,
};
use crate::test_support::make_bind_ack_from_request;

use super::super::content_key_signer_fixture::{DOC, SIGNED_AT};
use super::super::projections_wire::HeldProjectionCitations;
use super::super::step_attach::AttachmentSyncStepMachine;
use super::super::step_doc_refused_fixtures::Note;
use super::super::step_http::run_step_machine_blocking_with_blobs;
use super::super::step_machine_repair_tests::seed_typed_places_from_projection;
use super::super::{SyncError, hex_lower};
use super::{CLOCK, replace_loro_slots, seed_unfailed_pending_attachment};

pub(super) const BROKEN_BINDING: &str = "bind-broken-1";
pub(super) const BROKEN_BLOB: &str = "55555555-5555-4555-8555-555555555501";
const OTHER_BINDING: &str = "bind-other-2";
const OTHER_BLOB: &str = "55555555-5555-4555-8555-555555555502";
pub(super) const PAYLOAD: &[u8] = b"repairable attachment payload bytes";

pub(super) fn dummy_summary(
    slot_id: &str,
    binding_id: &str,
    blob_id: &str,
    bytes_missing: bool,
) -> Value {
    json!({
        "bindingId": binding_id,
        "blobId": blob_id,
        "slotId": slot_id,
        "previousBindingId": Value::Null,
        "documentManifestHash": "a".repeat(64),
        "bindingEvent": { "eventId": "ev-1", "eventHash": "b".repeat(64) },
        "writeHeader": { "headerHash": "c".repeat(64) },
        "blobKekTargets": { "blobKeyTargetHash": "d".repeat(64), "targets": [] },
        "writeAuthorization": { "blobKeyTargetHash": "d".repeat(64) },
        "contentKeyBundle": { "contentKeyEpoch": 1 },
        "bytesMissing": bytes_missing,
    })
}

pub(super) fn multipart_stage_resp(req: &HttpRequest) -> HttpResponse {
    let body: Value = serde_json::from_slice(&req.body).unwrap();
    let first = &body["firstParts"][0];
    status_resp(
        201,
        &json!({
            "stageId": "stage-repair-1",
            "uploadId": "upload-repair-1",
            "organizationId": body["organizationId"],
            "byteLength": body["byteLength"],
            "sha256": body["sha256"],
            "completed": false,
            "expiresAt": "2026-04-02T01:00:00.000Z",
            "uploadedParts": [],
            "partUploads": [{
                "partNumber": first["partNumber"],
                "byteLength": first["byteLength"],
                "contentMd5": first["contentMd5"],
                "source": {
                    "kind": "signed-url",
                    "url": "https://r2.example.test/repair-part/1",
                    "expiresAt": "2026-04-02T01:00:00.000Z"
                }
            }]
        }),
    )
}

pub(super) fn bind_ack_resp(req: &HttpRequest) -> (String, Option<String>, HttpResponse) {
    let blob_id = req
        .url
        .split("/blobs/")
        .nth(1)
        .unwrap()
        .split("/attachment-bindings")
        .next()
        .unwrap()
        .to_owned();
    let payload: Value = serde_json::from_slice(&req.body).unwrap();
    let prev = payload["body"]["expectedBindingId"]
        .as_str()
        .map(str::to_owned);
    let ack = make_bind_ack_from_request(&payload, &blob_id);
    (blob_id, prev, status_resp(200, &ack))
}

pub(super) fn seed_held_slot(
    note: &mut Note,
    blobs: &mut MemoryBlobStore,
    slot: &str,
    blob_id: &str,
    bytes: &[u8],
) {
    let storage_key = format!("local-{slot}");
    blobs.write_blob(&storage_key, bytes).unwrap();
    let rec = AttachmentBlobProjectionRecord {
        local_id: note.device.local_id.to_owned(),
        slot_id: slot.to_owned(),
        blob_id: Some(blob_id.to_owned()),
        storage_key,
        mime_type: Some("application/octet-stream".to_owned()),
        byte_length: i64::try_from(bytes.len()).unwrap(),
        content_sha256: hex_lower(&sha256_bytes(bytes)),
        updated_at: SIGNED_AT.to_owned(),
        detached_at: None,
    };
    upsert_attachment_blob_projection(&mut note.device.storage, &rec).unwrap();
}

pub(super) struct RepairRun {
    pub(super) result: Result<(), SyncError>,
    pub(super) needs_retry: bool,
    pub(super) stage_posts: usize,
    pub(super) part_puts: usize,
    pub(super) bind_posts: usize,
    pub(super) bound_blob_id: Option<String>,
    pub(super) bound_prev_id: Option<String>,
}

pub(super) fn run_repair_pass(
    note: &mut Note,
    blobs: &mut MemoryBlobStore,
    proj: &Value,
    mut on_req: impl FnMut(&HttpRequest) -> Option<HttpResponse>,
) -> RepairRun {
    let (mut stage_posts, mut part_puts, mut bind_posts) = (0, 0, 0);
    let (mut bound_blob_id, mut bound_prev_id) = (None, None);
    let mut http = DynamicMockHttp::new(|req: &HttpRequest| {
        if let Some(custom) = on_req(req) {
            return custom;
        }
        if req.url.ends_with("/documents/writer-projections/query") {
            return encode_document_query_response(proj);
        }
        if req.url.ends_with("/blobs/stages/multipart") {
            stage_posts += 1;
            return multipart_stage_resp(req);
        }
        if req.method == HttpMethod::Put && req.url.contains("repair-part") {
            part_puts += 1;
            let headers = vec![HttpHeader {
                name: "etag".into(),
                value: "\"etag-1\"".into(),
            }];
            return HttpResponse {
                status: 200,
                headers,
                body: Vec::new(),
            };
        }
        if req.method == HttpMethod::Post && req.url.ends_with("/attachment-bindings") {
            bind_posts += 1;
            let (blob_id, prev, resp) = bind_ack_resp(req);
            bound_blob_id = Some(blob_id);
            bound_prev_id = prev;
            return resp;
        }
        status_resp(404, &json!({ "error": format!("unexpected {}", req.url) }))
    });
    let mut client = authed_mock_client(&mut http, &CLOCK);
    let mut rng = SplitMixRng(0x5245);
    let mut held = HeldProjectionCitations::default();
    let mut machine =
        AttachmentSyncStepMachine::new(note.device.local_id, DOC).with_check_repair(true);
    let result = run_step_machine_blocking_with_blobs(
        &mut note.device.exec,
        &mut note.device.storage,
        blobs,
        &mut client,
        &PureRustBulkCrypto,
        &mut rng,
        &mut held,
        SIGNED_AT,
        |deps, incoming| machine.step(deps, incoming),
    );
    let needs_retry = machine.needs_repair_retry();
    drop(http);
    RepairRun {
        result,
        needs_retry,
        stage_posts,
        part_puts,
        bind_posts,
        bound_blob_id,
        bound_prev_id,
    }
}

pub(super) fn broken_listing() -> HttpResponse {
    status_resp(
        200,
        &json!([dummy_summary("slot-1", BROKEN_BINDING, BROKEN_BLOB, true)]),
    )
}

pub(super) fn writable_repair_note() -> (Note, Value, Value, MemoryBlobStore) {
    let mut note = Note::new();
    let write_folder = note.share(&note.folder.created.clone(), "write");
    let proj = note.at(&write_folder);
    seed_typed_places_from_projection(
        &mut note.device.storage,
        "documents",
        note.device.local_id,
        &proj,
    );
    let mut blobs = MemoryBlobStore::new();
    replace_loro_slots(
        &mut note.device.storage,
        note.device.local_id,
        &[("slot-1", PAYLOAD)],
    );
    seed_held_slot(&mut note, &mut blobs, "slot-1", BROKEN_BLOB, PAYLOAD);
    (note, write_folder, proj, blobs)
}

pub(super) fn run_broken_repair_pass(
    note: &mut Note,
    blobs: &mut MemoryBlobStore,
    proj: &Value,
) -> RepairRun {
    run_repair_pass(note, blobs, proj, |req| {
        req.url
            .ends_with(&format!("/documents/{DOC}/attachments"))
            .then(broken_listing)
    })
}

pub(super) fn run_part_put_status_pass(
    note: &mut Note,
    blobs: &mut MemoryBlobStore,
    proj: &Value,
    status: u16,
    error: &str,
) -> RepairRun {
    run_repair_pass(note, blobs, proj, |req| {
        if req.url.ends_with(&format!("/documents/{DOC}/attachments")) {
            return Some(broken_listing());
        }
        if req.method == HttpMethod::Put && req.url.contains("repair-part") {
            return Some(status_resp(status, &json!({ "error": error })));
        }
        None
    })
}

#[test]
fn transient_503_on_part_put_keeps_repair_retryable_and_completes_next_pass() {
    let (mut note, _wf, proj, mut blobs) = writable_repair_note();

    let pass1 = run_part_put_status_pass(&mut note, &mut blobs, &proj, 503, "R2 unavailable");
    assert!(matches!(pass1.result, Err(SyncError::HttpStatus(ref h)) if h.status == 503));
    assert!(
        pass1.needs_retry,
        "transient failure must preserve repair retry"
    );
    assert_eq!(pass1.stage_posts, 1);

    let pass2 = run_broken_repair_pass(&mut note, &mut blobs, &proj);
    pass2.result.unwrap();
    assert!(!pass2.needs_retry);
    assert_eq!(pass2.stage_posts, 1);
    assert_eq!(pass2.part_puts, 1);
    assert_eq!(pass2.bind_posts, 1);
    assert_eq!(pass2.bound_prev_id.as_deref(), Some(BROKEN_BINDING));
    let new_blob = pass2.bound_blob_id.as_deref().unwrap();
    let rows =
        list_attachment_blob_projections(&mut note.device.storage, note.device.local_id).unwrap();
    assert_eq!(rows[0].blob_id.as_deref(), Some(new_blob));

    // A buggy API still reporting the same broken binding is skipped in this session.
    let stale_listing = status_resp(
        200,
        &json!([dummy_summary("slot-1", BROKEN_BINDING, new_blob, true)]),
    );
    let pass3 = run_repair_pass(&mut note, &mut blobs, &proj, |req| {
        req.url
            .ends_with(&format!("/documents/{DOC}/attachments"))
            .then(|| stale_listing.clone())
    });
    pass3.result.unwrap();
    assert_eq!(pass3.stage_posts, 0);
}

#[test]
fn uncoded_409_bind_verifies_relist_before_absorbing_or_failing() {
    // Case A: re-list shows another holder already replaced the broken binding -> absorbed.
    let (mut note, _wf, proj, mut blobs) = writable_repair_note();

    let mut list_calls = 0usize;
    let absorbed = run_repair_pass(&mut note, &mut blobs, &proj, |req| {
        if req.url.ends_with(&format!("/documents/{DOC}/attachments")) {
            list_calls += 1;
            return Some(if list_calls <= 2 {
                broken_listing()
            } else {
                status_resp(
                    200,
                    &json!([dummy_summary("slot-1", OTHER_BINDING, OTHER_BLOB, false)]),
                )
            });
        }
        if req.method == HttpMethod::Post && req.url.ends_with("/attachment-bindings") {
            return Some(status_resp(
                409,
                &json!({ "error": "Attachment slot changed concurrently" }),
            ));
        }
        None
    });
    absorbed.result.unwrap();
    assert_eq!(list_calls, 3);
    assert!(!absorbed.needs_retry);

    // Case B: re-list shows the same broken binding is STILL missing -> 409 propagates!
    let (mut note2, _wf2, proj2, mut blobs2) = writable_repair_note();

    let mut list_calls2 = 0usize;
    let propagated = run_repair_pass(&mut note2, &mut blobs2, &proj2, |req| {
        if req.url.ends_with(&format!("/documents/{DOC}/attachments")) {
            list_calls2 += 1;
            return Some(broken_listing());
        }
        if req.method == HttpMethod::Post && req.url.ends_with("/attachment-bindings") {
            return Some(status_resp(
                409,
                &json!({ "error": "Blob stage has expired" }),
            ));
        }
        None
    });
    assert!(matches!(propagated.result, Err(SyncError::HttpStatus(ref h)) if h.status == 409));
    assert_eq!(list_calls2, 3);
    assert!(
        !propagated.needs_retry,
        "permanent non-race 409 must not re-arm repair retry"
    );
    // TLP-05-R14: a permanent failure still marks the broken binding attempted
    // for this session so later hints/listings do not re-upload the whole blob.
    let repeat_after_perm = run_broken_repair_pass(&mut note2, &mut blobs2, &proj2);
    repeat_after_perm.result.unwrap();
    assert_eq!(repeat_after_perm.stage_posts, 0);
}

#[test]
fn corrupt_file_pending_upload_and_already_replaced_binding_skip_repair_upload() {
    // 1. Corrupt local file (digest mismatch) is skipped cleanly.
    let (mut note, write_folder, proj, mut blobs) = writable_repair_note();
    blobs
        .write_blob("local-slot-1", b"corrupted bytes")
        .unwrap();
    let corrupt = run_broken_repair_pass(&mut note, &mut blobs, &proj);
    corrupt.result.unwrap();
    assert_eq!(corrupt.stage_posts, 0);

    // 2. Slot already in document_pending_attachments is skipped by repair.
    let local_id = note.device.local_id.to_owned();
    seed_unfailed_pending_attachment(
        &mut note.device.storage,
        &mut blobs,
        &local_id,
        "slot-1",
        PAYLOAD,
    );
    // Extend `write_folder` to a read-only revision so pending upload is held back
    // and hydration inspects `check_repair` while the slot has a pending upload.
    let read_folder = note.share(&write_folder, "read");
    let read_proj = note.at(&read_folder);
    let pending_skip = run_broken_repair_pass(&mut note, &mut blobs, &read_proj);
    pending_skip.result.unwrap();
    assert_eq!(pending_skip.stage_posts, 0);

    // 3. Binding replaced between hydrate list and repair upload list -> 0 stages.
    let (mut note3, _wf3, proj3, mut blobs3) = writable_repair_note();
    let mut lists = 0usize;
    let replaced = run_repair_pass(&mut note3, &mut blobs3, &proj3, |req| {
        if req.url.ends_with(&format!("/documents/{DOC}/attachments")) {
            lists += 1;
            return Some(if lists == 1 {
                broken_listing()
            } else {
                status_resp(
                    200,
                    &json!([dummy_summary("slot-1", OTHER_BINDING, OTHER_BLOB, false)]),
                )
            });
        }
        None
    });
    replaced.result.unwrap();
    assert_eq!(lists, 2);
    assert_eq!(replaced.stage_posts, 0);
}

#[test]
fn attachment_document_changed_requeues_repair_and_completes_after_doc_sync() {
    let (mut note, _wf, proj, mut blobs) = writable_repair_note();

    let mut bind_attempts = 0usize;
    let mut doc_syncs = 0usize;
    let run = run_repair_pass(&mut note, &mut blobs, &proj, |req| {
        if req.url.ends_with(&format!("/documents/{DOC}/attachments")) {
            return Some(broken_listing());
        }
        if req.url.ends_with(&format!("/documents/{DOC}/sync")) {
            doc_syncs += 1;
            return Some(status_resp(
                200,
                &json!({
                    "documentId": DOC,
                    "commitLsn": "0/0", "commitLsnMode": "untracked",
                    "acceptedOutgoingUpdateIds": [], "contentKeyBundles": [], "updates": [],
                    "pullPage": { "hasMore": false, "nextCursor": Value::Null, "throughUpdateCount": 0, "throughUpdateId": Value::Null },
                }),
            ));
        }
        if req.method == HttpMethod::Post && req.url.ends_with("/attachment-bindings") {
            bind_attempts += 1;
            if bind_attempts == 1 {
                return Some(status_resp(
                    409,
                    &json!({
                        "code": "attachment_document_changed",
                        "error": "Document changed before bind"
                    }),
                ));
            }
        }
        None
    });
    run.result.unwrap();
    assert_eq!(doc_syncs, 1);
    assert_eq!(bind_attempts, 2);
    assert_eq!(run.stage_posts, 2);
    assert_eq!(run.bind_posts, 1);
}

#[test]
fn repair_pass_clears_stale_write_access_denied_when_entering_repair() {
    let (mut note, _wf, proj, mut blobs) = writable_repair_note();
    let _ = set_document_sync_failure(
        &mut note.device.storage,
        "documents",
        note.device.local_id,
        &DocumentSyncFailure::Failed {
            code: Some(WRITE_ACCESS_DENIED_REFUSAL_CODE.to_owned()),
            message: "stale".to_owned(),
            attempted_at: SIGNED_AT.to_owned(),
        },
        SIGNED_AT,
    )
    .unwrap();

    let run = run_broken_repair_pass(&mut note, &mut blobs, &proj);
    run.result.unwrap();
    assert_eq!(run.bind_posts, 1);
    let failure = get_document(&mut note.device.storage, "documents", note.device.local_id)
        .unwrap()
        .unwrap()
        .sync_failure;
    assert_eq!(
        failure,
        DocumentSyncFailure::None,
        "stale write_access_denied must settle even when repair runs"
    );
}
