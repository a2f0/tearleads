use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use tearleads_client::repos::attachments::{
    AttachmentBlobProjectionRecord, upsert_attachment_blob_projection,
};
use tearleads_client::repos::containers::{ContainerRecord, upsert_container};
use tearleads_client::repos::documents::{DocumentRecord, DocumentSyncFailure, upsert_document};
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, append_history_updates, list_queued_history_updates,
};
use tearleads_engine::blobs::BlobStorePort;
use tearleads_engine::crdt::document_shape::{
    DocumentAttachment, add_document_attachments, initialize_document_kind, set_document_text,
    write_structured_fields,
};
use tearleads_engine::crdt::{
    create_document_with_peer_id, encode_base64, encode_version_vector, export_all_updates,
};
use tearleads_engine::materializer::{
    DocumentMaterializationInput, materialize_document_projections,
};

use crate::account_store::NativeAccountStore;
use crate::targets::TargetName;
use crate::vfs::{
    VFS_ROOT_INODE, VfsEntryKind, parse_vfs_path, sanitize_vfs_name, vfs_read_file, vfs_readdir,
    vfs_stat,
};
use crate::vfs_write::{vfs_export_tree, vfs_mkdir, vfs_write_note};

const FP: &str = "1111111111111111111111111111111111111111111111111111111111111111";
const NOW: &str = "2026-04-01T12:00:00.000Z";

struct TempExportDir(PathBuf);

impl TempExportDir {
    fn new() -> Self {
        let mut r = [0_u8; 8];
        let _ = getrandom::fill(&mut r);
        let p = std::env::temp_dir().join(format!(
            "tearleads-vfs-export-{}",
            tearleads_engine::sync::hex_lower(&r)
        ));
        Self(p)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempExportDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn seed_container(
    acct: &mut NativeAccountStore,
    id: &str,
    parent_id: Option<&str>,
    name: &str,
    access: &str,
) -> Result<(), Box<dyn std::error::Error>> {
    upsert_container(
        acct.db_mut(),
        &ContainerRecord {
            id: id.to_owned(),
            organization_id: "org-1".to_owned(),
            parent_id: parent_id.map(str::to_owned),
            metadata_document_id: None,
            system_slot: None,
            display_name: Some(name.to_owned()),
            icon: None,
            effective_access_level: access.to_owned(),
            root_lane_member: parent_id.is_none(),
            local_created_at: NOW.to_owned(),
            local_updated_at: NOW.to_owned(),
            server_created_at: None,
            server_updated_at: None,
        },
    )?;
    Ok(())
}

fn seed_structured_doc(
    acct: &mut NativeAccountStore,
    local_id: &str,
    container_id: &str,
    kind: &str,
    text: &str,
    fields: &BTreeMap<String, Option<String>>,
    attachments: &[DocumentAttachment],
) -> Result<(), Box<dyn std::error::Error>> {
    let doc = create_document_with_peer_id(42)?;
    initialize_document_kind(&doc, kind)?;
    if !text.is_empty() {
        set_document_text(&doc, text)?;
    }
    if !fields.is_empty() {
        write_structured_fields(&doc, fields)?;
    }
    if !attachments.is_empty() {
        add_document_attachments(&doc, attachments)?;
    }
    let updates = export_all_updates(&doc)?;
    let vv = encode_version_vector(&doc);
    let _ = upsert_document(
        acct.db_mut(),
        &DocumentRecord {
            app_kind: "documents".to_owned(),
            local_id: local_id.to_owned(),
            document_id: Some(format!("srv-{local_id}")),
            access_epoch: 1,
            access_state_hash: None,
            effective_access_level: "admin".to_owned(),
            last_commit_lsn: None,
            pending_base_version: None,
            pull_continuation: None,
            peer_salt: None,
            committed_version: None,
            recovery_generation: 0,
            recovery_document_id: None,
            snapshot_end_version: vv,
            restored_from_backup: false,
            sync_failure: DocumentSyncFailure::None,
            updated_at: NOW.to_owned(),
        },
    )?;
    append_history_updates(
        acct.db_mut(),
        &[DocumentHistoryUpdate {
            id: format!("seed:{local_id}"),
            app_kind: "documents".to_owned(),
            local_id: local_id.to_owned(),
            update_data: encode_base64(&updates),
            created_at: NOW.to_owned(),
            state: HistoryUpdateState::SettledTail {
                origin: tearleads_client::repos::history::SettledTailOrigin::Remote,
                rekey_count: 0,
            },
        }],
    )?;
    let _ = materialize_document_projections(
        acct.db_mut(),
        &doc,
        &DocumentMaterializationInput {
            local_id,
            document_id: Some(&format!("srv-{local_id}")),
            container_id: Some(container_id),
            organization_id: Some("org-1"),
            icon: None,
            updated_at: NOW,
        },
    )?;
    Ok(())
}

#[test]
fn vfs_path_validation_blocks_traversal_and_sanitizes_names() {
    assert_eq!(parse_vfs_path("/").ok(), Some(Vec::new()));
    assert_eq!(
        parse_vfs_path("/Work/notes.md").ok(),
        Some(vec!["Work", "notes.md"])
    );
    assert_eq!(parse_vfs_path("/Work/").ok(), Some(vec!["Work"]));

    assert!(parse_vfs_path("Work/notes.md").is_err());
    assert!(parse_vfs_path("/Work/../secret").is_err());
    assert!(parse_vfs_path("/Work/./notes.md").is_err());
    assert!(parse_vfs_path("/Work//notes.md").is_err());
    assert!(parse_vfs_path("/Work\\notes.md").is_err());
    assert!(parse_vfs_path("/Work/bad\0name").is_err());

    assert_eq!(sanitize_vfs_name("a/b\\c", "fb"), "a_b_c");
    assert_eq!(sanitize_vfs_name("..", "fb"), "fb");
    assert_eq!(sanitize_vfs_name("   ", "fb"), "fb");
}

#[test]
fn vfs_reads_nested_containers_documents_attachments_and_exports_safely()
-> Result<(), Box<dyn std::error::Error>> {
    let mut acct =
        NativeAccountStore::open_ephemeral(TargetName::Development, FP, 1_700_000_000_000)?;
    seed_container(&mut acct, "ctr-work", None, "Work", "admin")?;
    seed_container(&mut acct, "ctr-ro", None, "SharedReadOnly", "read")?;
    seed_container(&mut acct, "ctr-sub", Some("ctr-work"), "Secrets", "write")?;

    // Structured .env document in /Work/Secrets
    let mut env_fields = BTreeMap::new();
    env_fields.insert("API_KEY".to_owned(), Some("sk_live_123".to_owned()));
    env_fields.insert("DB_HOST".to_owned(), Some("db.internal".to_owned()));
    seed_structured_doc(
        &mut acct,
        "doc-env-1",
        "ctr-sub",
        "env",
        "Production Env",
        &env_fields,
        &[],
    )?;

    // Structured contact document with an encrypted attachment in /Work
    let mut contact_fields = BTreeMap::new();
    contact_fields.insert("firstName".to_owned(), Some("Alice".to_owned()));
    contact_fields.insert("lastName".to_owned(), Some("Lovelace".to_owned()));
    let avatar_sha =
        tearleads_engine::sync::hex_lower(&tearleads_core::hash::sha256_bytes(b"PNG-BYTES"));
    let att = DocumentAttachment {
        slot_id: "slot-avatar".to_owned(),
        name: "avatar.png".to_owned(),
        mime_type: Some("image/png".to_owned()),
        byte_length: 9,
        content_sha256: avatar_sha.clone(),
    };
    seed_structured_doc(
        &mut acct,
        "doc-contact-1",
        "ctr-work",
        "contact",
        "",
        &contact_fields,
        &[att],
    )?;
    acct.blobs_mut()
        .write_blob("blob-key-avatar", b"PNG-BYTES")?;
    upsert_attachment_blob_projection(
        acct.db_mut(),
        &AttachmentBlobProjectionRecord {
            local_id: "doc-contact-1".to_owned(),
            slot_id: "slot-avatar".to_owned(),
            blob_id: Some("blob-1".to_owned()),
            storage_key: "blob-key-avatar".to_owned(),
            mime_type: Some("image/png".to_owned()),
            byte_length: 9,
            content_sha256: avatar_sha,
            updated_at: NOW.to_owned(),
            detached_at: None,
        },
    )?;

    // Root stat + readdir
    let root_attr = vfs_stat(acct.db_mut(), "/")?;
    assert_eq!(root_attr.inode, VFS_ROOT_INODE);
    assert_eq!(root_attr.kind, VfsEntryKind::Directory);
    let root_entries = vfs_readdir(acct.db_mut(), "/")?;
    let root_names: Vec<&str> = root_entries.iter().map(|e| e.name.as_str()).collect();
    assert_eq!(root_names, vec!["SharedReadOnly", "Work"]);
    assert!(root_entries.iter().all(|e| e.attr.inode >= 2));

    // Read .env file and JSON contact + decrypted attachment
    let (db, blobs) = acct.split_mut();
    let env_entries = vfs_readdir(db, "/Work/Secrets")?;
    assert_eq!(env_entries.len(), 1);
    let env_file = format!(
        "/Work/Secrets/{}",
        env_entries.first().map_or("", |e| e.name.as_str())
    );
    let env_bytes = vfs_read_file(db, blobs, &env_file)?;
    assert_eq!(
        String::from_utf8(env_bytes)?,
        "API_KEY=sk_live_123\nDB_HOST=db.internal\n"
    );

    let contact_bytes = vfs_read_file(db, blobs, "/Work/Alice Lovelace.json")?;
    let contact_json: serde_json::Value = serde_json::from_slice(&contact_bytes)?;
    assert_eq!(contact_json["kind"], "contact");
    assert_eq!(contact_json["fields"]["firstName"], "Alice");

    let avatar_bytes = vfs_read_file(
        db,
        blobs,
        "/Work/Alice Lovelace.json.attachments/avatar.png",
    )?;
    assert_eq!(avatar_bytes, b"PNG-BYTES");

    // Export entire tree safely onto disk and prove overwrite refusal.
    let export_dir = TempExportDir::new();
    let summary = vfs_export_tree(db, blobs, "/Work", export_dir.path())?;
    assert_eq!(summary.files_written, 3);
    assert!(summary.directories_created >= 3);
    assert_eq!(
        fs::read(
            export_dir
                .path()
                .join("Alice Lovelace.json.attachments/avatar.png")
        )?,
        b"PNG-BYTES"
    );
    // Second export into the same directory refuses to overwrite existing files.
    assert!(vfs_export_tree(db, blobs, "/Work", export_dir.path()).is_err());
    Ok(())
}

#[test]
fn vfs_write_note_and_mkdir_queue_loro_updates_and_enforce_readonly()
-> Result<(), Box<dyn std::error::Error>> {
    let mut acct =
        NativeAccountStore::open_ephemeral(TargetName::Development, FP, 1_700_000_000_000)?;
    seed_container(&mut acct, "ctr-work", None, "Work", "write")?;
    seed_container(&mut acct, "ctr-ro", None, "ReadOnly", "read")?;

    // mkdir creates subfolder and rejects duplicate or read-only parent.
    let sub = vfs_mkdir(acct.db_mut(), "/Work", "Journal", "ctr-journal", NOW)?;
    assert_eq!(sub.parent_id.as_deref(), Some("ctr-work"));
    assert!(vfs_mkdir(acct.db_mut(), "/Work", "Journal", "ctr-journal-2", NOW).is_err());
    assert!(vfs_mkdir(acct.db_mut(), "/ReadOnly", "Nope", "ctr-nope", NOW).is_err());

    // Create note in /Work/Journal and verify queued Loro update carries PartialVersionRange.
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

    // Update the same note in place and verify readback reflects updated content.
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
    let content = vfs_read_file(db, blobs, "/Work/Journal/Daily Log.md")?;
    assert_eq!(String::from_utf8(content)?, "Daily Log\n\nSecond entry.");

    // Writing to read-only container fails closed.
    assert!(
        vfs_write_note(
            acct.db_mut(),
            "/ReadOnly",
            "Blocked.md",
            "should fail",
            77,
            "upd-3",
            NOW,
        )
        .is_err()
    );
    Ok(())
}

#[test]
fn vfs_disambiguates_duplicate_sibling_titles_deterministically()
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
    assert_eq!(entries.len(), 2);
    let names: Vec<&str> = entries.iter().map(|e| e.name.as_str()).collect();
    assert_eq!(
        names,
        vec!["Same Title (local-aa).md", "Same Title (local-bb).md"]
    );
    let body_a = String::from_utf8(vfs_read_file(db, blobs, "/Dup/Same Title (local-aa).md")?)?;
    let body_b = String::from_utf8(vfs_read_file(db, blobs, "/Dup/Same Title (local-bb).md")?)?;
    assert!(body_a.contains("Body A"));
    assert!(body_b.contains("Body B"));
    Ok(())
}
