//! The recovery of a file whose slot names another file by now: the restore that
//! follows puts the note's entry and the rows back.

use crate::crdt::document_shape::DocumentAttachment;

use super::super::step_machine_attach_security_tests::seed_loro_doc;
use super::*;

/// Recovers `bytes`, which `label.pdf` had in the slot of the note.
pub(super) fn recovery_of_label(bytes: &[u8]) -> RecoverDetachedAttachmentsStepMachine {
    let slot = RecoverDetachedTargetSlot {
        slot_id: "slot-1".to_owned(),
        name: "label.pdf".to_owned(),
        mime_type: None,
        byte_length: u64::try_from(bytes.len()).unwrap(),
        content_sha256: hex_lower(&sha256_bytes(bytes)),
    };
    RecoverDetachedAttachmentsStepMachine::new("local-1", "doc-1", vec![slot])
}

#[test]
fn a_replaced_file_is_fetched_and_the_rows_of_the_newer_one_stay() {
    let mut h = RecoveryHarness::new(0x44);
    let old = b"the file before it was replaced";
    let (old_sha, new_sha) = (hex_lower(&sha256_bytes(old)), "d".repeat(64));
    seed_loro_doc(
        &mut h.db,
        "local-1",
        "doc-1",
        &[DocumentAttachment {
            slot_id: "slot-1".to_owned(),
            name: "label.pdf".to_owned(),
            mime_type: None,
            byte_length: 3,
            content_sha256: new_sha.clone(),
        }],
    );
    let newer = AttachmentBlobProjectionRecord {
        local_id: "local-1".to_owned(),
        slot_id: "slot-1".to_owned(),
        blob_id: Some("blob-new".to_owned()),
        storage_key: format!("blob-local-{new_sha}"),
        mime_type: None,
        byte_length: 3,
        content_sha256: new_sha,
        updated_at: "2026-04-07T00:00:00.000Z".to_owned(),
        detached_at: None,
    };
    upsert_attachment_blob_projection(&mut h.db, &newer).unwrap();
    let old_key = format!("blob-local-{old_sha}");
    h.blobs.write_blob(&old_key, old).unwrap();
    let mut machine = recovery_of_label(old);

    let res = h
        .drive(&mut machine, |req| {
            panic!("unexpected request: {}", req.url)
        })
        .unwrap();

    assert_eq!(res.recovered[0].storage_key, old_key);
    assert_eq!(
        list_attachment_blob_projections(&mut h.db, "local-1").unwrap(),
        [newer]
    );
    assert_eq!(
        list_pending_attachments(&mut h.db, "local-1")
            .unwrap()
            .len(),
        0
    );
}
