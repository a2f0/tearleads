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

/// Three notes, one attachment and two moves that wait. Only the note "failed"
/// and the move "moved" were tried before. Only the note "untried" names no
/// organization of its own.
const WAITING: &[&str] = &[
    r#"UPDATE "document_projection" SET organization_id = 'org-own'"#,
    r#"UPDATE "documents" SET sync_failure_message = 'offline',
         sync_failure_attempted_at = '2026-07-02T00:00:00.000Z' WHERE local_id = 'failed'"#,
    r#"UPDATE "document_projection" SET organization_id = NULL WHERE local_id = 'untried'"#,
    r#"UPDATE "document_projection" SET container_id = NULL WHERE local_id = 'unfiled'"#,
    r#"INSERT INTO "document_pending_attachments"
         (local_id, slot_id, name, storage_key, byte_length, content_sha256, created_at)
       VALUES ('untried', 'slot', 'a.txt', 'key', 3, 'sha', '2026-07-01T00:00:00.000Z')"#,
    r#"INSERT INTO "local_intents"
         (id, lane, intent_type, subject_id, target_container_id, sync_status,
          last_attempted_at, created_at, updated_at)
       VALUES
         ('moved', 'document.placement', 'document.move', 'doc-1', 'folder-wait', 'pending',
          '2026-07-03T00:00:00.000Z', '2026-07-01T00:00:00.000Z', '2026-07-01T00:00:00.000Z'),
         ('lost', 'document.placement', 'document.move', 'doc-2', 'unknown-folder', 'pending',
          NULL, '2026-07-01T00:00:00.000Z', '2026-07-01T00:00:00.000Z')"#,
];

#[test]
fn waiting_writes_name_their_organization_and_last_attempt() -> TestRes<()> {
    let mut h = ProtoHarness::open_migrated()?;
    let root = boot_root(&mut h, "root-wait", "org-wait")?.container_id;
    let _ = create_child(&mut h, &root, "org-wait", "folder-wait", "Folder", true)?;
    for note in ["failed", "untried", "unfiled"] {
        let none = (HashMap::new(), Vec::new());
        let _ = save_doc(
            &mut h,
            note,
            "folder-wait",
            "note",
            Some(note),
            none.0,
            none.1,
        )?;
    }
    for sql in WAITING {
        let _ = HostStoragePort::new(&h.host).exec(&SqlQuery {
            sql: (*sql).to_owned(),
            bindings: Vec::new(),
        })?;
    }

    let waiting: ListPendingWritesResponse = h.call(
        &query_rpc("ListPendingWrites"),
        &ListPendingWritesRequest { limit: None },
    )?;

    let update = |local_id: &str| {
        waiting
            .queued_updates
            .iter()
            .find(|update| update.local_id == local_id)
            .map(|update| {
                (
                    update.organization_id.as_deref(),
                    update.sync_failure_attempted_at.as_deref(),
                )
            })
    };
    assert_eq!(update("failed"), Some((Some("org-own"), Some(FAILED_AT))));
    assert_eq!(update("unfiled"), Some((Some("org-own"), None)));
    assert_eq!(update("untried"), Some((Some("org-wait"), None)));
    assert_eq!(update("folder-wait"), Some((Some("org-wait"), None)));
    let attachment = waiting.pending_attachments.first().ok_or("no attachment")?;
    assert_eq!(attachment.organization_id.as_deref(), Some("org-wait"));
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
    Ok(())
}
