use std::collections::{BTreeMap, BTreeSet};

use tearleads_client::repos::attachments::{
    AttachmentBlobProjectionRecord, upsert_attachment_blob_projection,
};
use tearleads_client::repos::documents::{DocumentRecord, DocumentSyncFailure, upsert_document};
use tearleads_client::repos::history::{HistoryUpdateState, list_queued_history_updates};
use tearleads_engine::blobs::BlobStorePort;
use tearleads_engine::crdt::document_shape::DocumentAttachment;

use crate::account_store::NativeAccountStore;
use crate::targets::TargetName;
use crate::vfs::{vfs_read_file, vfs_readdir, vfs_stat};
use crate::vfs_tests::{FP, NOW, seed_container, seed_structured_doc};
use crate::vfs_write::{vfs_mkdir, vfs_write_note};

#[test]
fn vfs_write_note_and_mkdir_queue_loro_updates_and_enforce_readonly()
-> Result<(), Box<dyn std::error::Error>> {
    let mut acct =
        NativeAccountStore::open_ephemeral(TargetName::Development, FP, 1_700_000_000_000)?;
    seed_container(&mut acct, "ctr-work", None, "Work", "write")?;
    seed_container(&mut acct, "ctr-ro", None, "ReadOnly", "read")?;

    let sub = vfs_mkdir(acct.db_mut(), "/Work", "Journal", "ctr-journal", NOW)?;
    assert_eq!(sub.parent_id.as_deref(), Some("ctr-work"));
    assert!(vfs_mkdir(acct.db_mut(), "/Work", "Journal", "ctr-journal-2", NOW).is_err());
    assert!(vfs_mkdir(acct.db_mut(), "/ReadOnly", "Nope", "ctr-nope", NOW).is_err());

    let created = vfs_write_note(
        acct.db_mut(),
        "/Work/Journal",
        "Daily Log",
        "Daily Log\n\nFirst entry.",
        77,
        "upd-1",
        NOW,
    )?;
    assert!(created.created);
    assert_eq!(created.file_name, "Daily Log.md");
    assert_eq!(created.title, "Daily Log");

    let queued = list_queued_history_updates(acct.db_mut(), "documents", &created.local_id)?;
    assert_eq!(queued.len(), 1);
    assert!(matches!(
        queued.first().map(|u| &u.state),
        Some(HistoryUpdateState::QueuedLocal {
            update_id,
            partial: Some(_),
            ..
        }) if update_id == "upd-1"
    ));

    let updated = vfs_write_note(
        acct.db_mut(),
        "/Work/Journal",
        "Daily Log.md",
        "Daily Log\n\nSecond entry.",
        77,
        "upd-2",
        "2026-04-01T12:05:00.000Z",
    )?;
    assert!(!updated.created);
    assert_eq!(updated.local_id, created.local_id);

    let (db, blobs) = acct.split_mut();
    assert_eq!(
        String::from_utf8(vfs_read_file(db, blobs, "/Work/Journal/Daily Log.md")?)?,
        "Daily Log\n\nSecond entry."
    );
    assert!(vfs_write_note(db, "/ReadOnly", "Blocked.md", "nope", 77, "upd-3", NOW).is_err());
    assert!(vfs_write_note(db, "/Work/Journal", "ZeroPeer.md", "nope", 0, "upd-4", NOW).is_err());

    // Fail-closed allowlist: unknown/empty/"none" access levels must NOT be writable.
    seed_container(&mut acct, "ctr-none", None, "NoAccess", "none")?;
    seed_container(&mut acct, "ctr-empty", None, "EmptyAccess", "")?;
    seed_container(&mut acct, "ctr-viewer", None, "Viewer", "viewer")?;
    for path in ["/NoAccess", "/EmptyAccess", "/Viewer"] {
        assert!(!vfs_stat(acct.db_mut(), path)?.writable);
        assert!(vfs_mkdir(acct.db_mut(), path, "Sub", "ctr-sub-bad", NOW).is_err());
        assert!(vfs_write_note(acct.db_mut(), path, "a.md", "body", 77, "u-bad", NOW).is_err());
    }

    // vfs_mkdir refuses colliding existing container IDs and case-insensitive sibling collisions.
    assert!(vfs_mkdir(acct.db_mut(), "/Work", "Other", "ctr-journal", NOW).is_err());
    assert!(vfs_mkdir(acct.db_mut(), "/Work", "journal", "ctr-journal-lower", NOW).is_err());
    assert!(
        vfs_mkdir(
            acct.db_mut(),
            "/Work/Journal",
            "daily log.md",
            "ctr-doc-clash",
            NOW
        )
        .is_err()
    );
    Ok(())
}

#[test]
fn vfs_disambiguates_duplicate_siblings_and_updates_exact_target()
-> Result<(), Box<dyn std::error::Error>> {
    let mut acct =
        NativeAccountStore::open_ephemeral(TargetName::Development, FP, 1_700_000_000_000)?;
    seed_container(&mut acct, "ctr-dup", None, "Dup", "admin")?;
    let empty_fields = BTreeMap::new();
    seed_structured_doc(
        &mut acct,
        "local-aaa",
        "ctr-dup",
        "note",
        "Same Title\nBody A",
        &empty_fields,
        &[],
    )?;
    seed_structured_doc(
        &mut acct,
        "local-bbb",
        "ctr-dup",
        "note",
        "Same Title\nBody B",
        &empty_fields,
        &[],
    )?;

    let (db, blobs) = acct.split_mut();
    let entries = vfs_readdir(db, "/Dup")?;
    let names: Vec<&str> = entries.iter().map(|e| e.name.as_str()).collect();
    assert_eq!(
        names,
        vec!["Same Title (local-aa).md", "Same Title (local-bb).md"]
    );

    let upd = vfs_write_note(
        db,
        "/Dup",
        "Same Title (local-aa).md",
        "Same Title\nUpdated Body A",
        88,
        "upd-dup-a",
        "2026-04-01T12:10:00.000Z",
    )?;
    assert!(!upd.created);
    assert_eq!(upd.local_id, "local-aaa");
    assert_eq!(
        String::from_utf8(vfs_read_file(db, blobs, "/Dup/Same Title (local-aa).md")?)?,
        "Same Title\nUpdated Body A"
    );
    assert!(
        String::from_utf8(vfs_read_file(db, blobs, "/Dup/Same Title (local-bb).md")?)?
            .contains("Body B")
    );
    Ok(())
}

#[test]
fn vfs_write_note_handles_mismatched_title_readonly_doc_and_attachment_dir_collision()
-> Result<(), Box<dyn std::error::Error>> {
    let mut acct =
        NativeAccountStore::open_ephemeral(TargetName::Development, FP, 1_700_000_000_000)?;
    seed_container(&mut acct, "ctr-dup", None, "Dup", "admin")?;
    // Child folder deliberately named identically to a document's generated `.attachments` dir.
    seed_container(
        &mut acct,
        "ctr-collide",
        Some("ctr-dup"),
        "Locked Note.md.attachments",
        "admin",
    )?;
    let sha = tearleads_engine::sync::hex_lower(&tearleads_core::hash::sha256_bytes(b"IMG"));
    let att = DocumentAttachment {
        slot_id: "slot-1".to_owned(),
        name: "pic.bin".to_owned(),
        mime_type: None,
        byte_length: 3,
        content_sha256: sha.clone(),
    };
    let empty_fields = BTreeMap::new();
    seed_structured_doc(
        &mut acct,
        "local-ro",
        "ctr-dup",
        "note",
        "Locked Note\nBody",
        &empty_fields,
        &[att],
    )?;
    acct.blobs_mut().write_blob("blob-pic", b"IMG")?;
    upsert_attachment_blob_projection(
        acct.db_mut(),
        &AttachmentBlobProjectionRecord {
            local_id: "local-ro".to_owned(),
            slot_id: "slot-1".to_owned(),
            blob_id: Some("b-1".to_owned()),
            storage_key: "blob-pic".to_owned(),
            mime_type: None,
            byte_length: 3,
            content_sha256: sha,
            updated_at: NOW.to_owned(),
            detached_at: None,
        },
    )?;

    let (db, _) = acct.split_mut();
    // Unified container namespace disambiguates the colliding child folder vs attachments dir.
    let entries = vfs_readdir(db, "/Dup")?;
    let unique_names: BTreeSet<&str> = entries.iter().map(|e| e.name.as_str()).collect();
    assert_eq!(unique_names.len(), entries.len());

    // Filename differing from first-line title materializes under title and updates cleanly.
    let diff = vfs_write_note(
        db,
        "/Dup",
        "draft.md",
        "Actual Title\nBody 1",
        88,
        "u1",
        NOW,
    )?;
    assert!(diff.created);
    assert_eq!(diff.file_name, "Actual Title.md");
    let diff2 = vfs_write_note(
        db,
        "/Dup",
        &diff.file_name,
        "Actual Title\nBody 2",
        88,
        "u2",
        "2026-04-01T12:12:00.000Z",
    )?;
    assert!(!diff2.created);
    assert_eq!(diff2.local_id, diff.local_id);

    // Read-only document inside a writable container cannot be overwritten.
    let _ = upsert_document(
        db,
        &DocumentRecord {
            app_kind: "documents".to_owned(),
            local_id: "local-ro".to_owned(),
            document_id: Some("srv-local-ro".to_owned()),
            access_epoch: 1,
            access_state_hash: None,
            effective_access_level: "read".to_owned(),
            last_commit_lsn: None,
            pending_base_version: None,
            pull_continuation: None,
            peer_salt: None,
            committed_version: None,
            recovery_generation: 0,
            recovery_document_id: None,
            snapshot_end_version: String::new(),
            restored_from_backup: false,
            sync_failure: DocumentSyncFailure::None,
            updated_at: "2026-04-01T12:15:00.000Z".to_owned(),
        },
    )?;
    assert!(!vfs_stat(db, "/Dup/Locked Note.md")?.writable);
    assert!(vfs_write_note(db, "/Dup", "Locked Note.md", "Blocked", 88, "u3", NOW).is_err());
    Ok(())
}
