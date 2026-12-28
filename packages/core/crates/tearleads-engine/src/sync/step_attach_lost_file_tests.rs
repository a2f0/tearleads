//! A settled attachment whose local file is gone is fetched again, but a file that
//! cannot be had or kept is asked for only once per session.

#![allow(clippy::unwrap_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::ports::HttpResponse;
use tearleads_client::repos::attachments::list_attachment_blob_projections;
use tearleads_core::canonical::StringSet;

use crate::blobs::{BlobByteSource, BlobError, BlobStorePort, MemoryBlobStore};

use super::{
    HeldProjectionCitations, HydrateAttachmentsStep, NEWER, NEWER_BLOB, SEC_ENV, SHARED,
    SHARED_BLOB, SyncStepProgress, World, local_key, sec_deps, sec_json_resp,
};

impl World {
    pub(super) fn try_download_pass_with(
        &mut self,
        name: &str,
        served: &[HttpResponse],
        blobs_override: Option<&mut dyn BlobStorePort>,
    ) -> (Vec<String>, Result<(), super::super::SyncError>) {
        let mut step = HydrateAttachmentsStep::new(
            format!("loc-{name}"),
            format!("doc-{name}"),
            self.projection(name),
            self.download_limits,
        );
        let mut held = HeldProjectionCitations::default();
        let blobs: &mut dyn BlobStorePort = blobs_override.unwrap_or(&mut self.blobs);
        let mut deps = sec_deps(
            &mut self.exec,
            &mut self.db,
            Some(blobs),
            &mut self.rng,
            &mut held,
        );
        let (mut warmed, mut incoming, mut asked) = (StringSet::new(), None, Vec::new());
        loop {
            match step.step(&mut deps, incoming.take(), &mut warmed) {
                Err(err) => return (asked, Err(err)),
                Ok(SyncStepProgress::Done(())) => return (asked, Ok(())),
                Ok(SyncStepProgress::NeedHttp(req)) => {
                    let answer = served
                        .get(asked.len())
                        .unwrap_or_else(|| panic!("unexpected request: {}", req.url));
                    asked.push(req.url.trim_start_matches(SEC_ENV.api_origin).to_owned());
                    incoming = Some(Ok(answer.clone()));
                }
            }
        }
    }
}

fn assert_rehydrates_shared(world: &mut World, served: &[HttpResponse]) {
    assert_eq!(world.download_pass("a", served).len(), 3);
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

    assert_rehydrates_shared(&mut world, &served);
}

#[test]
fn a_lost_file_is_asked_for_again_after_storage_full() {
    struct FullDiskBlobStore(MemoryBlobStore);

    impl BlobStorePort for FullDiskBlobStore {
        fn read_blob(&mut self, storage_key: &str) -> Result<Option<Vec<u8>>, BlobError> {
            self.0.read_blob(storage_key)
        }
        fn write_blob(&mut self, _storage_key: &str, _bytes: &[u8]) -> Result<(), BlobError> {
            Err(BlobError::StorageFull("ENOSPC".to_owned()))
        }
        fn delete_blob(&mut self, storage_key: &str) -> Result<(), BlobError> {
            self.0.delete_blob(storage_key)
        }
        fn open_byte_source(
            &mut self,
            storage_key: &str,
        ) -> Result<Option<Box<dyn BlobByteSource>>, BlobError> {
            self.0.open_byte_source(storage_key)
        }
        fn write_byte_source(
            &mut self,
            _storage_key: &str,
            _source: &dyn BlobByteSource,
        ) -> Result<(), BlobError> {
            Err(BlobError::StorageFull("ENOSPC".to_owned()))
        }
    }

    let mut world = World::new(0x38);
    world.note("a", SHARED);
    world.row("a", SHARED, Some(SHARED_BLOB), &local_key(SHARED));
    let served = world.served("a", SHARED_BLOB, SHARED);

    // Fail blob persistence with StorageFull after the bytes finish downloading.
    let mut full_blobs = FullDiskBlobStore(MemoryBlobStore::new());
    let (asked, result) = world.try_download_pass_with("a", &served, Some(&mut full_blobs));
    assert_eq!(asked.len(), 3);
    let err = result.unwrap_err();
    assert!(err.is_storage_full(), "expected StorageFull, got {err:?}");

    // Once space is available again, the same session must still fetch and persist the file.
    assert_rehydrates_shared(&mut world, &served);
}
