//! What `ListPendingWrites` says of the organization and the last attempt.

use std::collections::HashMap;

use tearleads_client::ports::{SqlQuery, StoragePort as _};
use tearleads_proto::engine::v1::{ListPendingWritesRequest, ListPendingWritesResponse};

use super::{query_rpc, save_doc};
use crate::host_bridge::HostStoragePort;
use crate::tests_proto_containers::{TestRes, boot_root, create_child};
use crate::tests_proto_dispatch::ProtoHarness;

const FAILED_AT: &str = "2026-07-02T00:00:00.000Z";
const TRIED_AT: &str = "2026-07-03T00:00:00.000Z";

/// Four notes with a text and a file each, and three moves, that all wait. Every note
/// but "bare" keeps a copy of its organization, which is not that of a folder here.
/// Only the note "filed" and the move "moved" were tried before.
const WAITING: &[&str] = &[
    r#"UPDATE "containers" SET organization_id = '' WHERE id = 'folder-empty'"#,
    r#"UPDATE "document_projection" SET organization_id = 'org-own'"#,
    r#"UPDATE "document_projection" SET container_id = NULL WHERE local_id = 'unfiled'"#,
    r#"UPDATE "document_projection" SET container_id = NULL, organization_id = ''
         WHERE local_id = 'bare'"#,
    r#"UPDATE "documents" SET sync_failure_message = 'offline',
         sync_failure_attempted_at = '2026-07-02T00:00:00.000Z' WHERE local_id = 'filed'"#,
    r#"INSERT INTO "document_pending_attachments"
         (local_id, slot_id, name, storage_key, byte_length, content_sha256, created_at)
       SELECT local_id, 'slot', 'a.txt', 'key', 3, 'sha', '2026-07-01T00:00:00.000Z'
       FROM "document_projection" WHERE local_id IN ('filed', 'unnamed', 'unfiled', 'bare')"#,
    r#"INSERT INTO "local_intents"
         (id, lane, intent_type, subject_id, target_container_id, sync_status,
          last_attempted_at, created_at, updated_at)
       VALUES
         ('moved', 'document.placement', 'document.move', 'doc-1', 'folder-wait', 'pending',
          '2026-07-03T00:00:00.000Z', '2026-07-01T00:00:00.000Z', '2026-07-01T00:00:00.000Z'),
         ('lost', 'document.placement', 'document.move', 'doc-2', 'unknown-folder', 'pending',
          NULL, '2026-07-01T00:00:00.000Z', '2026-07-01T00:00:00.000Z'),
         ('nameless', 'document.placement', 'document.move', 'doc-3', 'folder-empty', 'pending',
          NULL, '2026-07-01T00:00:00.000Z', '2026-07-01T00:00:00.000Z')"#,
];

#[test]
fn waiting_writes_name_their_organization_and_last_attempt() -> TestRes<()> {
    let mut h = ProtoHarness::open_migrated()?;
    let root = boot_root(&mut h, "root-wait", "org-wait")?.container_id;
    for folder in ["folder-wait", "folder-empty"] {
        let _ = create_child(&mut h, &root, "org-wait", folder, "Folder", true)?;
    }
    for (note, folder) in [
        ("filed", "folder-wait"),
        ("unnamed", "folder-empty"),
        ("unfiled", "folder-wait"),
        ("bare", "folder-wait"),
    ] {
        let (fields, rows) = (HashMap::new(), Vec::new());
        let _ = save_doc(&mut h, note, folder, "note", Some(note), fields, rows)?;
    }
    for sql in WAITING {
        let _ = HostStoragePort::new(&h.host).exec(&SqlQuery {
            sql: (*sql).to_owned(),
            bindings: Vec::new(),
        })?;
    }

    let waiting: ListPendingWritesResponse = h.call(
        &query_rpc("ListPendingWrites"),
        &ListPendingWritesRequest {
            limit: None,
            with_leavers: false,
        },
    )?;

    let text = |local_id: &str| {
        let rows = &waiting.queued_updates;
        rows.iter().find(|row| row.local_id == local_id)
    };
    let file = |local_id: &str| {
        let rows = &waiting.pending_attachments;
        rows.iter().find(|row| row.local_id == local_id)
    };
    for (note, organization) in [
        ("filed", Some("org-wait")),
        ("unnamed", Some("org-own")),
        ("unfiled", Some("org-own")),
        ("bare", None),
    ] {
        let of_text = text(note).ok_or("no text")?.organization_id.as_deref();
        assert_eq!(of_text, organization, "the text of {note}");
        let of_file = file(note).ok_or("no file")?.organization_id.as_deref();
        assert_eq!(of_file, organization, "the file of {note}");
    }
    let tried = |local_id: &str| text(local_id)?.sync_failure_attempted_at.as_deref();
    assert_eq!(tried("filed"), Some(FAILED_AT));
    assert_eq!(tried("unfiled"), None);
    // A folder's own text has no other copy.
    let folder = |id: &str| Some(text(id)?.organization_id.as_deref());
    assert_eq!(folder("folder-wait"), Some(Some("org-wait")));
    assert_eq!(folder("folder-empty"), Some(None));
    let intent = |id: &str| {
        let row = waiting.local_intents.iter().find(|row| row.id == id)?;
        let organization = waiting.intent_organization_ids.get(id);
        Some((
            organization.map(String::as_str),
            row.last_attempted_at.as_deref(),
        ))
    };
    assert_eq!(intent("moved"), Some((Some("org-wait"), Some(TRIED_AT))));
    assert_eq!(intent("lost"), Some((None, None)));
    assert_eq!(intent("nameless"), Some((None, None)));
    Ok(())
}
