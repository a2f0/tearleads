//! Coded `409 blob_bytes_missing` refusal, per-slot skipping, sibling hydration,
//! signed-URL oversized fallback, and refusal-transition tests.

#![allow(clippy::unwrap_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::ports::HttpResponse;
use tearleads_client::repos::attachments::list_attachment_blob_projections;
use tearleads_client::repos::documents::{
    BLOB_BYTES_MISSING_REFUSAL_CODE, DocumentSyncFailure, WRITE_ACCESS_DENIED_REFUSAL_CODE,
    get_document, set_document_sync_failure,
};

use crate::blobs::BlobStorePort;

use super::{NEWER, NEWER_BLOB, SHARED, SHARED_BLOB, World, sec_json_resp};

fn note_failure(world: &mut World) -> DocumentSyncFailure {
    get_document(&mut world.db, "note", "loc-a")
        .unwrap()
        .unwrap()
        .sync_failure
}

fn missing_409_resp() -> HttpResponse {
    sec_json_resp(
        409,
        &json!({ "code": BLOB_BYTES_MISSING_REFUSAL_CODE, "error": "Blob bytes not found" }),
    )
}

fn assert_repeat_pass_skips_missing(world: &mut World, listing: HttpResponse) {
    assert_eq!(
        world.download_pass("a", &[listing]),
        ["/documents/doc-a/attachments"]
    );
    assert!(note_failure(world).is_blob_bytes_missing());
}

fn assert_only_ok_hydrated(world: &mut World) {
    let rows = list_attachment_blob_projections(&mut world.db, "loc-a").unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].slot_id, "slot-ok");
    assert_eq!(
        world
            .blobs
            .read_blob(&rows[0].storage_key)
            .unwrap()
            .as_deref(),
        Some(NEWER)
    );
    assert!(note_failure(world).is_blob_bytes_missing());
}

fn rebind_lost_slot_and_assert_cleared(
    world: &mut World,
    repaired_blob: &str,
    other_summaries: &[serde_json::Value],
) {
    let (rep_sum, rep_desc, rep_bytes) =
        world.served_slot("a", "slot-lost", "bind-lost-2", repaired_blob, SHARED);
    let mut entries = other_summaries.to_vec();
    entries.push(rep_sum);
    let listing = sec_json_resp(200, &json!({ "attachments": entries }));
    assert_eq!(
        world
            .download_pass("a", &[listing, rep_desc, rep_bytes])
            .len(),
        3
    );
    assert_eq!(note_failure(world), DocumentSyncFailure::None);
}

fn seed_failure(world: &mut World, code: &str, message: &str) {
    let failure = DocumentSyncFailure::Failed {
        code: Some(code.to_owned()),
        message: message.to_owned(),
        attempted_at: "2026-01-01T00:00:00Z".to_owned(),
    };
    let _ = set_document_sync_failure(
        &mut world.db,
        "note",
        "loc-a",
        &failure,
        "2026-01-01T00:00:00Z",
    )
    .unwrap();
}

fn setup_large_signed_url_world(
    seed: u8,
    fill: u8,
    big_blob: &str,
) -> (World, Vec<u8>, [HttpResponse; 5]) {
    let mut world = World::new(seed);
    let big = vec![fill; 2048];
    world.note_slots("a", &[("slot-big", &big), ("slot-ok", NEWER)]);
    // Exceeds WASM unranged API fallback cap, but permitted via signed URL.
    world.download_limits.unranged_byte_cap = Some(1024);
    let (big_sum, big_desc_raw, big_bytes) =
        world.served_slot("a", "slot-big", "bind-big-1", big_blob, &big);
    let mut big_desc_val: serde_json::Value = serde_json::from_slice(&big_desc_raw.body).unwrap();
    big_desc_val["source"] = json!({
        "kind": "signed-url",
        "url": format!("https://r2.example.test/signed/{big_blob}"),
        "expiresAt": "2026-01-01T00:05:00.000Z"
    });
    let big_desc = sec_json_resp(200, &big_desc_val);
    let (ok_sum, ok_desc, ok_bytes) =
        world.served_slot("a", "slot-ok", "bind-ok-1", NEWER_BLOB, NEWER);
    let listing = sec_json_resp(200, &json!({ "attachments": [big_sum, ok_sum] }));
    (
        world,
        big,
        [listing, big_desc, big_bytes, ok_desc, ok_bytes],
    )
}

fn run_attach_machine(
    world: &mut World,
    served: &[HttpResponse],
) -> (
    usize,
    Vec<crate::sync::step_attach::HydratedAttachmentDownload>,
    Result<(), crate::sync::SyncError>,
) {
    let mut proj = world.projection("a");
    let kek_id = proj["authorizingContainerPaths"][0]["path"][0]["state"]["containerKeyEpochId"]
        .as_str()
        .unwrap()
        .to_owned();
    proj["authorizingContainerPaths"][0]["path"][0]["state"]["containerKeyEpoch"] = json!(1);
    proj["documentKekTargets"]["targets"] = json!([{
        "containerId": "ctr-1",
        "containerManifestHash": "b".repeat(64),
        "containerKeyEpochId": kek_id,
        "containerKeyEpoch": 1,
    }]);
    world
        .exec
        .insert_verified_doc_projection("doc-a".to_owned(), proj);
    let mut machine = crate::sync::step_attach::AttachmentSyncStepMachine::new("loc-a", "doc-a");
    if let Some(cap) = world.download_limits.unranged_byte_cap {
        machine = machine.with_max_unranged_download_bytes(cap);
    }
    let mut held = crate::sync::proj::projections_citations::HeldProjectionCitations::default();
    let mut deps = super::sec_deps(
        &mut world.exec,
        &mut world.db,
        Some(&mut world.blobs),
        &mut world.rng,
        &mut held,
    );
    let (mut incoming, mut idx) = (None, 0usize);
    let result = loop {
        match machine.step(&mut deps, incoming.take()) {
            Err(err) => break Err(err),
            Ok(crate::sync::step_http::SyncStepProgress::Done(())) => break Ok(()),
            Ok(crate::sync::step_http::SyncStepProgress::NeedHttp(req)) => {
                let resp = served
                    .get(idx)
                    .unwrap_or_else(|| panic!("unexpected request: {}", req.url));
                idx += 1;
                incoming = Some(Ok(resp.clone()));
            }
        }
    };
    (idx, machine.take_completed_downloads(), result)
}

#[test]
fn missing_blob_bytes_skips_broken_slot_hydrates_sibling_and_clears_on_replacement() {
    let mut world = World::new(0x3b);
    world.note_slots("a", &[("slot-lost", SHARED), ("slot-ok", NEWER)]);

    let (lost_sum, lost_desc, _) =
        world.served_slot("a", "slot-lost", "bind-lost-1", SHARED_BLOB, SHARED);
    let (ok_sum, ok_desc, ok_bytes) =
        world.served_slot("a", "slot-ok", "bind-ok-1", NEWER_BLOB, NEWER);
    let listing = sec_json_resp(200, &json!({ "attachments": [lost_sum, ok_sum] }));
    let asked = world.download_pass(
        "a",
        &[
            listing.clone(),
            lost_desc,
            missing_409_resp(),
            ok_desc,
            ok_bytes,
        ],
    );
    assert_eq!(asked.len(), 5, "{asked:?}");
    assert_only_ok_hydrated(&mut world);
    assert_repeat_pass_skips_missing(&mut world, listing);

    rebind_lost_slot_and_assert_cleared(
        &mut world,
        "44444444-4444-4444-8444-4444444444cc",
        &[ok_sum],
    );
}

#[test]
fn missing_blob_bytes_does_not_overwrite_write_access_denied() {
    let mut world = World::new(0x3c);
    world.note("a", SHARED);
    seed_failure(&mut world, WRITE_ACCESS_DENIED_REFUSAL_CODE, "revoked");
    let mut served = world.served("a", SHARED_BLOB, SHARED);
    served[2] = missing_409_resp();
    world.download_pass("a", &served);
    assert!(note_failure(&mut world).is_write_access_denied());

    // Once write_access_denied clears, the next hydrate pass still derives
    // blob_bytes_missing from the already-rejected binding without re-fetching.
    let _ = set_document_sync_failure(
        &mut world.db,
        "note",
        "loc-a",
        &DocumentSyncFailure::None,
        "2026-01-01T00:00:01Z",
    )
    .unwrap();
    assert_repeat_pass_skips_missing(&mut world, served[0].clone());
}

#[test]
fn missing_blob_clears_when_repaired_even_with_oversized_sibling() {
    let mut world = World::new(0x3e);
    let big = vec![b'x'; 2048];
    world.note_slots(
        "a",
        &[
            ("slot-big", &big),
            ("slot-lost", SHARED),
            ("slot-ok", NEWER),
        ],
    );
    // Keep `slot-ok` and `slot-lost` under the hydration limit while `slot-big`
    // exceeds it on its original descriptor and is skipped.
    world.download_limits.max_download_bytes = Some(1024);

    let big_blob = "44444444-4444-4444-8444-4444444444dd";
    let (big_sum, big_desc, _) = world.served_slot("a", "slot-big", "bind-big-1", big_blob, &big);
    let (lost_sum, lost_desc, _) =
        world.served_slot("a", "slot-lost", "bind-lost-1", SHARED_BLOB, SHARED);
    let (ok_sum, ok_desc, ok_bytes) =
        world.served_slot("a", "slot-ok", "bind-ok-1", NEWER_BLOB, NEWER);
    let listing = sec_json_resp(200, &json!({ "attachments": [big_sum, lost_sum, ok_sum] }));
    let asked = world.download_pass(
        "a",
        &[
            listing,
            big_desc,
            lost_desc,
            missing_409_resp(),
            ok_desc,
            ok_bytes,
        ],
    );
    assert_eq!(asked.len(), 6, "{asked:?}");
    assert_only_ok_hydrated(&mut world);

    // Pass 2: slot-lost is repaired with a new binding while slot-big remains
    // unheld (oversized). Because no current binding is missing, blob_bytes_missing clears.
    rebind_lost_slot_and_assert_cleared(
        &mut world,
        "44444444-4444-4444-8444-4444444444ee",
        &[big_sum, ok_sum],
    );
}

#[test]
fn transient_signed_url_error_on_large_blob_hydrates_sibling_and_retries() {
    for (seed, status) in [(0x3f, 503), (0x42, 403)] {
        let (mut world, big, [listing, big_desc, big_bytes, ok_desc, ok_bytes]) =
            setup_large_signed_url_world(seed, b'y', "44444444-4444-4444-8444-4444444444df");
        // Pre-existing blob_bytes_missing from an earlier session must not clear
        // while the signed-URL retry ends in a deferred error.
        seed_failure(&mut world, BLOB_BYTES_MISSING_REFUSAL_CODE, "prev");
        let err_resp = sec_json_resp(status, &json!({ "error": "signed url failure" }));

        let (idx, downloads, res) = run_attach_machine(
            &mut world,
            &[
                listing.clone(),
                big_desc.clone(),
                err_resp,
                ok_desc,
                ok_bytes,
            ],
        );
        assert_eq!(idx, 5, "status={status}");
        let err = res.unwrap_err();
        assert!(err.is_transient_failure(), "status={status} err={err:?}");
        assert_eq!(
            crate::sync::transport::coordinator_types::classify_sync_error(&err),
            None,
            "signed-URL {status} must not classify as write_access_denied"
        );
        assert!(
            !crate::sync::transport::coordinator_types::is_http_access_loss(&err),
            "signed-URL {status} must not flag http access loss"
        );
        assert_eq!(downloads.len(), 1);
        assert_eq!(downloads[0].slot_id, "slot-ok");
        assert!(note_failure(&mut world).is_blob_bytes_missing());

        // Pass 2: fresh signed URL succeeds, hydrates slot-big, and clears blob_bytes_missing.
        let (idx2, downloads2, res2) =
            run_attach_machine(&mut world, &[listing, big_desc, big_bytes]);
        res2.unwrap();
        assert_eq!(idx2, 3);
        assert_eq!(downloads2.len(), 1);
        assert_eq!(downloads2[0].slot_id, "slot-big");
        assert_eq!(note_failure(&mut world), DocumentSyncFailure::None);
        let rows = list_attachment_blob_projections(&mut world.db, "loc-a").unwrap();
        let big_row = rows.iter().find(|r| r.slot_id == "slot-big").unwrap();
        assert_eq!(
            world
                .blobs
                .read_blob(&big_row.storage_key)
                .unwrap()
                .as_deref(),
            Some(big.as_slice())
        );
    }
}

#[test]
fn signed_url_404_on_large_blob_reports_missing_without_retrying() {
    let big_blob = "44444444-4444-4444-8444-4444444444e0";
    let (mut world, _big, [listing, big_desc, _big_bytes, ok_desc, ok_bytes]) =
        setup_large_signed_url_world(0x40, b'z', big_blob);
    let r2_404 = sec_json_resp(404, &json!({ "error": "NoSuchKey" }));
    let report_ok = sec_json_resp(200, &json!({ "blobId": big_blob, "bytesMissing": true }));

    let asked = world.download_pass(
        "a",
        &[
            listing.clone(),
            big_desc,
            r2_404,
            report_ok,
            ok_desc,
            ok_bytes,
        ],
    );
    assert_eq!(asked.len(), 6, "{asked:?}");
    assert_eq!(asked[3], format!("/blobs/{big_blob}/report-missing"));
    assert_only_ok_hydrated(&mut world);
    // Repeat pass skips the 404 signed-URL binding instead of retrying endlessly.
    assert_repeat_pass_skips_missing(&mut world, listing);
}

#[test]
fn signed_url_400_on_large_blob_defers_without_clearing_missing_failure() {
    let (mut world, _big, [listing, big_desc, _big_bytes, ok_desc, ok_bytes]) =
        setup_large_signed_url_world(0x43, b'w', "44444444-4444-4444-8444-4444444444e3");
    seed_failure(&mut world, BLOB_BYTES_MISSING_REFUSAL_CODE, "prev");
    let r2_400 = sec_json_resp(400, &json!({ "error": "ExpiredToken" }));

    let (idx, downloads, res) =
        run_attach_machine(&mut world, &[listing, big_desc, r2_400, ok_desc, ok_bytes]);
    assert_eq!(idx, 5);
    assert!(res.is_err());
    assert_eq!(downloads.len(), 1);
    assert!(note_failure(&mut world).is_blob_bytes_missing());
}

#[test]
fn removing_missing_attachment_slot_clears_blob_bytes_missing() {
    use tearleads_client::ports::{SqlQuery, StoragePort};

    let mut world = World::new(0x44);
    world.note("a", SHARED);
    let mut served = world.served("a", SHARED_BLOB, SHARED);
    served[2] = missing_409_resp();
    assert_eq!(world.download_pass("a", &served).len(), 3);
    assert!(note_failure(&mut world).is_blob_bytes_missing());

    // Remove the broken attachment slot from the document while `blob_bytes_missing`
    // is still persisted; the next hydrate pass sees zero slots and clears it.
    let _ = world
        .db
        .exec(&SqlQuery {
            sql: r#"DELETE FROM "document_history_updates" WHERE local_id = 'loc-a'"#.to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    world.note_slots("a", &[]);
    seed_failure(&mut world, BLOB_BYTES_MISSING_REFUSAL_CODE, "missing");
    let asked = world.download_pass("a", &[]);
    assert!(asked.is_empty(), "{asked:?}");
    assert_eq!(note_failure(&mut world), DocumentSyncFailure::None);
}

#[test]
fn possible_repair_slot_conflict_only_matches_uncoded_409() {
    use crate::sync::SyncError;
    use crate::sync::steps::attach::step_attach_bind::is_possible_repair_slot_conflict;

    let slot_race =
        SyncError::http_status(409, None, "previousBindingId mismatch".into(), None, None);
    let stale = SyncError::http_status(
        409,
        Some("attachment_access_state_stale".into()),
        "stale".into(),
        None,
        None,
    );
    let doc_changed = SyncError::http_status(
        409,
        Some("attachment_document_changed".into()),
        "changed".into(),
        None,
        None,
    );
    let container_unavailable = SyncError::http_status(
        409,
        Some("container_unavailable".into()),
        "container unavailable".into(),
        None,
        None,
    );
    let forbidden = SyncError::http_status(403, None, "forbidden".into(), None, None);
    assert!(is_possible_repair_slot_conflict(&slot_race));
    assert!(!is_possible_repair_slot_conflict(&stale));
    assert!(!is_possible_repair_slot_conflict(&doc_changed));
    assert!(!is_possible_repair_slot_conflict(&container_unavailable));
    assert!(!is_possible_repair_slot_conflict(&forbidden));
}

#[test]
fn attachment_machine_transitions_write_access_denied_to_blob_bytes_missing_in_one_pass() {
    let mut world = World::new(0x41);
    world.note("a", SHARED);
    seed_failure(&mut world, WRITE_ACCESS_DENIED_REFUSAL_CODE, "revoked");
    let mut served = world.served("a", SHARED_BLOB, SHARED);
    served[2] = missing_409_resp();

    let (idx, downloads, res) = run_attach_machine(&mut world, &served);
    res.unwrap();
    assert_eq!(idx, 3);
    assert_eq!(downloads.len(), 0);
    assert!(note_failure(&mut world).is_blob_bytes_missing());
}

#[test]
fn missing_blob_bytes_is_not_retried_by_retry_lost_files_and_heals_on_new_session() {
    let mut world = World::new(0x3d);
    world.note("a", SHARED);
    let served = world.served("a", SHARED_BLOB, SHARED);
    let mut missing = served.clone();
    missing[2] = missing_409_resp();
    assert_eq!(world.download_pass("a", &missing).len(), 3);
    assert!(note_failure(&mut world).is_blob_bytes_missing());

    // Page-triggered attachment sync calls `retry_lost_files`; it must not
    // cause a 409 retry storm against the missing binding.
    world.exec.retry_lost_files("loc-a");
    assert_repeat_pass_skips_missing(&mut world, served[0].clone());

    // A fresh session (e.g. after an operator restores the object store
    // in-place) retries once and clears `blob_bytes_missing`.
    world.exec.rejected_served_bindings_mut().clear();
    assert_eq!(world.download_pass("a", &served).len(), 3);
    assert_eq!(note_failure(&mut world), DocumentSyncFailure::None);
    let rows = list_attachment_blob_projections(&mut world.db, "loc-a").unwrap();
    assert_eq!(
        world
            .blobs
            .read_blob(&rows[0].storage_key)
            .unwrap()
            .as_deref(),
        Some(SHARED)
    );
}
