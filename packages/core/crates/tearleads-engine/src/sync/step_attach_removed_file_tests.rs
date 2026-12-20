//! A file that was removed on this device. Its row stays and is marked as
//! removed. A slot that came back is downloaded, but it takes only the file that
//! the note names.

#![allow(clippy::unwrap_used, clippy::indexing_slicing)]

use tearleads_client::repos::attachments::{
    list_attachment_blob_projections, upsert_attachment_blob_projection,
};

use crate::blobs::BlobStorePort;
use crate::crdt::document_shape::DocumentAttachment;

use super::{NEWER, NEWER_BLOB, SEC_ENV, SHARED, SHARED_BLOB, World, seed_loro_doc, sha};

/// Marks note a's row as the removal of its file does. The file stays.
fn remove_file(world: &mut World) {
    let mut row = list_attachment_blob_projections(&mut world.db, "loc-a").unwrap()[0].clone();
    row.detached_at = Some(SEC_ENV.now_iso.to_owned());
    upsert_attachment_blob_projection(&mut world.db, &row).unwrap();
}

fn removed_file(seed: u8, blob_id: Option<&str>) -> World {
    let mut world = World::new(seed);
    let key = format!("blob-{SHARED_BLOB}");
    world.blobs.write_blob(&key, SHARED).unwrap();
    world.row("a", SHARED, blob_id, &key);
    remove_file(&mut world);
    world
}

#[test]
fn a_file_that_another_device_restored_comes_back_every_time() {
    // Without a blob, the file was removed before this device uploaded it.
    for blob_id in [Some(SHARED_BLOB), None] {
        let mut world = removed_file(0x3b, blob_id);
        world.note("a", SHARED);
        let served = world.served("a", SHARED_BLOB, SHARED);
        for _ in 0..2 {
            assert_eq!(world.download_pass("a", &served).len(), 3);
            let rows = list_attachment_blob_projections(&mut world.db, "loc-a").unwrap();
            assert_eq!(rows.len(), 1);
            assert_eq!(rows[0].detached_at, None);
            let stored = world.blobs.read_blob(&rows[0].storage_key).unwrap();
            assert_eq!(stored.as_deref(), Some(SHARED));
            assert_eq!(world.download_pass("a", &[]), Vec::<String>::new());
            remove_file(&mut world);
        }
    }
}

#[test]
fn the_removed_file_goes_once_its_slot_has_another_one() {
    let mut world = removed_file(0x3d, Some(SHARED_BLOB));
    world.note("a", NEWER);
    let served = world.served("a", NEWER_BLOB, NEWER);
    assert_eq!(world.download_pass("a", &served).len(), 3);
    let rows = list_attachment_blob_projections(&mut world.db, "loc-a").unwrap();
    assert_eq!(rows[0].content_sha256, sha(NEWER));
    let old_key = format!("blob-{SHARED_BLOB}");
    assert_eq!(world.blobs.read_blob(&old_key).unwrap(), None);
}

/// The server offers a file that the note does not name. The removed file is the
/// one that the note names, so neither it nor its row may give way.
#[test]
fn a_removed_file_does_not_give_way_to_one_that_the_note_does_not_name() {
    let mut world = removed_file(0x3e, Some(SHARED_BLOB));
    world.note("a", SHARED);
    let before = list_attachment_blob_projections(&mut world.db, "loc-a").unwrap();
    let served = world.served("a", NEWER_BLOB, NEWER);
    assert_eq!(world.download_pass("a", &served).len(), 3);
    assert_eq!(
        list_attachment_blob_projections(&mut world.db, "loc-a").unwrap(),
        before
    );
    let old_key = format!("blob-{SHARED_BLOB}");
    let kept = world.blobs.read_blob(&old_key).unwrap();
    assert_eq!(kept.as_deref(), Some(SHARED));
    // The refused file is not downloaded again.
    assert_eq!(world.download_pass("a", &served).len(), 1);
}

/// The note lacks another file, so the pass does ask for the list, and the server
/// still lists the removed one.
#[test]
fn a_file_that_nobody_restored_stays_away() {
    let mut world = removed_file(0x3c, Some(SHARED_BLOB));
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
