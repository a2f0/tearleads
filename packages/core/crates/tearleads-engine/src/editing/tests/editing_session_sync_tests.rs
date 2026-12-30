use tearleads_client::ports::{SqlQuery, StoragePort as _};
use tearleads_client::repos::containers::{ContainerRecord, upsert_container};
use tearleads_client::repos::documents::{get_document, get_document_projection, upsert_document};
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, SettledTailOrigin, append_history_updates,
    list_queued_history_updates, settle_queued_history_update,
};

use crate::crdt::document_shape::{DocumentRowAttribution, set_document_text};
use crate::crdt::{
    create_document_with_peer_id, decode_base64, empty_version_vector, encode_base64,
    encode_version_vector, export_updates_since, get_import_blob_metadata, import_updates,
};
use crate::editing::{
    DOCUMENTS_APP_KIND, DocumentSessionCommitMode, DocumentSessionEdit, DocumentSessionManager,
    EditingError, OpenDocumentSessionOptions,
};
use crate::materializer::ProjectionSliceChanges;
use crate::test_support::{TempTestDir, TestRng, open_chacha_db};

fn seed_container(
    conn: &mut tearleads_sqlite::NativeSqliteConnection,
    id: &str,
) -> Result<(), Box<dyn std::error::Error>> {
    upsert_container(
        conn,
        &ContainerRecord {
            id: id.to_owned(),
            organization_id: "org-1".to_owned(),
            parent_id: None,
            metadata_document_id: None,
            system_slot: None,
            display_name: Some("Workspace".to_owned()),
            icon: None,
            effective_access_level: "admin".to_owned(),
            root_lane_member: true,
            local_created_at: "2026-04-01T00:00:00Z".to_owned(),
            local_updated_at: "2026-04-01T00:00:00Z".to_owned(),
            server_created_at: None,
            server_updated_at: None,
        },
    )?;
    Ok(())
}

#[test]
fn open_session_preserves_sync_columns_merges_remote_pull_and_clears_queue_flag()
-> Result<(), Box<dyn std::error::Error>> {
    let dir = TempTestDir::new("editing-sync-interleave");
    let mut conn = open_chacha_db(&dir, "sync-open.db", 0x15);
    let mut rng = TestRng(23);
    seed_container(&mut conn, "c-1")?;

    let mut mgr = DocumentSessionManager::new();
    let mut opts = OpenDocumentSessionOptions::new("doc-sync", 111, "2026-04-01T00:00:00Z");
    opts.container_id = Some("c-1".to_owned());
    opts.create_if_missing = true;
    opts.initial_text = Some("Local start".to_owned());
    let opened = mgr.open_session(&mut conn, &mut rng, &opts)?;
    assert!(opened.has_pending_local_writes);

    let remote_doc = create_document_with_peer_id(222)?;
    let local_bytes = export_updates_since(mgr.get("doc-sync").ok_or("missing")?.doc(), None)?;
    import_updates(&remote_doc, &[local_bytes.as_slice()])?;
    let base_vv = encode_version_vector(&remote_doc);
    set_document_text(&remote_doc, "Local start + remote")?;
    let remote_delta = export_updates_since(&remote_doc, Some(&base_vv))?;
    let remote_vv = encode_version_vector(&remote_doc);

    let queued_uid = opened
        .queued_update_id
        .as_deref()
        .ok_or("missing queued uid")?;
    assert!(settle_queued_history_update(
        &mut conn,
        DOCUMENTS_APP_KIND,
        "doc-sync",
        queued_uid,
    )?);
    append_history_updates(
        &mut conn,
        &[DocumentHistoryUpdate {
            id: "remote:u1".to_owned(),
            app_kind: DOCUMENTS_APP_KIND.to_owned(),
            local_id: "doc-sync".to_owned(),
            update_data: encode_base64(&remote_delta),
            created_at: "2026-04-01T00:01:00Z".to_owned(),
            state: HistoryUpdateState::SettledTail {
                origin: SettledTailOrigin::Remote,
                rekey_count: 0,
            },
        }],
    )?;
    let mut rec = get_document(&mut conn, DOCUMENTS_APP_KIND, "doc-sync")?.ok_or("missing")?;
    rec.document_id = Some("srv-sync-1".to_owned());
    rec.last_commit_lsn = Some("42".to_owned());
    rec.committed_version = Some(remote_vv.clone());
    rec.access_state_hash = Some("ash-xyz".to_owned());
    rec.pull_continuation = Some("cont-7".to_owned());
    rec.snapshot_end_version.clone_from(&remote_vv);
    rec.pending_base_version = Some(remote_vv);
    let _ = upsert_document(&mut conn, &rec)?;

    assert!(mgr.sync_refresh_all(&mut conn).is_empty());
    let refreshed = mgr.open_session(
        &mut conn,
        &mut rng,
        &OpenDocumentSessionOptions::new("doc-sync", 111, "2026-04-01T00:01:30Z"),
    )?;
    assert!(!refreshed.has_pending_local_writes);
    assert_eq!(refreshed.document_id.as_deref(), Some("srv-sync-1"));
    assert_eq!(refreshed.text, "Local start + remote");

    let after = mgr.apply_edit(
        &mut conn,
        &mut rng,
        "doc-sync",
        &DocumentSessionEdit::SpliceText {
            pos: 20,
            delete_len: 0,
            insert: " + local2".to_owned(),
            encoding: crate::editing::TextSpliceEncoding::Unicode,
        },
        DocumentSessionCommitMode::Immediate,
        "2026-04-01T00:02:00Z",
    )?;
    assert_eq!(after.text, "Local start + remote + local2");
    let persisted = get_document(&mut conn, DOCUMENTS_APP_KIND, "doc-sync")?.ok_or("missing")?;
    assert_eq!(persisted.document_id.as_deref(), Some("srv-sync-1"));
    assert_eq!(persisted.last_commit_lsn.as_deref(), Some("42"));
    assert_eq!(persisted.access_state_hash.as_deref(), Some("ash-xyz"));
    assert_eq!(persisted.pull_continuation.as_deref(), Some("cont-7"));
    let proj = get_document_projection(&mut conn, "doc-sync")?.ok_or("missing proj")?;
    assert_eq!(proj.title, "Local start + remote + local2");

    let queued = list_queued_history_updates(&mut conn, DOCUMENTS_APP_KIND, "doc-sync")?;
    assert_eq!(queued.len(), 1);
    let raw = decode_base64(&queued.first().ok_or("missing queued")?.update_data)?;
    let meta = get_import_blob_metadata(&raw)?;
    assert_ne!(meta.partial_start_version_vector, empty_version_vector());
    Ok(())
}

#[test]
fn batch_edit_rolls_back_atomically_on_partial_error() -> Result<(), Box<dyn std::error::Error>> {
    let dir = TempTestDir::new("editing-batch-rollback");
    let mut conn = open_chacha_db(&dir, "batch.db", 0x16);
    let mut rng = TestRng(31);
    seed_container(&mut conn, "c-1")?;

    let mut mgr = DocumentSessionManager::new();
    let mut opts = OpenDocumentSessionOptions::new("doc-b", 120, "2026-04-01T00:00:00Z");
    opts.create_if_missing = true;
    opts.initial_text = Some("Original".to_owned());
    let _ = mgr.open_session(&mut conn, &mut rng, &opts)?;

    let err = mgr.apply_edit(
        &mut conn,
        &mut rng,
        "doc-b",
        &DocumentSessionEdit::Batch(vec![
            DocumentSessionEdit::SetText {
                text: "Should roll back".to_owned(),
            },
            DocumentSessionEdit::UpsertRow {
                row_id: String::new(),
                fields: tearleads_core::canonical::StringMap::new(),
                replace_all_fields: false,
                attribution: DocumentRowAttribution {
                    user_id: "u1".to_owned(),
                    at: "2026-04-01T00:01:00Z".to_owned(),
                },
            },
        ]),
        DocumentSessionCommitMode::StageOnly,
        "2026-04-01T00:01:00Z",
    );
    assert!(matches!(err, Err(EditingError::InvalidInput(_))));
    let session = mgr.get("doc-b").ok_or("missing")?;
    assert!(!session.unsaved_local_edits());
    assert_eq!(
        session
            .snapshot(None, ProjectionSliceChanges::default())
            .text,
        "Original"
    );

    // Mid-batch UTF-16 surrogate-pair split must also roll back completely without leaking ops.
    let split_err = mgr.apply_edit(
        &mut conn,
        &mut rng,
        "doc-b",
        &DocumentSessionEdit::Batch(vec![
            DocumentSessionEdit::SetText {
                text: "🚀".to_owned(),
            },
            DocumentSessionEdit::SpliceText {
                pos: 1,
                delete_len: 0,
                insert: "x".to_owned(),
                encoding: crate::editing::TextSpliceEncoding::Utf16,
            },
        ]),
        DocumentSessionCommitMode::StageOnly,
        "2026-04-01T00:02:00Z",
    );
    assert!(matches!(split_err, Err(EditingError::InvalidInput(_))));
    let after_next = mgr.apply_edit(
        &mut conn,
        &mut rng,
        "doc-b",
        &DocumentSessionEdit::SpliceText {
            pos: 8,
            delete_len: 0,
            insert: "!".to_owned(),
            encoding: crate::editing::TextSpliceEncoding::Unicode,
        },
        DocumentSessionCommitMode::Immediate,
        "2026-04-01T00:03:00Z",
    )?;
    assert_eq!(after_next.text, "Original!");
    Ok(())
}

#[test]
fn deferred_birth_and_defer_remote_sync_survive_close_and_reopen()
-> Result<(), Box<dyn std::error::Error>> {
    let dir = TempTestDir::new("editing-defer-reopen");
    let mut conn = open_chacha_db(&dir, "defer-reopen.db", 0x17);
    let mut rng = TestRng(41);
    seed_container(&mut conn, "c-1")?;

    let mut mgr = DocumentSessionManager::new();
    let mut opts = OpenDocumentSessionOptions::new("doc-def-reopen", 130, "2026-04-01T00:00:00Z");
    opts.container_id = Some("c-1".to_owned());
    opts.document_kind = "file".to_owned();
    opts.create_if_missing = true;
    opts.defer_initial_update = true;
    let created = mgr.open_session(&mut conn, &mut rng, &opts)?;
    assert!(created.defer_initial_update);

    assert!(mgr.close_session("doc-def-reopen"));
    let mut reopen_opts =
        OpenDocumentSessionOptions::new("doc-def-reopen", 130, "2026-04-01T00:01:00Z");
    reopen_opts.create_if_missing = false;
    let reopened = mgr.open_session(&mut conn, &mut rng, &reopen_opts)?;
    assert!(reopened.defer_initial_update);
    assert!(reopened.has_pending_local_writes);
    assert_eq!(
        list_queued_history_updates(&mut conn, DOCUMENTS_APP_KIND, "doc-def-reopen")?.len(),
        0
    );

    let settled = mgr.settle_deferred_initial_update(
        &mut conn,
        &mut rng,
        "doc-def-reopen",
        "2026-04-01T00:02:00Z",
    )?;
    assert!(!settled.defer_initial_update);
    assert!(settled.queued_update_id.is_some());

    let deferred = mgr.apply_edit(
        &mut conn,
        &mut rng,
        "doc-def-reopen",
        &DocumentSessionEdit::SetText {
            text: "Deferred body".to_owned(),
        },
        DocumentSessionCommitMode::DeferRemoteSync,
        "2026-04-01T00:03:00Z",
    )?;
    assert!(deferred.queued_update_id.is_none());
    assert!(mgr.close_session("doc-def-reopen"));

    let reopened_active = mgr.open_session(&mut conn, &mut rng, &reopen_opts)?;
    assert!(!reopened_active.defer_initial_update);
    assert!(reopened_active.has_pending_local_writes);
    assert_eq!(reopened_active.text, "Deferred body");
    let flushed = mgr.apply_edit(
        &mut conn,
        &mut rng,
        "doc-def-reopen",
        &DocumentSessionEdit::SpliceText {
            pos: 13,
            delete_len: 0,
            insert: " + synced".to_owned(),
            encoding: crate::editing::TextSpliceEncoding::Unicode,
        },
        DocumentSessionCommitMode::Immediate,
        "2026-04-01T00:04:00Z",
    )?;
    assert!(flushed.queued_update_id.is_some());
    assert_eq!(flushed.pending_base_version, flushed.version_vector);
    Ok(())
}

#[test]
fn sync_refresh_all_isolates_per_session_failures() -> Result<(), Box<dyn std::error::Error>> {
    let dir = TempTestDir::new("editing-refresh-isolate");
    let mut conn = open_chacha_db(&dir, "refresh-iso.db", 0x18);
    let mut rng = TestRng(47);
    seed_container(&mut conn, "c-1")?;

    let mut mgr = DocumentSessionManager::new();
    for (lid, text) in [("doc-1-bad", "Bad"), ("doc-2-ok", "Ok")] {
        let mut opts = OpenDocumentSessionOptions::new(lid, 140, "2026-04-01T00:00:00Z");
        opts.container_id = Some("c-1".to_owned());
        opts.create_if_missing = true;
        opts.initial_text = Some(text.to_owned());
        let _ = mgr.open_session(&mut conn, &mut rng, &opts)?;
    }

    let _ = conn.exec(&SqlQuery {
        sql: r#"UPDATE "document_history_updates" SET update_data = '!!!corrupt!!!'
                WHERE app_kind = 'documents' AND local_id = 'doc-1-bad'"#
            .to_owned(),
        bindings: Vec::new(),
    })?;
    let _ = conn.exec(&SqlQuery {
        sql: r#"UPDATE "documents" SET snapshot_end_version = 'forced-diff'
                WHERE app_kind = 'documents' AND local_id = 'doc-1-bad'"#
            .to_owned(),
        bindings: Vec::new(),
    })?;

    let remote = create_document_with_peer_id(241)?;
    let base_bytes = export_updates_since(mgr.get("doc-2-ok").ok_or("missing")?.doc(), None)?;
    import_updates(&remote, &[base_bytes.as_slice()])?;
    let base_vv = encode_version_vector(&remote);
    set_document_text(&remote, "Ok + remote")?;
    let delta = export_updates_since(&remote, Some(&base_vv))?;
    let next_vv = encode_version_vector(&remote);
    append_history_updates(
        &mut conn,
        &[DocumentHistoryUpdate {
            id: "remote:ok2".to_owned(),
            app_kind: DOCUMENTS_APP_KIND.to_owned(),
            local_id: "doc-2-ok".to_owned(),
            update_data: encode_base64(&delta),
            created_at: "2026-04-01T00:01:00Z".to_owned(),
            state: HistoryUpdateState::SettledTail {
                origin: SettledTailOrigin::Remote,
                rekey_count: 0,
            },
        }],
    )?;
    let mut rec = get_document(&mut conn, DOCUMENTS_APP_KIND, "doc-2-ok")?.ok_or("missing")?;
    rec.snapshot_end_version = next_vv;
    let _ = upsert_document(&mut conn, &rec)?;

    let failures = mgr.sync_refresh_all(&mut conn);
    assert_eq!(failures.len(), 1);
    assert_eq!(failures.first().map(|(l, _)| l.as_str()), Some("doc-1-bad"));
    assert!(!mgr.is_open("doc-1-bad"));
    let ok_snap = mgr
        .get("doc-2-ok")
        .ok_or("missing")?
        .snapshot(None, ProjectionSliceChanges::default());
    assert_eq!(ok_snap.text, "Ok + remote");
    Ok(())
}
