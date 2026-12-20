//! A file that was removed on this device. Its row stays and is marked as
//! removed, so it says nothing about a slot that came back.

#![allow(clippy::unwrap_used, clippy::indexing_slicing)]

use tearleads_client::repos::attachments::{
    list_attachment_blob_projections, upsert_attachment_blob_projection,
};

use crate::blobs::BlobStorePort;
use crate::crdt::document_shape::DocumentAttachment;

use super::{NEWER, SEC_ENV, SHARED, SHARED_BLOB, World, seed_loro_doc, sha};

/// Note a's file was removed here, and its upload is still on the server.
fn removed_file(seed: u8) -> World {
    let mut world = World::new(seed);
    let key = format!("blob-{SHARED_BLOB}");
    world.blobs.write_blob(&key, SHARED).unwrap();
    world.row("a", SHARED, Some(SHARED_BLOB), &key);
    let mut row = list_attachment_blob_projections(&mut world.db, "loc-a").unwrap()[0].clone();
    row.detached_at = Some(SEC_ENV.now_iso.to_owned());
    upsert_attachment_blob_projection(&mut world.db, &row).unwrap();
    world
}

#[test]
fn a_file_that_another_device_restored_comes_back() {
    let mut world = removed_file(0x3b);
    world.note("a", SHARED);
    let served = world.served("a", SHARED_BLOB, SHARED);
    assert_eq!(world.download_pass("a", &served).len(), 3);
    let rows = list_attachment_blob_projections(&mut world.db, "loc-a").unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].detached_at, None);
    let stored = world.blobs.read_blob(&rows[0].storage_key).unwrap();
    assert_eq!(stored.as_deref(), Some(SHARED));
    assert_eq!(world.download_pass("a", &[]), Vec::<String>::new());
}

/// The note lacks another file, so the pass does ask for the list, and the server
/// still lists the removed one.
#[test]
fn a_file_that_nobody_restored_stays_away() {
    let mut world = removed_file(0x3c);
    seed_loro_doc(
        &mut world.db,
        "loc-a",
        "doc-a",
        &[DocumentAttachment {
            slot_id: "slot-other".to_owned(),
            name: "other.pdf".to_owned(),
            mime_type: None,
            byte_length: NEWER.len() as u64,
            content_sha256: sha(NEWER),
        }],
    );
    let before = list_attachment_blob_projections(&mut world.db, "loc-a").unwrap();
    let served = world.served("a", SHARED_BLOB, SHARED);
    assert_eq!(
        world.download_pass("a", &served),
        ["/documents/doc-a/attachments"]
    );
    assert_eq!(
        list_attachment_blob_projections(&mut world.db, "loc-a").unwrap(),
        before
    );
}
