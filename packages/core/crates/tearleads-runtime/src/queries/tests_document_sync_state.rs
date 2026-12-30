//! Tests for `LoadDocumentSyncState` against real migrated SQLite.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::HashMap;

use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort as _};
use tearleads_proto::engine::v1::{
    DocumentSyncStatus, LoadDocumentSyncStateRequest, LoadDocumentSyncStateResponse,
};

use crate::containers::tests_proto_containers::{TestRes, boot_root, create_child};
use crate::host_bridge::HostStoragePort;
use crate::queries::commands_pending_writes::list_waiting_writes;
use crate::queries::tests_proto_queries::{query_rpc, save_doc};
use crate::tests_proto_dispatch::ProtoHarness;

const EDIT_ERROR: &str = "The edit was refused.";
const MOVE_ERROR: &str = "The move was refused.";

fn exec_sql_with(h: &ProtoHarness, sql: &str, bindings: Vec<SqlValue>) -> TestRes<()> {
    let _ = HostStoragePort::new(&h.host).exec(&SqlQuery {
        sql: sql.to_owned(),
        bindings,
    })?;
    Ok(())
}

fn exec_sql(h: &ProtoHarness, sql: &str) -> TestRes<()> {
    exec_sql_with(h, sql, Vec::new())
}

fn opt_text(value: Option<&str>) -> SqlValue {
    value.map_or(SqlValue::Null, |v| SqlValue::Text(v.to_owned()))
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

fn set_doc_sync_fields(
    h: &ProtoHarness,
    code: Option<&str>,
    message: Option<&str>,
    attempted_at: Option<&str>,
) -> TestRes<()> {
    exec_sql_with(
        h,
        r#"UPDATE "documents"
             SET document_id = 'srv-1', sync_failure_code = ?1,
                 sync_failure_message = ?2, sync_failure_attempted_at = ?3
           WHERE local_id = 'note-1'"#,
        vec![opt_text(code), opt_text(message), opt_text(attempted_at)],
    )?;
    exec_sql(
        h,
        r#"UPDATE "document_projection" SET document_id = 'srv-1' WHERE local_id = 'note-1'"#,
    )
}

fn clear_queued_updates(h: &ProtoHarness, local_id: &str) -> TestRes<()> {
    exec_sql_with(
        h,
        r#"DELETE FROM "document_history_updates" WHERE local_id = ?1"#,
        vec![SqlValue::Text(local_id.to_owned())],
    )
}

fn insert_held_place(h: &ProtoHarness) -> TestRes<()> {
    exec_sql(
        h,
        r#"INSERT OR REPLACE INTO "document_typed_places"
             (app_kind, local_id, container_id, path, held_path)
           VALUES ('documents', 'note-1', 'folder-s', 'root-s/', 'folder-s/root-s//')"#,
    )
}

fn insert_move_intent(
    h: &ProtoHarness,
    id: &str,
    local_id: Option<&str>,
    failure_code: &str,
    hold_kind: Option<&str>,
    last_attempted_at: Option<&str>,
) -> TestRes<()> {
    let hold_since = hold_kind.map(|_| "2026-04-08T00:00:00.000Z");
    exec_sql_with(
        h,
        r#"INSERT INTO "local_intents"
             (id, lane, intent_type, subject_id, local_id, target_container_id,
              source_container_id, sync_status, hold_kind, hold_since, failure_code,
              last_error, last_attempted_at, created_at, updated_at)
           VALUES
             (?1, 'document.placement', 'document.move', 'srv-1', ?2, 'folder-s',
              'root-s', 'denied', ?3, ?4, ?5, ?6, ?7,
              '2026-04-08T00:00:00.000Z', '2026-04-08T00:00:00.000Z')"#,
        vec![
            SqlValue::Text(id.to_owned()),
            opt_text(local_id),
            opt_text(hold_kind),
            opt_text(hold_since),
            SqlValue::Text(failure_code.to_owned()),
            SqlValue::Text(MOVE_ERROR.to_owned()),
            opt_text(last_attempted_at),
        ],
    )
}

fn summary(
    res: &LoadDocumentSyncStateResponse,
) -> (DocumentSyncStatus, Option<&str>, Option<&str>, Option<&str>) {
    (
        res.status(),
        res.refusal_code.as_deref(),
        res.last_error.as_deref(),
        res.sync_failure_attempted_at.as_deref(),
    )
}

#[test]
fn load_document_sync_state_covers_refusals_moves_and_held_place() -> TestRes<()> {
    let (mut h, _folder) = seed_folder_and_note("note-1")?;

    // Queued edit with error without code -> pending with last_error preserved.
    let edit_ts = Some("2026-12-21T01:00:00.000Z");
    set_doc_sync_fields(&h, None, Some(EDIT_ERROR), edit_ts)?;
    assert_eq!(
        summary(&doc_state(&mut h, "note-1")?),
        (DocumentSyncStatus::Pending, None, Some(EDIT_ERROR), edit_ts)
    );

    // Refused document move rewrites write_access_denied -> move_access_denied
    // and reports return_container_id when placement_reconciled.
    set_doc_sync_fields(&h, None, None, None)?;
    clear_queued_updates(&h, "note-1")?;
    insert_move_intent(
        &h,
        "mv-1",
        Some("note-1"),
        "write_access_denied",
        Some("placement_reconciled"),
        None,
    )?;
    let refused_move = doc_state(&mut h, "note-1")?;
    assert_eq!(
        summary(&refused_move),
        (
            DocumentSyncStatus::Blocked,
            Some("move_access_denied"),
            Some(MOVE_ERROR),
            None
        )
    );
    assert_eq!(refused_move.category.as_deref(), Some("access-lost"));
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
        r#"UPDATE "local_intents" SET failure_code = 'parent_not_synced', sync_status = 'blocked' WHERE id = 'mv-1'"#,
    )?;
    let waiting_move = doc_state(&mut h, "note-1")?;
    assert_eq!(
        (waiting_move.status(), waiting_move.refused_move),
        (DocumentSyncStatus::Synced, None)
    );

    // two_factor_required on a move does NOT end by itself -> blocked.
    exec_sql(
        &h,
        r#"UPDATE "local_intents" SET failure_code = 'two_factor_required', sync_status = 'denied' WHERE id = 'mv-1'"#,
    )?;
    let two_fa = doc_state(&mut h, "note-1")?;
    assert_eq!(
        summary(&two_fa),
        (
            DocumentSyncStatus::Blocked,
            Some("two_factor_required"),
            Some(MOVE_ERROR),
            None
        )
    );
    assert!(two_fa.refused_move.is_some());

    // Held place leads and does NOT inherit the move's error.
    insert_held_place(&h)?;
    let held = doc_state(&mut h, "note-1")?;
    assert_eq!(
        summary(&held),
        (
            DocumentSyncStatus::Blocked,
            Some("folder_place_changed"),
            None,
            None
        )
    );
    assert_eq!(
        held.held_place.as_ref().map(|p| p.held_path.as_str()),
        Some("folder-s/root-s//")
    );
    Ok(())
}

#[test]
fn load_document_sync_state_covers_remotely_purged_and_local_only() -> TestRes<()> {
    let (mut h, folder) = seed_folder_and_note("note-1")?;
    clear_queued_updates(&h, "note-1")?;
    set_doc_sync_fields(&h, Some("remotely_purged"), Some("purged"), None)?;
    exec_sql(
        &h,
        r#"UPDATE "document_projection" SET container_id = NULL WHERE local_id = 'note-1'"#,
    )?;
    exec_sql(&h, r#"DELETE FROM "document_container_projection""#)?;
    let purged = doc_state(&mut h, "note-1")?;
    assert_eq!(
        summary(&purged),
        (
            DocumentSyncStatus::Blocked,
            Some("remotely_purged"),
            Some("Document was terminally purged on the server"),
            None
        )
    );
    assert_eq!(purged.category.as_deref(), Some("access-lost"));

    let _ = save_doc(
        &mut h,
        "note-local",
        &folder,
        "note",
        Some("Local"),
        HashMap::new(),
        Vec::new(),
    )?;
    clear_queued_updates(&h, "note-local")?;
    assert_eq!(
        summary(&doc_state(&mut h, "note-local")?),
        (DocumentSyncStatus::LocalOnly, None, None, None)
    );
    Ok(())
}

#[test]
fn load_document_sync_state_binds_attempted_at_to_leading_refusal() -> TestRes<()> {
    let (mut h, _folder) = seed_folder_and_note("note-1")?;
    let edit_ts = Some("2026-12-21T01:00:00.000Z");
    let move_ts = Some("2026-12-22T02:00:00.000Z");
    set_doc_sync_fields(&h, Some("request_too_large"), Some(EDIT_ERROR), edit_ts)?;
    insert_move_intent(
        &h,
        "mv-1",
        Some("note-1"),
        "move_access_denied",
        None,
        move_ts,
    )?;

    // Edit refusal leads over refused move -> edit's error and timestamp win.
    assert_eq!(
        summary(&doc_state(&mut h, "note-1")?),
        (
            DocumentSyncStatus::Blocked,
            Some("request_too_large"),
            Some(EDIT_ERROR),
            edit_ts
        )
    );

    // Held place leads over failed edit -> neither edit's error nor timestamp leaks.
    insert_held_place(&h)?;
    assert_eq!(
        summary(&doc_state(&mut h, "note-1")?),
        (
            DocumentSyncStatus::Blocked,
            Some("folder_place_changed"),
            None,
            None
        )
    );

    // Without held place or edit code, refused move leads with move's own timestamp.
    exec_sql(&h, r#"DELETE FROM "document_typed_places""#)?;
    set_doc_sync_fields(&h, None, Some(EDIT_ERROR), edit_ts)?;
    assert_eq!(
        summary(&doc_state(&mut h, "note-1")?),
        (
            DocumentSyncStatus::Blocked,
            Some("move_access_denied"),
            Some(MOVE_ERROR),
            move_ts
        )
    );
    Ok(())
}

fn insert_refused_folder_move(h: &ProtoHarness) -> TestRes<()> {
    exec_sql(
        h,
        r#"INSERT INTO "local_intents"
             (id, lane, intent_type, subject_id, target_container_id, source_container_id,
              sync_status, failure_code, last_error, created_at, updated_at)
           VALUES
             ('ctr-mv', 'container.move', 'container.move', 'folder-s', 'root-s', 'root-s',
              'denied', 'move_access_denied', 'no',
              '2026-04-08T00:00:00.000Z', '2026-04-08T00:00:00.000Z')"#,
    )
}

#[test]
fn load_document_sync_state_covers_attachments_and_null_local_id_move() -> TestRes<()> {
    let (mut h, _folder) = seed_folder_and_note("note-1")?;
    set_doc_sync_fields(&h, None, None, None)?;
    clear_queued_updates(&h, "note-1")?;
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
    assert_eq!(
        summary(&two_files),
        (DocumentSyncStatus::Pending, None, None, None)
    );
    assert_eq!(
        (
            two_files.pending_attachment_count,
            two_files.pending_attachment_bytes
        ),
        (2, 40)
    );

    // Refused folder move above the note marks the waiting files with `folder_move_refused`.
    insert_refused_folder_move(&h)?;
    let behind_folder = doc_state(&mut h, "note-1")?;
    assert_eq!(
        summary(&behind_folder),
        (
            DocumentSyncStatus::Blocked,
            Some("folder_move_refused"),
            None,
            None
        )
    );
    assert_eq!(behind_folder.category.as_deref(), Some("waiting"));

    // Placement move intent with NULL local_id still matches via subject_id == document_id
    // and leads over `folder_move_refused`.
    insert_move_intent(&h, "mv-null", None, "move_access_denied", None, None)?;
    let null_local = doc_state(&mut h, "note-1")?;
    assert_eq!(
        summary(&null_local),
        (
            DocumentSyncStatus::Blocked,
            Some("move_access_denied"),
            Some(MOVE_ERROR),
            None
        )
    );
    assert!(null_local.refused_move.is_some());
    Ok(())
}

#[test]
fn load_document_sync_state_surfaces_blob_bytes_missing_with_empty_write_queue() -> TestRes<()> {
    let (mut h, _folder) = seed_folder_and_note("note-1")?;
    let ts = Some("2026-04-08T01:02:03.000Z");
    set_doc_sync_fields(
        &h,
        Some("blob_bytes_missing"),
        Some("HTTP 409 (blob_bytes_missing): Blob bytes not found"),
        ts,
    )?;

    // Outbound queued edits and pending attachments stay sendable and are not
    // misclassified with `blob_bytes_missing` in the write queue, so folder-move
    // holds still surface on them.
    exec_sql(
        &h,
        r#"INSERT INTO "document_pending_attachments"
             (local_id, slot_id, name, storage_key, byte_length, content_sha256, created_at)
           VALUES
             ('note-1', 'slot-a', 'a.txt', 'k-a', 11, 'sha-a', '2026-04-08T00:00:00.000Z')"#,
    )?;
    let only_note = Some(r#"["note-1"]"#);
    let waiting = list_waiting_writes(&mut HostStoragePort::new(&h.host), 10, only_note).unwrap();
    assert_eq!(waiting.queued_updates[0].sync_failure_code, None);
    assert!(!waiting.pending_attachments[0].document_has_sync_failure);

    insert_refused_folder_move(&h)?;
    let held = list_waiting_writes(&mut HostStoragePort::new(&h.host), 10, only_note).unwrap();
    assert_eq!(
        held.queued_updates[0].sync_failure_code.as_deref(),
        Some("folder_move_refused")
    );
    assert_eq!(
        held.pending_attachments[0].sync_failure_code.as_deref(),
        Some("folder_move_refused")
    );

    // Even with a queued edit present, a refused document move leads over blob_bytes_missing.
    insert_move_intent(&h, "mv-1", Some("note-1"), "move_access_denied", None, None)?;
    let move_leads = doc_state(&mut h, "note-1")?;
    assert_eq!(
        summary(&move_leads),
        (
            DocumentSyncStatus::Blocked,
            Some("move_access_denied"),
            Some(MOVE_ERROR),
            None,
        )
    );

    // With an empty write queue, blob_bytes_missing still surfaces on the document.
    exec_sql(&h, r#"DELETE FROM "local_intents""#)?;
    exec_sql(&h, r#"DELETE FROM "document_pending_attachments""#)?;
    clear_queued_updates(&h, "note-1")?;
    let missing = doc_state(&mut h, "note-1")?;
    assert_eq!(
        summary(&missing),
        (
            DocumentSyncStatus::Blocked,
            Some("blob_bytes_missing"),
            Some("HTTP 409 (blob_bytes_missing): Blob bytes not found"),
            ts,
        )
    );
    assert_eq!(missing.category.as_deref(), Some("sync-problem"));
    Ok(())
}
