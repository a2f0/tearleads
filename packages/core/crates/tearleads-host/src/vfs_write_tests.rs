use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::PathBuf;

use tearleads_client::repos::attachments::{
    AttachmentBlobProjectionRecord, upsert_attachment_blob_projection,
};
use tearleads_client::repos::documents::{
    DocumentRecord, DocumentSyncFailure, get_document, list_document_container_links,
    replace_document_container_links, upsert_document,
};
use tearleads_client::repos::history::{HistoryUpdateState, list_queued_history_updates};
use tearleads_engine::blobs::BlobStorePort;
use tearleads_engine::crdt::document_shape::DocumentAttachment;

use crate::account_store::NativeAccountStore;
use crate::targets::TargetName;
use crate::vfs::{vfs_read_file, vfs_readdir, vfs_stat};
use crate::vfs_tests::{FP, NOW, seed_container, seed_structured_doc};
use crate::vfs_write::{vfs_export_tree, vfs_update_note};

#[test]
fn vfs_update_note_queues_sync_ready_updates_preserves_links_and_snapshot_vv()
-> Result<(), Box<dyn std::error::Error>> {
    let mut acct =
        NativeAccountStore::open_ephemeral(TargetName::Development, FP, 1_700_000_000_000)?;
    seed_container(&mut acct, "ctr-work", None, "Work", "write")?;
    seed_container(&mut acct, "ctr-other", None, "Other", "write")?;
    seed_container(&mut acct, "ctr-ro", None, "ReadOnly", "read")?;
    let empty_fields = BTreeMap::new();
    seed_structured_doc(
        &mut acct,
        "doc-log-1",
        "ctr-work",
        "note",
        "Daily Log\n\nFirst entry.",
        &empty_fields,
        &[],
    )?;
    seed_structured_doc(
        &mut acct,
        "doc-ro-1",
        "ctr-ro",
        "note",
        "ReadOnly Note\n\nLocked.",
        &empty_fields,
        &[],
    )?;
    replace_document_container_links(
        acct.db_mut(),
        "srv-doc-log-1",
        &["ctr-other", "ctr-work"],
        NOW,
    )?;
    let settled_vv_before = get_document(acct.db_mut(), "documents", "doc-log-1")?
        .map(|d| d.snapshot_end_version)
        .ok_or("missing doc row")?;

    let updated = vfs_update_note(
        acct.db_mut(),
        "/Work",
        "Daily Log.md",
        "Daily Log\n\nSecond entry.",
        77,
        "2026-04-01T12:05:00.000Z",
    )?;
    assert_eq!(updated.local_id, "doc-log-1");
    assert_eq!(updated.document_id, "srv-doc-log-1");
    assert_eq!(updated.file_name, "Daily Log.md");
    assert_eq!(updated.title, "Daily Log");
    let queued_id = updated
        .queued_update_id
        .as_deref()
        .ok_or("expected queued_update_id on changed note")?;
    assert_eq!(queued_id.len(), 36);

    // Multi-container links MUST remain intact while `snapshot_end_version`
    // advances to the persisted end version vector (matching `documents` schema).
    assert_eq!(
        list_document_container_links(acct.db_mut(), "srv-doc-log-1")?,
        vec!["ctr-other".to_owned(), "ctr-work".to_owned()]
    );
    let updated_snapshot_vv = get_document(acct.db_mut(), "documents", "doc-log-1")?
        .map(|d| d.snapshot_end_version)
        .ok_or("missing doc row after update")?;
    assert_ne!(updated_snapshot_vv, settled_vv_before);

    let queued = list_queued_history_updates(acct.db_mut(), "documents", "doc-log-1")?;
    assert_eq!(queued.len(), 1);
    assert!(matches!(
        queued.first().map(|u| &u.state),
        Some(HistoryUpdateState::QueuedLocal {
            update_id,
            partial: Some(range),
            ..
        }) if update_id == queued_id && range.end_version_vector == updated_snapshot_vv
    ));

    // Re-saving identical content MUST NOT queue an empty 0-op history row.
    assert_noop_resave(acct.db_mut())?;

    let (db, blobs) = acct.split_mut();
    assert_eq!(
        String::from_utf8(vfs_read_file(db, blobs, "/Work/Daily Log.md")?)?,
        "Daily Log\n\nSecond entry."
    );
    assert!(vfs_update_note(db, "/Work", "Missing.md", "nope", 77, NOW).is_err());
    assert!(vfs_update_note(db, "/ReadOnly", "ReadOnly Note.md", "nope", 77, NOW).is_err());
    assert!(vfs_update_note(db, "/Work", "Daily Log.md", "nope", 0, NOW).is_err());

    // Fail-closed allowlist: unknown/empty/"none" access levels must NOT be writable.
    for (id, name, level) in [
        ("ctr-none", "NoAccess", "none"),
        ("ctr-empty", "EmptyAccess", ""),
        ("ctr-viewer", "Viewer", "viewer"),
    ] {
        seed_container(&mut acct, id, None, name, level)?;
        seed_structured_doc(
            &mut acct,
            &format!("doc-{id}"),
            id,
            "note",
            "Note\nBody",
            &empty_fields,
            &[],
        )?;
        let dir_path = format!("/{name}");
        assert!(!vfs_stat(acct.db_mut(), &dir_path)?.writable);
        assert!(!vfs_stat(acct.db_mut(), &format!("{dir_path}/Note.md"))?.writable);
        assert!(vfs_update_note(acct.db_mut(), &dir_path, "Note.md", "x", 77, NOW).is_err());
    }
    Ok(())
}

fn assert_noop_resave(
    db: &mut tearleads_sqlite::NativeSqliteConnection,
) -> Result<(), Box<dyn std::error::Error>> {
    let noop = vfs_update_note(
        db,
        "/Work",
        "Daily Log.md",
        "Daily Log\n\nSecond entry.",
        77,
        "2026-04-01T12:06:00.000Z",
    )?;
    assert_eq!(noop.queued_update_id, None);
    assert_eq!(
        list_queued_history_updates(db, "documents", "doc-log-1")?.len(),
        1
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

    let upd = vfs_update_note(
        db,
        "/Dup",
        "Same Title (local-aa).md",
        "Same Title\nUpdated Body A",
        88,
        "2026-04-01T12:10:00.000Z",
    )?;
    assert_eq!(upd.local_id, "local-aaa");
    assert_eq!(upd.document_id, "srv-local-aaa");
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

fn overwrite_doc_meta(
    db: &mut tearleads_sqlite::NativeSqliteConnection,
    local_id: &str,
    document_id: Option<&str>,
    access_level: &str,
) -> Result<(), Box<dyn std::error::Error>> {
    let _ = upsert_document(
        db,
        &DocumentRecord {
            app_kind: "documents".to_owned(),
            local_id: local_id.to_owned(),
            document_id: document_id.map(str::to_owned),
            access_epoch: 1,
            access_state_hash: None,
            effective_access_level: access_level.to_owned(),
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
    Ok(())
}

#[test]
fn vfs_update_note_refuses_unbound_readonly_and_neutralizes_hostile_ids()
-> Result<(), Box<dyn std::error::Error>> {
    let mut acct =
        NativeAccountStore::open_ephemeral(TargetName::Development, FP, 1_700_000_000_000)?;
    seed_container(&mut acct, "ctr-dup", None, "Dup", "admin")?;
    seed_container(
        &mut acct,
        "ctr-collide",
        Some("ctr-dup"),
        "Locked Note.md.attachments",
        "admin",
    )?;
    let sha = tearleads_engine::sync::hex_lower(&tearleads_core::hash::sha256_bytes(b"IMG"));
    // Hostile collaborator attachment with path-traversal slot_id and ".." name.
    let hostile_att = DocumentAttachment {
        slot_id: "../../escape".to_owned(),
        name: "..".to_owned(),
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
        &[hostile_att],
    )?;
    seed_structured_doc(
        &mut acct,
        "../hostile-a",
        "ctr-dup",
        "note",
        "Clash\nA",
        &empty_fields,
        &[],
    )?;
    seed_structured_doc(
        &mut acct,
        "../hostile-b",
        "ctr-dup",
        "note",
        "Clash\nB",
        &empty_fields,
        &[],
    )?;
    acct.blobs_mut().write_blob("blob-pic", b"IMG")?;
    upsert_attachment_blob_projection(
        acct.db_mut(),
        &AttachmentBlobProjectionRecord {
            local_id: "local-ro".to_owned(),
            slot_id: "../../escape".to_owned(),
            blob_id: Some("b-1".to_owned()),
            storage_key: "blob-pic".to_owned(),
            mime_type: None,
            byte_length: 3,
            content_sha256: sha,
            updated_at: NOW.to_owned(),
            detached_at: None,
        },
    )?;

    let (db, blobs) = acct.split_mut();
    let entries = vfs_readdir(db, "/Dup")?;
    let unique_names: BTreeSet<&str> = entries.iter().map(|e| e.name.as_str()).collect();
    assert_eq!(unique_names.len(), entries.len());
    for entry in &entries {
        assert!(!entry.name.contains('/') && !entry.name.contains(".."));
    }

    // Export the entire container including the hostile slot_id and IDs: must stay inside dest_dir.
    let mut r = [0_u8; 8];
    let _ = getrandom::fill(&mut r);
    let export_root: PathBuf = std::env::temp_dir().join(format!(
        "tearleads-vfs-hostile-{}",
        tearleads_engine::sync::hex_lower(&r)
    ));
    let summary = vfs_export_tree(db, blobs, "/Dup", &export_root)?;
    assert_eq!(summary.files_written, 4);
    let _ = fs::remove_dir_all(&export_root);

    // Unbound and read-only documents cannot be updated via VFS.
    overwrite_doc_meta(db, "../hostile-a", None, "admin")?;
    overwrite_doc_meta(db, "local-ro", Some("srv-local-ro"), "read")?;
    assert!(!vfs_stat(db, "/Dup/Locked Note.md")?.writable);
    assert!(vfs_update_note(db, "/Dup", "Locked Note.md", "Blocked", 88, NOW).is_err());
    let unbound_name = vfs_readdir(db, "/Dup")?
        .into_iter()
        .find(|e| e.attr.entity_id == "../hostile-a")
        .map(|e| e.name)
        .ok_or("missing hostile-a entry")?;
    assert!(!vfs_stat(db, &format!("/Dup/{unbound_name}"))?.writable);
    assert!(vfs_update_note(db, "/Dup", &unbound_name, "Blocked", 88, NOW).is_err());
    Ok(())
}

#[test]
fn vfs_update_note_refuses_undownloaded_placeholder() -> Result<(), Box<dyn std::error::Error>> {
    let mut acct =
        NativeAccountStore::open_ephemeral(TargetName::Development, FP, 1_700_000_000_000)?;
    seed_container(&mut acct, "ctr-work", None, "Work", "admin")?;
    // Seed an undownloaded remote placeholder: server document_id present,
    // writable access, note projection present, but snapshot_end_version == "".
    overwrite_doc_meta(acct.db_mut(), "placeholder-1", Some("srv-ph-1"), "write")?;
    tearleads_client::repos::documents::upsert_document_projection(
        acct.db_mut(),
        &tearleads_client::repos::documents::DocumentProjectionRecord {
            local_id: "placeholder-1".to_owned(),
            document_id: Some("srv-ph-1".to_owned()),
            container_id: Some("ctr-work".to_owned()),
            organization_id: Some("org-1".to_owned()),
            document_kind: "note".to_owned(),
            title: String::new(),
            icon: None,
            updated_at: NOW.to_owned(),
        },
        "",
        None,
    )?;

    let entries = vfs_readdir(acct.db_mut(), "/Work")?;
    assert_eq!(entries.len(), 1);
    let entry = entries.first().ok_or("missing placeholder entry")?;
    assert!(!entry.attr.writable);
    assert!(!vfs_stat(acct.db_mut(), &format!("/Work/{}", entry.name))?.writable);

    let err = vfs_update_note(
        acct.db_mut(),
        "/Work",
        &entry.name,
        "Overwritten before download",
        88,
        NOW,
    )
    .expect_err("undownloaded placeholder must refuse VFS writes");
    assert!(err.to_string().contains("downloaded"), "got: {err}");
    assert_eq!(
        list_queued_history_updates(acct.db_mut(), "documents", "placeholder-1")?.len(),
        0
    );
    assert_eq!(
        get_document(acct.db_mut(), "documents", "placeholder-1")?
            .ok_or("missing placeholder row")?
            .snapshot_end_version,
        ""
    );
    Ok(())
}
