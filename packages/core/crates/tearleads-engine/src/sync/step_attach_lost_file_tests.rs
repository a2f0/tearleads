//! A settled attachment whose local file is gone is fetched again, but a file that
//! cannot be had or kept is asked for only once per session.

#![allow(clippy::unwrap_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::ports::HttpResponse;
use tearleads_client::repos::attachments::list_attachment_blob_projections;
use tearleads_client::repos::documents::{
    BLOB_BYTES_MISSING_REFUSAL_CODE, DocumentSyncFailure, WRITE_ACCESS_DENIED_REFUSAL_CODE,
    get_document, set_document_sync_failure,
};

use crate::blobs::BlobStorePort;

use super::{NEWER, NEWER_BLOB, SHARED, SHARED_BLOB, World, local_key, sec_json_resp};

#[test]
fn a_settled_attachment_whose_file_is_gone_is_fetched_again() {
    let mut world = World::new(0x33);
    world.note("a", SHARED);
    world.row("a", SHARED, Some(SHARED_BLOB), &local_key(SHARED));
    let served = world.served("a", SHARED_BLOB, SHARED);
    let asked = world.download_pass("a", &served);
    assert_eq!(
        asked.last().map(String::as_str),
        Some(format!("/blobs/{SHARED_BLOB}/bytes").as_str()),
        "only asked for {asked:?}"
    );
    let rows = list_attachment_blob_projections(&mut world.db, "loc-a").unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(
        world
            .blobs
            .read_blob(&rows[0].storage_key)
            .unwrap()
            .as_deref(),
        Some(SHARED)
    );
}

#[test]
fn a_file_that_cannot_be_kept_is_fetched_once_and_not_on_every_pass() {
    let mut world = World::new(0x34);
    world.note("a", SHARED);
    let key = format!("blob-{SHARED_BLOB}");
    world.row("a", SHARED, Some(SHARED_BLOB), &key);
    let served = world.served("a", SHARED_BLOB, SHARED);
    assert_eq!(world.download_pass("a", &served).len(), 3);
    for _ in 0..2 {
        // The store loses the file again, as a browser short of space may.
        world.blobs.delete_blob(&key).unwrap();
        let asked = world.download_pass("a", &served);
        assert_eq!(asked, ["/documents/doc-a/attachments"], "{asked:?}");
    }
}

#[test]
fn a_settled_attachment_whose_file_opens_is_not_fetched() {
    let mut world = World::new(0x35);
    world.note("a", SHARED);
    let key = local_key(SHARED);
    world.blobs.write_blob(&key, SHARED).unwrap();
    world.row("a", SHARED, Some(SHARED_BLOB), &key);
    assert_eq!(world.download_pass("a", &[]), Vec::<String>::new());
}

#[test]
fn a_lost_file_that_the_server_does_not_have_is_asked_for_once() {
    let mut world = World::new(0x36);
    world.note("a", SHARED);
    world.row("a", SHARED, Some(SHARED_BLOB), &local_key(SHARED));
    let mut served = world.served("a", SHARED_BLOB, SHARED);
    served[1] = sec_json_resp(404, &json!({ "error": "Blob not found" }));
    let (asked, result) = world.try_download_pass("a", &served);
    assert_eq!(asked.len(), 2, "{asked:?}");
    assert!(!result.unwrap_err().is_transient_failure());

    let (asked, result) = world.try_download_pass("a", &served);
    assert_eq!(asked, ["/documents/doc-a/attachments"]);
    result.unwrap();
}

#[test]
fn a_lost_file_is_replaced_only_by_the_version_that_the_note_names() {
    let mut world = World::new(0x39);
    world.note("a", NEWER);
    let key = local_key(NEWER);
    world.row("a", NEWER, Some(NEWER_BLOB), &key);
    let other_version = world.served("a", SHARED_BLOB, SHARED);
    assert_eq!(world.download_pass("a", &other_version).len(), 3);
    let rows = list_attachment_blob_projections(&mut world.db, "loc-a").unwrap();
    assert_eq!(rows[0].storage_key, key, "another version took the slot");
    let refused = format!("blob-{SHARED_BLOB}");
    assert_eq!(world.blobs.read_blob(&refused).unwrap(), None);

    world.exec.retry_lost_files("loc-a");
    let named = world.served("a", NEWER_BLOB, NEWER);
    assert_eq!(world.download_pass("a", &named).len(), 3);
    let rows = list_attachment_blob_projections(&mut world.db, "loc-a").unwrap();
    let stored = world.blobs.read_blob(&rows[0].storage_key).unwrap();
    assert_eq!(stored.as_deref(), Some(NEWER));
}

#[test]
fn a_refused_version_is_not_downloaded_again_on_every_pass() {
    let mut world = World::new(0x3a);
    world.note("a", NEWER);
    world.row("a", NEWER, Some(NEWER_BLOB), &local_key(NEWER));
    let other_version = world.served("a", SHARED_BLOB, SHARED);
    assert_eq!(world.download_pass("a", &other_version).len(), 3);
    for _ in 0..3 {
        let asked = world.download_pass("a", &other_version);
        assert_eq!(asked, ["/documents/doc-a/attachments"], "{asked:?}");
    }
}

#[test]
fn a_retry_asks_once_more_for_the_lost_files_of_its_note() {
    let mut world = World::new(0x38);
    world.note("a", SHARED);
    world.row("a", SHARED, Some(SHARED_BLOB), &local_key(SHARED));
    let served = world.served("a", SHARED_BLOB, SHARED);
    let mut gone = served.clone();
    gone[1] = sec_json_resp(404, &json!({ "error": "Blob not found" }));
    let (_, refused) = world.try_download_pass("a", &gone);
    refused.unwrap_err();

    world.exec.retry_lost_files("loc-b");
    assert_eq!(
        world.download_pass("a", &served).len(),
        1,
        "the retry of another note counted for this one"
    );

    world.exec.retry_lost_files("loc-a");
    assert_eq!(world.download_pass("a", &served).len(), 3);
    assert_eq!(world.download_pass("a", &[]), Vec::<String>::new());
}

#[test]
fn a_lost_file_is_asked_for_again_after_a_server_failure() {
    let mut world = World::new(0x37);
    world.note("a", SHARED);
    world.row("a", SHARED, Some(SHARED_BLOB), &local_key(SHARED));
    let served = world.served("a", SHARED_BLOB, SHARED);
    let mut failing = served.clone();
    failing[1] = sec_json_resp(503, &json!({ "error": "try later" }));
    let (_, result) = world.try_download_pass("a", &failing);
    assert!(result.unwrap_err().is_transient_failure());

    assert_eq!(world.download_pass("a", &served).len(), 3);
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
    let listing = sec_json_resp(200, &serde_json::Value::Array(entries));
    assert_eq!(
        world
            .download_pass("a", &[listing, rep_desc, rep_bytes])
            .len(),
        3
    );
    assert_eq!(note_failure(world), DocumentSyncFailure::None);
}

#[test]
fn missing_blob_bytes_skips_broken_slot_hydrates_sibling_and_clears_on_replacement() {
    let mut world = World::new(0x3b);
    world.note_slots("a", &[("slot-lost", SHARED), ("slot-ok", NEWER)]);

    let (lost_sum, lost_desc, _) =
        world.served_slot("a", "slot-lost", "bind-lost-1", SHARED_BLOB, SHARED);
    let (ok_sum, ok_desc, ok_bytes) =
        world.served_slot("a", "slot-ok", "bind-ok-1", NEWER_BLOB, NEWER);
    let listing = sec_json_resp(200, &json!([lost_sum, ok_sum]));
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

fn seed_write_access_denied(world: &mut World) {
    let denied = DocumentSyncFailure::Failed {
        code: Some(WRITE_ACCESS_DENIED_REFUSAL_CODE.to_owned()),
        message: "revoked".to_owned(),
        attempted_at: "2026-01-01T00:00:00Z".to_owned(),
    };
    let _ = set_document_sync_failure(
        &mut world.db,
        "note",
        "loc-a",
        &denied,
        "2026-01-01T00:00:00Z",
    )
    .unwrap();
}

#[test]
fn missing_blob_bytes_does_not_overwrite_write_access_denied() {
    let mut world = World::new(0x3c);
    world.note("a", SHARED);
    seed_write_access_denied(&mut world);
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
    assert_eq!(
        world.download_pass("a", &served[..1]),
        ["/documents/doc-a/attachments"]
    );
    assert!(note_failure(&mut world).is_blob_bytes_missing());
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
    let listing = sec_json_resp(200, &json!([big_sum, lost_sum, ok_sum]));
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
    let listing = sec_json_resp(200, &json!([big_sum, ok_sum]));
    (
        world,
        big,
        [listing, big_desc, big_bytes, ok_desc, ok_bytes],
    )
}

#[test]
fn transient_signed_url_error_on_large_blob_hydrates_sibling_and_retries() {
    let (mut world, big, [listing, big_desc, big_bytes, ok_desc, ok_bytes]) =
        setup_large_signed_url_world(0x3f, b'y', "44444444-4444-4444-8444-4444444444df");
    let r2_503 = sec_json_resp(503, &json!({ "error": "temporary outage" }));

    // Pass 1: signed URL 503s -> oversized API fallback defers the 503 instead
    // of permanently rejecting slot-big -> slot-ok still hydrates -> returns transient 503.
    let (asked, res) = world.try_download_pass(
        "a",
        &[listing.clone(), big_desc.clone(), r2_503, ok_desc, ok_bytes],
    );
    assert_eq!(asked.len(), 5, "{asked:?}");
    assert!(res.unwrap_err().is_transient_failure());
    let rows = list_attachment_blob_projections(&mut world.db, "loc-a").unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].slot_id, "slot-ok");

    // Pass 2: fresh signed URL succeeds and hydrates slot-big.
    assert_eq!(
        world
            .download_pass("a", &[listing, big_desc, big_bytes])
            .len(),
        3
    );
    let rows = list_attachment_blob_projections(&mut world.db, "loc-a").unwrap();
    assert_eq!(rows.len(), 2);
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

#[test]
fn signed_url_404_on_large_blob_records_missing_without_retrying() {
    let (mut world, _big, [listing, big_desc, _big_bytes, ok_desc, ok_bytes]) =
        setup_large_signed_url_world(0x40, b'z', "44444444-4444-4444-8444-4444444444e0");
    let r2_404 = sec_json_resp(404, &json!({ "error": "NoSuchKey" }));

    let asked = world.download_pass("a", &[listing.clone(), big_desc, r2_404, ok_desc, ok_bytes]);
    assert_eq!(asked.len(), 5, "{asked:?}");
    assert_only_ok_hydrated(&mut world);
    // Repeat pass skips the 404 signed-URL binding instead of retrying endlessly.
    assert_repeat_pass_skips_missing(&mut world, listing);
}

#[test]
fn attachment_machine_transitions_write_access_denied_to_blob_bytes_missing_in_one_pass() {
    let mut world = World::new(0x41);
    world.note("a", SHARED);
    seed_write_access_denied(&mut world);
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
    let mut served = world.served("a", SHARED_BLOB, SHARED);
    served[2] = missing_409_resp();

    let mut machine = crate::sync::step_attach::AttachmentSyncStepMachine::new("loc-a", "doc-a");
    let mut held = crate::sync::projections_citations::HeldProjectionCitations::default();
    let mut deps = super::sec_deps(
        &mut world.exec,
        &mut world.db,
        Some(&mut world.blobs),
        &mut world.rng,
        &mut held,
    );
    let (mut incoming, mut idx) = (None, 0usize);
    loop {
        match machine.step(&mut deps, incoming.take()).unwrap() {
            crate::sync::step_http::SyncStepProgress::Done(()) => break,
            crate::sync::step_http::SyncStepProgress::NeedHttp(req) => {
                let resp = served
                    .get(idx)
                    .unwrap_or_else(|| panic!("unexpected request: {}", req.url));
                idx += 1;
                incoming = Some(Ok(resp.clone()));
            }
        }
    }
    assert_eq!(idx, 3);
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
