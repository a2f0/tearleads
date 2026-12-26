//! A settled attachment whose local file is gone is fetched again, but a file that
//! cannot be had or kept is asked for only once per session.

#![allow(clippy::unwrap_used, clippy::indexing_slicing)]

use serde_json::json;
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

#[test]
fn missing_blob_bytes_skips_broken_slot_hydrates_sibling_and_clears_on_replacement() {
    let mut world = World::new(0x3b);
    world.note_slots("a", &[("slot-lost", SHARED), ("slot-ok", NEWER)]);

    let (lost_sum, lost_desc, _) =
        world.served_slot("a", "slot-lost", "bind-lost-1", SHARED_BLOB, SHARED);
    let (ok_sum, ok_desc, ok_bytes) =
        world.served_slot("a", "slot-ok", "bind-ok-1", NEWER_BLOB, NEWER);
    let listing = sec_json_resp(200, &json!([lost_sum, ok_sum]));
    let missing_409 = sec_json_resp(
        409,
        &json!({ "code": "blob_bytes_missing", "error": "Blob bytes not found" }),
    );
    let asked = world.download_pass(
        "a",
        &[listing.clone(), lost_desc, missing_409, ok_desc, ok_bytes],
    );
    assert_eq!(asked.len(), 5, "{asked:?}");

    // Healthy sibling hydrated despite the 409 blob_bytes_missing on slot-lost.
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
    let doc = get_document(&mut world.db, "note", "loc-a")
        .unwrap()
        .unwrap();
    assert!(doc.sync_failure.is_blob_bytes_missing());

    // A repeat pass skips the rejected binding without clearing the refusal.
    assert_eq!(
        world.download_pass("a", &[listing]),
        ["/documents/doc-a/attachments"]
    );
    let still_missing = get_document(&mut world.db, "note", "loc-a")
        .unwrap()
        .unwrap();
    assert!(still_missing.sync_failure.is_blob_bytes_missing());

    // Once a holder re-binds slot-lost under a fresh binding_id, it hydrates and clears the failure.
    let repaired_blob = "44444444-4444-4444-8444-4444444444cc";
    let (rep_sum, rep_desc, rep_bytes) =
        world.served_slot("a", "slot-lost", "bind-lost-2", repaired_blob, SHARED);
    let repaired_listing = sec_json_resp(200, &json!([rep_sum, ok_sum]));
    let asked_repaired = world.download_pass("a", &[repaired_listing, rep_desc, rep_bytes]);
    assert_eq!(asked_repaired.len(), 3, "{asked_repaired:?}");
    let cleared = get_document(&mut world.db, "note", "loc-a")
        .unwrap()
        .unwrap();
    assert_eq!(cleared.sync_failure, DocumentSyncFailure::None);
}

#[test]
fn missing_blob_bytes_does_not_overwrite_write_access_denied() {
    let mut world = World::new(0x3c);
    world.note("a", SHARED);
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
    let mut served = world.served("a", SHARED_BLOB, SHARED);
    served[2] = sec_json_resp(
        409,
        &json!({ "code": BLOB_BYTES_MISSING_REFUSAL_CODE, "error": "Blob bytes not found" }),
    );
    world.download_pass("a", &served);
    let doc = get_document(&mut world.db, "note", "loc-a")
        .unwrap()
        .unwrap();
    assert!(doc.sync_failure.is_write_access_denied());
}

#[test]
fn missing_blob_bytes_is_not_retried_by_retry_lost_files_and_heals_on_new_session() {
    let mut world = World::new(0x3d);
    world.note("a", SHARED);
    let served = world.served("a", SHARED_BLOB, SHARED);
    let mut missing = served.clone();
    missing[2] = sec_json_resp(
        409,
        &json!({ "code": BLOB_BYTES_MISSING_REFUSAL_CODE, "error": "Blob bytes not found" }),
    );
    assert_eq!(world.download_pass("a", &missing).len(), 3);
    assert!(
        get_document(&mut world.db, "note", "loc-a")
            .unwrap()
            .unwrap()
            .sync_failure
            .is_blob_bytes_missing()
    );

    // Page-triggered attachment sync calls `retry_lost_files`; it must not
    // cause a 409 retry storm against the missing binding.
    world.exec.retry_lost_files("loc-a");
    assert_eq!(
        world.download_pass("a", &served[..1]),
        ["/documents/doc-a/attachments"]
    );
    assert!(
        get_document(&mut world.db, "note", "loc-a")
            .unwrap()
            .unwrap()
            .sync_failure
            .is_blob_bytes_missing()
    );

    // A fresh session (e.g. after an operator restores the object store
    // in-place) retries once and clears `blob_bytes_missing`.
    world.exec.rejected_served_bindings_mut().clear();
    assert_eq!(world.download_pass("a", &served).len(), 3);
    let healed = get_document(&mut world.db, "note", "loc-a")
        .unwrap()
        .unwrap();
    assert_eq!(healed.sync_failure, DocumentSyncFailure::None);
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
