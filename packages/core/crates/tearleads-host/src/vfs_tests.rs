use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use tearleads_client::repos::attachments::{
    AttachmentBlobProjectionRecord, upsert_attachment_blob_projection,
};
use tearleads_client::repos::containers::{ContainerRecord, upsert_container};
use tearleads_client::repos::documents::{DocumentRecord, DocumentSyncFailure, upsert_document};
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, append_history_updates,
};
use tearleads_engine::blobs::BlobStorePort;
use tearleads_engine::crdt::document_shape::{
    DocumentAttachment, DocumentRowAttribution, add_document_attachments, initialize_document_kind,
    set_document_text, upsert_document_row, write_structured_fields,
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
use crate::vfs_write::vfs_export_tree;

pub(super) const FP: &str = "1111111111111111111111111111111111111111111111111111111111111111";
pub(super) const NOW: &str = "2026-04-01T12:00:00.000Z";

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

pub(super) fn seed_container(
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

pub(super) fn seed_structured_doc(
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
        let map = tearleads_core::canonical::StringMap::from_pairs(
            fields.iter().map(|(k, v)| (k.clone(), v.clone())),
        );
        write_structured_fields(&doc, &map)?;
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

fn seed_contact_with_avatar(
    acct: &mut NativeAccountStore,
) -> Result<(), Box<dyn std::error::Error>> {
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
        acct,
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
    Ok(())
}

#[test]
fn vfs_reads_nested_containers_documents_attachments_and_exports_safely()
-> Result<(), Box<dyn std::error::Error>> {
    let mut acct =
        NativeAccountStore::open_ephemeral(TargetName::Development, FP, 1_700_000_000_000)?;
    seed_container(&mut acct, "ctr-work", None, "Work", "admin")?;
    seed_container(&mut acct, "ctr-ro", None, "SharedReadOnly", "read")?;
    seed_container(&mut acct, "ctr-sub", Some("ctr-work"), "Secrets", "write")?;

    let mut env_fields = BTreeMap::new();
    env_fields.insert("API_KEY".to_owned(), Some("sk_live_123".to_owned()));
    env_fields.insert("DB_HOST".to_owned(), Some("db.internal".to_owned()));
    env_fields.insert("MULTILINE".to_owned(), Some("line1\n$SECRET".to_owned()));
    env_fields.insert("BAD\nINJECT".to_owned(), Some("pwn".to_owned()));
    seed_structured_doc(
        &mut acct,
        "doc-env-1",
        "ctr-sub",
        "env",
        "Production Env",
        &env_fields,
        &[],
    )?;
    seed_contact_with_avatar(&mut acct)?;

    let root_attr = vfs_stat(acct.db_mut(), "/")?;
    assert_eq!(root_attr.inode, VFS_ROOT_INODE);
    assert_eq!(root_attr.kind, VfsEntryKind::Directory);
    let root_entries = vfs_readdir(acct.db_mut(), "/")?;
    let root_names: Vec<&str> = root_entries.iter().map(|e| e.name.as_str()).collect();
    assert_eq!(root_names, vec!["SharedReadOnly", "Work"]);
    assert!(root_entries.iter().all(|e| e.attr.inode >= 2));

    let (db, blobs) = acct.split_mut();
    let env_entries = vfs_readdir(db, "/Work/Secrets")?;
    assert_eq!(env_entries.len(), 1);
    let env_file = format!(
        "/Work/Secrets/{}",
        env_entries.first().map_or("", |e| e.name.as_str())
    );
    assert_eq!(
        String::from_utf8(vfs_read_file(db, blobs, &env_file)?)?,
        "API_KEY=sk_live_123\nDB_HOST=db.internal\nMULTILINE=\"line1\\n\\$SECRET\"\n"
    );

    let contact_bytes = vfs_read_file(db, blobs, "/Work/Alice Lovelace.json")?;
    let contact_json: serde_json::Value = serde_json::from_slice(&contact_bytes)?;
    assert_eq!(contact_json["kind"], "contact");
    assert_eq!(contact_json["fields"]["firstName"], "Alice");
    assert_eq!(
        vfs_read_file(
            db,
            blobs,
            "/Work/Alice Lovelace.json.attachments/avatar.png"
        )?,
        b"PNG-BYTES"
    );

    // Export into a pre-existing directory preserves its existing mode and never overwrites.
    let export_dir = TempExportDir::new();
    fs::create_dir_all(export_dir.path())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(export_dir.path(), fs::Permissions::from_mode(0o755))?;
    }
    let summary = vfs_export_tree(db, blobs, "/Work", export_dir.path())?;
    assert_eq!(summary.files_written, 3);
    assert!(summary.directories_created >= 3);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            fs::metadata(export_dir.path())?.permissions().mode() & 0o777,
            0o755
        );
    }
    assert!(vfs_export_tree(db, blobs, "/Work", export_dir.path()).is_err());
    Ok(())
}

#[test]
fn vfs_renders_env_file_rows_safely_and_filters_invalid_keys()
-> Result<(), Box<dyn std::error::Error>> {
    let mut acct =
        NativeAccountStore::open_ephemeral(TargetName::Development, FP, 1_700_000_000_000)?;
    seed_container(&mut acct, "ctr-ops", None, "Ops", "write")?;

    let doc = create_document_with_peer_id(77)?;
    initialize_document_kind(&doc, "env_file")?;
    let mut fields = tearleads_core::canonical::StringMap::new();
    fields.insert("fileName".to_owned(), Some("prod.env".to_owned()));
    write_structured_fields(&doc, &fields)?;
    let attr = DocumentRowAttribution {
        user_id: "user-1".to_owned(),
        at: NOW.to_owned(),
    };
    for (row_id, key, val) in [
        ("r1", "API_TOKEN", "plain-val"),
        ("r2", "SECRET_LINE", "a\"b\n$HOME"),
        ("r3", "BAD\nKEY", "injected"),
        ("r4", "1BAD", "starts-with-digit"),
    ] {
        let mut cells = tearleads_client::ports::StringMap::new();
        cells.insert("key".to_owned(), key.to_owned());
        cells.insert("value".to_owned(), val.to_owned());
        upsert_document_row(&doc, row_id, &cells, &attr)?;
    }
    let updates = export_all_updates(&doc)?;
    let _ = upsert_document(
        acct.db_mut(),
        &DocumentRecord {
            app_kind: "documents".to_owned(),
            local_id: "doc-env-file".to_owned(),
            document_id: Some("srv-doc-env-file".to_owned()),
            access_epoch: 1,
            access_state_hash: None,
            effective_access_level: "write".to_owned(),
            last_commit_lsn: None,
            pending_base_version: None,
            pull_continuation: None,
            peer_salt: None,
            committed_version: None,
            recovery_generation: 0,
            recovery_document_id: None,
            snapshot_end_version: encode_version_vector(&doc),
            restored_from_backup: false,
            sync_failure: DocumentSyncFailure::None,
            updated_at: NOW.to_owned(),
        },
    )?;
    append_history_updates(
        acct.db_mut(),
        &[DocumentHistoryUpdate {
            id: "seed:doc-env-file".to_owned(),
            app_kind: "documents".to_owned(),
            local_id: "doc-env-file".to_owned(),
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
            local_id: "doc-env-file",
            document_id: Some("srv-doc-env-file"),
            container_id: Some("ctr-ops"),
            organization_id: Some("org-1"),
            icon: None,
            updated_at: NOW,
        },
    )?;

    let (db, blobs) = acct.split_mut();
    let rendered = String::from_utf8(vfs_read_file(db, blobs, "/Ops/prod.env")?)?;
    assert_eq!(
        rendered,
        "API_TOKEN=plain-val\nSECRET_LINE=\"a\\\"b\\n\\$HOME\"\n"
    );
    assert!(!rendered.contains("fileName"));
    assert!(!rendered.contains("injected"));
    assert!(!rendered.contains("starts-with-digit"));

    // An `env_file` with no rows and only `fileName` falls back to its raw text body.
    let mut text_only_fields = BTreeMap::new();
    text_only_fields.insert("fileName".to_owned(), Some("fallback.env".to_owned()));
    seed_structured_doc(
        &mut acct,
        "doc-env-text",
        "ctr-ops",
        "env_file",
        "RAW_LINE=1\n",
        &text_only_fields,
        &[],
    )?;
    let (db2, blobs2) = acct.split_mut();
    assert_eq!(
        String::from_utf8(vfs_read_file(db2, blobs2, "/Ops/fallback.env")?)?,
        "RAW_LINE=1\n"
    );
    acct.close_now();
    Ok(())
}
