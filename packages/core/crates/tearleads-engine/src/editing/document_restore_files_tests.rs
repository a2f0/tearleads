//! A restored version brings back a file that was replaced since, but only if
//! this device still holds it.

#![allow(clippy::unwrap_used, clippy::indexing_slicing)]

use tearleads_client::repos::attachments::{
    list_attachment_blob_projections, list_pending_attachments,
};
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, SettledTailOrigin, append_history_updates,
};
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_core::hash::sha256_bytes;
use tearleads_sqlite::NativeSqliteConnection;

use crate::blobs::MemoryBlobStore;
use crate::crdt::document_shape::{add_document_attachments, initialize_document_kind};
use crate::crdt::{create_document_with_peer_id, encode_base64, export_updates_since};
use crate::editing::{
    DOCUMENTS_APP_KIND, RestoreDocumentInput, RestoreDocumentPayload, RestoreDocumentResult,
    RestoreDocumentSource, restore_document_content,
};
use crate::sync::hex_lower;
use crate::sync::tail_settlement::reconstruct_document_from_storage;
use crate::test_support::{TestRng, seed_document_stub};

use super::*;

const NOW: &str = "2026-04-08T00:00:00.000Z";
const OLD: &[u8] = b"the label before it was replaced";
const NEW: &[u8] = b"the label that replaced it";

fn entry(bytes: &[u8]) -> DocumentAttachment {
    DocumentAttachment {
        slot_id: "slot-1".to_owned(),
        name: "label.pdf".to_owned(),
        mime_type: Some("application/pdf".to_owned()),
        byte_length: bytes.len() as u64,
        content_sha256: hex_lower(&sha256_bytes(bytes)),
    }
}

/// A note that names `NEW`, which this device has uploaded.
fn note_with_the_new_file() -> NativeSqliteConnection {
    let mut db = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut db, 1_775_606_400_000).unwrap();
    seed_document_stub(&mut db, DOCUMENTS_APP_KIND, "loc-1", "doc-1");
    let doc = create_document_with_peer_id(77).unwrap();
    initialize_document_kind(&doc, "note").unwrap();
    add_document_attachments(&doc, &[entry(NEW)]).unwrap();
    append_history_updates(
        &mut db,
        &[DocumentHistoryUpdate {
            id: "settled:loc-1:1".to_owned(),
            app_kind: DOCUMENTS_APP_KIND.to_owned(),
            local_id: "loc-1".to_owned(),
            update_data: encode_base64(&export_updates_since(&doc, None).unwrap()),
            created_at: NOW.to_owned(),
            state: HistoryUpdateState::SettledTail {
                origin: SettledTailOrigin::Remote,
                rekey_count: 0,
            },
        }],
    )
    .unwrap();
    let mut held = restored_file_rows("loc-1", &[entry(NEW)], NOW);
    held[0].blob_id = Some("blob-new".to_owned());
    tearleads_client::repos::attachments::upsert_attachment_blob_projection(&mut db, &held[0])
        .unwrap();
    db
}

fn restore_old_file(
    db: &mut NativeSqliteConnection,
    blobs: Option<&mut MemoryBlobStore>,
) -> RestoreDocumentResult {
    restore_document_content(
        db,
        &mut TestRng(0x61),
        blobs,
        &RestoreDocumentInput {
            local_id: "loc-1",
            source: RestoreDocumentSource::Explicit(RestoreDocumentPayload {
                text: String::new(),
                structured_fields: tearleads_core::canonical::StringMap::new(),
                rows: Vec::new(),
                icon: None,
                // An entry from the history can name another length.
                attachments: Some(vec![DocumentAttachment {
                    byte_length: 3,
                    ..entry(OLD)
                }]),
            }),
            author_user_id: "user-1",
            peer_id: 5,
            peer_salt: None,
            new_row_salt: None,
            claim_signer: None,
            now_iso: NOW,
        },
    )
    .unwrap()
}

fn named_file(db: &mut NativeSqliteConnection) -> DocumentAttachment {
    let doc = reconstruct_document_from_storage(db, DOCUMENTS_APP_KIND, "loc-1", 5)
        .unwrap()
        .doc;
    list_document_attachments(&doc)[0].clone()
}

#[test]
fn a_replaced_file_comes_back_together_with_its_entry_and_its_upload() {
    let mut db = note_with_the_new_file();
    let mut blobs = MemoryBlobStore::new();
    let key = local_file_key(&entry(OLD).content_sha256);
    blobs.write_blob(&key, OLD).unwrap();

    let restored = restore_old_file(&mut db, Some(&mut blobs));
    assert!(restored.attachments_changed);
    assert!(restored.queued_update_id.is_some());
    assert_eq!(named_file(&mut db), entry(OLD));
    let rows = list_attachment_blob_projections(&mut db, "loc-1").unwrap();
    assert_eq!(rows, restored_file_rows("loc-1", &[entry(OLD)], NOW));
    let waiting = list_pending_attachments(&mut db, "loc-1").unwrap();
    assert_eq!(waiting.len(), 1);
    assert_eq!(waiting[0].storage_key, key);
    assert_eq!(waiting[0].content_sha256, entry(OLD).content_sha256);
}

#[test]
fn the_newer_file_stays_unless_the_old_one_is_at_hand() {
    let key = local_file_key(&entry(OLD).content_sha256);
    let mut damaged = MemoryBlobStore::new();
    damaged.write_blob(&key, b"damaged").unwrap();
    for mut blobs in [None, Some(MemoryBlobStore::new()), Some(damaged)] {
        let mut db = note_with_the_new_file();
        let restored = restore_old_file(&mut db, blobs.as_mut());
        assert!(!restored.changed);
        assert_eq!(named_file(&mut db), entry(NEW));
        let rows = list_attachment_blob_projections(&mut db, "loc-1").unwrap();
        assert_eq!(rows[0].content_sha256, entry(NEW).content_sha256);
        assert_eq!(list_pending_attachments(&mut db, "loc-1").unwrap().len(), 0);
    }
}
