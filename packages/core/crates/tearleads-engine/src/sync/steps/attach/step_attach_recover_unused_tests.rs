//! What the history of a note can restore is not deleted as an unused file, and a
//! recovered file is not deleted before its note names it again.

use tearleads_client::ports::{SqlQuery, StoragePort as _};
use tearleads_client::repos::unused_files::{
    delete_synced_document_records, queue_orphan_blob_reclaims,
};

use crate::crdt::document_shape::DocumentAttachment;

use super::replaced_tests::recovery_of_label;
use super::*;
use crate::sync::runner::executor_doc_adopt_cleanup::discard_unedited_discovery_shell;
use crate::sync::steps::step_machine_attach_security_tests::seed_loro_doc;
use crate::sync::transport::unused_files_tests::{clean_up, queued, settled};

pub(super) const BLOB: &str = "55555555-5555-4555-8555-555555555555";

fn local_key(bytes: &[u8]) -> String {
    format!("blob-local-{}", hex_lower(&sha256_bytes(bytes)))
}

fn row_of(
    local_id: &str,
    slot_id: &str,
    bytes: &[u8],
    blob_id: Option<&str>,
) -> AttachmentBlobProjectionRecord {
    AttachmentBlobProjectionRecord {
        byte_length: i64::try_from(bytes.len()).unwrap(),
        content_sha256: hex_lower(&sha256_bytes(bytes)),
        ..settled(local_id, slot_id, &local_key(bytes), blob_id)
    }
}

/// Restores `bytes` in the slot of the note. The server offers the files in `served`.
pub(super) fn restore(
    h: &mut RecoveryHarness,
    bytes: &[u8],
    served: &Value,
    file: &[u8],
) -> String {
    let mut machine = recovery_of_label(bytes);
    let answer = |req: &HttpRequest| {
        if req.url.contains("/kek-log") {
            return sec_json_resp(200, &json!({ "epochs": [] }));
        }
        if req.url.contains("/recoverable?") {
            return sec_json_resp(200, served);
        }
        if req.url.ends_with("/download") {
            let descriptor = json!({
                "blobId": BLOB, "byteLength": file.len(),
                "sha256": hex_lower(&sha256_bytes(file)), "source": { "kind": "api" },
            });
            return sec_json_resp(200, &descriptor);
        }
        raw_resp(200, file.to_vec())
    };
    let result = h.drive(&mut machine, answer).unwrap();
    assert_eq!(result.unrecovered_slot_ids, Vec::<String>::new());
    assert_eq!(result.recovered[0].storage_key, local_key(bytes));
    format!("{:?}", result.recovered[0].source)
}

/// The server has already deleted what the note no longer names.
fn assert_restored_from_this_device(h: &mut RecoveryHarness, bytes: &[u8]) {
    assert_eq!(
        restore(h, bytes, &json!({ "attachments": [] }), &[]),
        "Local"
    );
}

/// The server stored the note, but its answer was lost. A listing then brought the same
/// document in once more, where the user removed a file. Now the first copy takes over.
#[test]
fn a_removed_file_can_be_restored_after_the_duplicate_of_its_note_was_adopted() {
    const REMOVED: &[u8] = b"a file that was removed from the note";
    let mut h = RecoveryHarness::new(0x61);
    let unanswered = r#"UPDATE "documents" SET document_id = NULL"#.to_owned();
    let (sql, bindings) = (unanswered, Vec::new());
    let _ = h.db.exec(&SqlQuery { sql, bindings }).unwrap();
    seed_document_stub(&mut h.db, "note", "doc-1", "doc-1");
    h.blobs.write_blob(&local_key(REMOVED), REMOVED).unwrap();
    let removed = AttachmentBlobProjectionRecord {
        detached_at: Some("2026-04-07T00:00:01.000Z".to_owned()),
        ..row_of("doc-1", "slot-1", REMOVED, Some("b1"))
    };
    upsert_attachment_blob_projection(&mut h.db, &removed).unwrap();

    let adopted = discard_unedited_discovery_shell(&mut h.db, "note", "local-1", "doc-1");
    assert!(adopted.unwrap());
    seed_document_stub(&mut h.db, "note", "local-1", "doc-1");
    clean_up(&mut h.db, &mut h.blobs);

    assert_restored_from_this_device(&mut h, REMOVED);
}

/// Two notes had the same file. In this one it was replaced before its upload, so the
/// device holds the only copy that this note can restore.
#[test]
fn a_replaced_file_can_be_restored_after_somebody_purged_another_note_with_it() {
    const SHARED: &[u8] = b"the same file in two notes";
    const NEWER: &[u8] = b"what replaced it in this note";
    let mut h = RecoveryHarness::new(0x62);
    seed_document_stub(&mut h.db, "note", "purged", "doc-purged");
    let other = row_of("purged", "slot-9", SHARED, Some("b9"));
    upsert_attachment_blob_projection(&mut h.db, &other).unwrap();
    for bytes in [SHARED, NEWER] {
        h.blobs.write_blob(&local_key(bytes), bytes).unwrap();
        let mine = row_of("local-1", "slot-1", bytes, None);
        upsert_attachment_blob_projection(&mut h.db, &mine).unwrap();
    }

    assert!(delete_synced_document_records(&mut h.db, "note", "purged").unwrap());
    clean_up(&mut h.db, &mut h.blobs);

    assert_restored_from_this_device(&mut h, SHARED);
}

/// The note names another file until the app has restored the entry, so no row names the
/// recovered one yet. An earlier session had stored it without attaching it.
#[test]
fn a_recovered_file_stays_until_its_note_names_it_again() {
    const OLD: &[u8] = b"the file before it was replaced";
    for (is_here, source) in [(true, "Local"), (false, "Remote")] {
        let mut h = RecoveryHarness::new(0x63);
        let newer = DocumentAttachment {
            slot_id: "slot-1".to_owned(),
            name: "label.pdf".to_owned(),
            mime_type: None,
            byte_length: 3,
            content_sha256: "d".repeat(64),
        };
        seed_loro_doc(&mut h.db, "local-1", "doc-1", &[newer]);
        let key = local_key(OLD);
        queue_orphan_blob_reclaims(&mut h.db, std::slice::from_ref(&key)).unwrap();
        if is_here {
            h.blobs.write_blob(&key, OLD).unwrap();
        }
        let detached_at = "2026-04-07T00:00:01.000000Z";
        let (offer, file, _) = h.make_candidate(BLOB, "bind-1", "slot-1", OLD, detached_at);

        assert_eq!(
            restore(&mut h, OLD, &json!({ "attachments": [offer] }), &file),
            source
        );

        let rows = list_attachment_blob_projections(&mut h.db, "local-1").unwrap();
        assert_eq!(rows, []);
        assert_eq!(queued(&mut h.db), Vec::<String>::new(), "{source}");
        clean_up(&mut h.db, &mut h.blobs);
        assert_eq!(h.blobs.raw_bytes(&key), Some(OLD), "{source}");
    }
}
