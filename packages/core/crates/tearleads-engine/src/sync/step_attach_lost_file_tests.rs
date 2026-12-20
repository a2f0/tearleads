//! A settled attachment whose local file is gone is fetched again, but a file that
//! cannot be had or kept is asked for only once per session.

#![allow(clippy::unwrap_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::repos::attachments::list_attachment_blob_projections;

use crate::blobs::BlobStorePort;

use super::{SHARED, SHARED_BLOB, World, local_key, sec_json_resp};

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
