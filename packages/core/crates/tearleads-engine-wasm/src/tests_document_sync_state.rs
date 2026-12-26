//! Tests for `LoadDocumentSyncState` against real migrated SQLite.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::HashMap;

use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort as _};
use tearleads_proto::engine::v1::{
    DocumentSyncStatus, LoadDocumentSyncStateRequest, LoadDocumentSyncStateResponse,
};

use crate::host_bridge::HostStoragePort;
use crate::tests_proto_containers::{TestRes, boot_root, create_child};
use crate::tests_proto_dispatch::ProtoHarness;
use crate::tests_proto_queries::{query_rpc, save_doc};

const EDIT_ERROR: &str = "The edit was refused.";
const MOVE_ERROR: &str = "The move was refused.";

fn exec_sql(h: &ProtoHarness, sql: &str) -> TestRes<()> {
    let _ = HostStoragePort::new(&h.host).exec(&SqlQuery {
        sql: sql.to_owned(),
        bindings: Vec::new(),
    })?;
    Ok(())
}

fn doc_state(h: &mut ProtoHarness, local_id: &str) -> TestRes<LoadDocumentSyncStateResponse> {
    h.call(
        &query_rpc("LoadDocumentSyncState"),
        &LoadDocumentSyncStateRequest {
            local_id: local_id.to_owned(),
        },
    )
}

fn seed_folder_and_note(local_id: &str) -> TestRes<(ProtoHarness, String)> {
    let mut h = ProtoHarness::open_migrated()?;
    let root = boot_root(&mut h, "root-s", "org-s")?.container_id;
    let folder = create_child(&mut h, &root, "org-s", "folder-s", "Folder", true)?
        .container
        .ok_or("missing child container")?
        .id;
    let _ = save_doc(
        &mut h,
        local_id,
        &folder,
        "note",
        Some("Note 1"),
        HashMap::new(),
        Vec::new(),
    )?;
    Ok((h, folder))
}

fn insert_move_intent(
    h: &ProtoHarness,
    failure_code: &str,
    hold_kind: Option<&str>,
    last_attempted_at: Option<&str>,
) -> TestRes<()> {
    let hold_since = hold_kind.map(|_| "2026-04-08T00:00:00.000Z");
    let _ = HostStoragePort::new(&h.host).exec(&SqlQuery {
        sql: r#"INSERT INTO "local_intents"
                 (id, lane, intent_type, subject_id, local_id, target_container_id,
                  source_container_id, sync_status, hold_kind, hold_since, failure_code,
                  last_error, last_attempted_at, created_at, updated_at)
               VALUES
                 ('mv-1', 'document.placement', 'document.move', 'srv-1', 'note-1', 'folder-s',
                  'root-s', 'denied', ?1, ?2, ?3, ?4, ?5,
                  '2026-04-08T00:00:00.000Z', '2026-04-08T00:00:00.000Z')"#
            .to_owned(),
        bindings: vec![
            hold_kind.map_or(SqlValue::Null, |v| SqlValue::Text(v.to_owned())),
            hold_since.map_or(SqlValue::Null, |v| SqlValue::Text(v.to_owned())),
            SqlValue::Text(failure_code.to_owned()),
            SqlValue::Text(MOVE_ERROR.to_owned()),
            last_attempted_at.map_or(SqlValue::Null, |v| SqlValue::Text(v.to_owned())),
        ],
    })?;
    Ok(())
}

#[test]
fn load_document_sync_state_covers_refusals_moves_and_held_place() -> TestRes<()> {
    let (mut h, _folder) = seed_folder_and_note("note-1")?;

    // Queued edit with error without code -> pending with last_error preserved.
    exec_sql(
        &h,
        r#"UPDATE "documents" SET document_id = 'srv-1',
             sync_failure_message = 'The edit was refused.',
             sync_failure_attempted_at = '2026-12-21T01:00:00.000Z'
           WHERE local_id = 'note-1'"#,
    )?;
    exec_sql(
        &h,
        r#"UPDATE "document_projection" SET document_id = 'srv-1' WHERE local_id = 'note-1'"#,
    )?;
    let no_code = doc_state(&mut h, "note-1")?;
    assert_eq!(no_code.status(), DocumentSyncStatus::Pending);
    assert_eq!(no_code.refusal_code, None);
    assert_eq!(no_code.last_error.as_deref(), Some(EDIT_ERROR));
    assert_eq!(
        no_code.sync_failure_attempted_at.as_deref(),
        Some("2026-12-21T01:00:00.000Z")
    );

    // Refused document move rewrites write_access_denied -> move_access_denied
    // and reports return_container_id when placement_reconciled.
    exec_sql(
        &h,
        r#"UPDATE "documents" SET sync_failure_message = NULL WHERE local_id = 'note-1'"#,
    )?;
    exec_sql(
        &h,
        r#"DELETE FROM "document_history_updates" WHERE local_id = 'note-1'"#,
    )?;
    insert_move_intent(
        &h,
        "write_access_denied",
        Some("placement_reconciled"),
        None,
    )?;
    let refused_move = doc_state(&mut h, "note-1")?;
    assert_eq!(refused_move.status(), DocumentSyncStatus::Blocked);
    assert_eq!(
        refused_move.refusal_code.as_deref(),
        Some("move_access_denied")
    );
    assert_eq!(refused_move.category.as_deref(), Some("access-lost"));
    assert_eq!(refused_move.last_error.as_deref(), Some(MOVE_ERROR));
    assert_eq!(
        refused_move
            .refused_move
            .as_ref()
            .and_then(|m| m.return_container_id.as_deref()),
        Some("folder-s")
    );

    // Waiting refusal (parent_not_synced) on a move ends by itself -> synced.
    exec_sql(
        &h,
        r#"UPDATE "local_intents" SET failure_code = 'parent_not_synced', sync_status = 'blocked'
           WHERE id = 'mv-1'"#,
    )?;
    let waiting_move = doc_state(&mut h, "note-1")?;
    assert_eq!(waiting_move.status(), DocumentSyncStatus::Synced);
    assert_eq!(waiting_move.refused_move, None);

    // two_factor_required on a move does NOT end by itself -> blocked.
    exec_sql(
        &h,
        r#"UPDATE "local_intents" SET failure_code = 'two_factor_required', sync_status = 'denied'
           WHERE id = 'mv-1'"#,
    )?;
    let two_fa = doc_state(&mut h, "note-1")?;
    assert_eq!(two_fa.status(), DocumentSyncStatus::Blocked);
    assert_eq!(two_fa.refusal_code.as_deref(), Some("two_factor_required"));
    assert!(two_fa.refused_move.is_some());

    // Held place leads and does NOT inherit the move's error.
    exec_sql(
        &h,
        r#"INSERT OR REPLACE INTO "document_typed_places"
             (app_kind, local_id, container_id, path, held_path)
           VALUES ('documents', 'note-1', 'folder-s', 'root-s/', 'folder-s/root-s//')"#,
    )?;
    let held = doc_state(&mut h, "note-1")?;
    assert_eq!(held.status(), DocumentSyncStatus::Blocked);
    assert_eq!(held.refusal_code.as_deref(), Some("folder_place_changed"));
    assert_eq!(held.last_error, None);
    assert_eq!(
        held.held_place.as_ref().map(|p| p.held_path.as_str()),
        Some("folder-s/root-s//")
    );
    Ok(())
}

#[test]
fn load_document_sync_state_covers_remotely_purged_and_local_only() -> TestRes<()> {
    let (mut h, folder) = seed_folder_and_note("note-1")?;
    exec_sql(
        &h,
        r#"DELETE FROM "document_history_updates" WHERE local_id = 'note-1'"#,
    )?;
    exec_sql(
        &h,
        r#"UPDATE "document_projection" SET container_id = NULL, document_id = 'srv-1'
           WHERE local_id = 'note-1'"#,
    )?;
    exec_sql(&h, r#"DELETE FROM "document_container_projection""#)?;
    let _ = HostStoragePort::new(&h.host).exec(&SqlQuery {
        sql: r#"UPDATE "documents"
                SET document_id = 'srv-1', sync_failure_code = ?1, sync_failure_message = ?2
                WHERE local_id = 'note-1'"#
            .to_owned(),
        bindings: vec![
            SqlValue::Text("remotely_purged".to_owned()),
            SqlValue::Text("purged".to_owned()),
        ],
    })?;
    let purged = doc_state(&mut h, "note-1")?;
    assert_eq!(purged.status(), DocumentSyncStatus::Blocked);
    assert_eq!(purged.refusal_code.as_deref(), Some("remotely_purged"));
    assert_eq!(purged.category.as_deref(), Some("access-lost"));
    assert_eq!(
        purged.last_error.as_deref(),
        Some("Document was terminally purged on the server")
    );

    let _ = save_doc(
        &mut h,
        "note-local",
        &folder,
        "note",
        Some("Local"),
        HashMap::new(),
        Vec::new(),
    )?;
    exec_sql(
        &h,
        r#"DELETE FROM "document_history_updates" WHERE local_id = 'note-local'"#,
    )?;
    let local_only = doc_state(&mut h, "note-local")?;
    assert_eq!(local_only.status(), DocumentSyncStatus::LocalOnly);
    assert_eq!(local_only.refusal_code, None);
    Ok(())
}

#[test]
fn load_document_sync_state_binds_attempted_at_to_leading_refusal() -> TestRes<()> {
    let (mut h, _folder) = seed_folder_and_note("note-1")?;
    exec_sql(
        &h,
        r#"UPDATE "documents" SET document_id = 'srv-1',
             sync_failure_code = 'request_too_large',
             sync_failure_message = 'The edit was refused.',
             sync_failure_attempted_at = '2026-12-21T01:00:00.000Z'
           WHERE local_id = 'note-1'"#,
    )?;
    exec_sql(
        &h,
        r#"UPDATE "document_projection" SET document_id = 'srv-1' WHERE local_id = 'note-1'"#,
    )?;
    insert_move_intent(
        &h,
        "move_access_denied",
        None,
        Some("2026-12-22T02:00:00.000Z"),
    )?;

    // Edit refusal leads over refused move -> edit's error and timestamp win.
    let edit_leads = doc_state(&mut h, "note-1")?;
    assert_eq!(
        edit_leads.refusal_code.as_deref(),
        Some("request_too_large")
    );
    assert_eq!(edit_leads.last_error.as_deref(), Some(EDIT_ERROR));
    assert_eq!(
        edit_leads.sync_failure_attempted_at.as_deref(),
        Some("2026-12-21T01:00:00.000Z")
    );

    // Held place leads over failed edit -> neither edit's error nor timestamp leaks.
    exec_sql(
        &h,
        r#"INSERT OR REPLACE INTO "document_typed_places"
             (app_kind, local_id, container_id, path, held_path)
           VALUES ('documents', 'note-1', 'folder-s', 'root-s/', 'folder-s/root-s//')"#,
    )?;
    let held_leads = doc_state(&mut h, "note-1")?;
    assert_eq!(
        held_leads.refusal_code.as_deref(),
        Some("folder_place_changed")
    );
    assert_eq!(held_leads.last_error, None);
    assert_eq!(held_leads.sync_failure_attempted_at, None);

    // Without held place or edit code, refused move leads with move's own timestamp.
    exec_sql(&h, r#"DELETE FROM "document_typed_places""#)?;
    exec_sql(
        &h,
        r#"UPDATE "documents" SET sync_failure_code = NULL WHERE local_id = 'note-1'"#,
    )?;
    let move_leads = doc_state(&mut h, "note-1")?;
    assert_eq!(
        move_leads.refusal_code.as_deref(),
        Some("move_access_denied")
    );
    assert_eq!(move_leads.last_error.as_deref(), Some(MOVE_ERROR));
    assert_eq!(
        move_leads.sync_failure_attempted_at.as_deref(),
        Some("2026-12-22T02:00:00.000Z")
    );
    Ok(())
}

#[test]
fn load_document_sync_state_covers_attachments_and_null_local_id_move() -> TestRes<()> {
    let (mut h, _folder) = seed_folder_and_note("note-1")?;
    exec_sql(
        &h,
        r#"UPDATE "documents" SET document_id = 'srv-1' WHERE local_id = 'note-1'"#,
    )?;
    exec_sql(
        &h,
        r#"UPDATE "document_projection" SET document_id = 'srv-1' WHERE local_id = 'note-1'"#,
    )?;
    exec_sql(
        &h,
        r#"DELETE FROM "document_history_updates" WHERE local_id = 'note-1'"#,
    )?;
    exec_sql(
        &h,
        r#"INSERT INTO "document_pending_attachments"
             (local_id, slot_id, name, storage_key, byte_length, content_sha256, created_at)
           VALUES
             ('note-1', 'slot-a', 'a.txt', 'k-a', 11, 'sha-a', '2026-04-08T00:00:00.000Z'),
             ('note-1', 'slot-b', 'b.txt', 'k-b', 29, 'sha-b', '2026-04-08T00:01:00.000Z')"#,
    )?;

    // Two pending attachments with no refusal -> pending with summed bytes.
    let two_files = doc_state(&mut h, "note-1")?;
    assert_eq!(two_files.status(), DocumentSyncStatus::Pending);
    assert_eq!(two_files.pending_attachment_count, 2);
    assert_eq!(two_files.pending_attachment_bytes, 40);
    assert_eq!(two_files.refusal_code, None);

    // Refused folder move above the note marks the waiting files with `folder_move_refused`.
    exec_sql(
        &h,
        r#"INSERT INTO "local_intents"
             (id, lane, intent_type, subject_id, target_container_id, source_container_id,
              sync_status, failure_code, last_error, created_at, updated_at)
           VALUES
             ('ctr-mv', 'container.move', 'container.move', 'folder-s', 'root-s', 'root-s',
              'denied', 'move_access_denied', 'no',
              '2026-04-08T00:00:00.000Z', '2026-04-08T00:00:00.000Z')"#,
    )?;
    let behind_folder = doc_state(&mut h, "note-1")?;
    assert_eq!(behind_folder.status(), DocumentSyncStatus::Blocked);
    assert_eq!(
        behind_folder.refusal_code.as_deref(),
        Some("folder_move_refused")
    );
    assert_eq!(behind_folder.category.as_deref(), Some("waiting"));

    // Placement move intent with NULL local_id still matches via subject_id == document_id
    // and leads over `folder_move_refused`.
    exec_sql(
        &h,
        r#"INSERT INTO "local_intents"
             (id, lane, intent_type, subject_id, local_id, target_container_id,
              source_container_id, sync_status, failure_code, last_error, created_at, updated_at)
           VALUES
             ('mv-null', 'document.placement', 'document.move', 'srv-1', NULL, 'folder-s',
              'root-s', 'denied', 'move_access_denied', 'The move was refused.',
              '2026-04-08T00:00:00.000Z', '2026-04-08T00:00:00.000Z')"#,
    )?;
    let null_local = doc_state(&mut h, "note-1")?;
    assert_eq!(null_local.status(), DocumentSyncStatus::Blocked);
    assert_eq!(
        null_local.refusal_code.as_deref(),
        Some("move_access_denied")
    );
    assert_eq!(null_local.last_error.as_deref(), Some(MOVE_ERROR));
    assert!(null_local.refused_move.is_some());
    Ok(())
}
