use tearleads_client::ports::{SqlQuery, StoragePort as _};
use tearleads_client::repos::documents::{get_document_projection, upsert_document};
use tearleads_client::repos::history::{append_history_updates, settle_queued_history_update};

use super::session_fixture::{
    CREATED_AT, EditingDevice, TestResult, insert_text, note_in, pulled_update, set_text,
};
use crate::crdt::document_shape::{DocumentRowAttribution, set_document_text};
use crate::crdt::{
    create_document_with_peer_id, decode_base64, empty_version_vector, encode_version_vector,
    export_updates_since, get_import_blob_metadata, import_updates,
};
use crate::editing::{
    DOCUMENTS_APP_KIND, DocumentSessionCommitMode, DocumentSessionEdit, EditingError,
    OpenDocumentSessionOptions,
};
use crate::materializer::ProjectionSliceChanges;

#[test]
fn open_session_preserves_sync_columns_merges_remote_pull_and_clears_queue_flag() -> TestResult {
    let mut dev = EditingDevice::new("editing-sync-interleave", 23, &["c-1"])?;
    let opened = dev.open(&note_in("c-1", "doc-sync", 111, "Local start"))?;
    assert!(opened.has_pending_local_writes);

    let remote_doc = create_document_with_peer_id(222)?;
    let local_bytes = export_updates_since(dev.mgr.get("doc-sync").ok_or("missing")?.doc(), None)?;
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
        &mut dev.conn,
        DOCUMENTS_APP_KIND,
        "doc-sync",
        queued_uid,
    )?);
    append_history_updates(
        &mut dev.conn,
        &[pulled_update(
            DOCUMENTS_APP_KIND,
            "doc-sync",
            "remote:u1",
            &remote_delta,
            "2026-04-01T00:01:00Z",
        )],
    )?;
    let mut rec = dev.record("doc-sync")?;
    rec.document_id = Some("srv-sync-1".to_owned());
    rec.last_commit_lsn = Some("42".to_owned());
    rec.committed_version = Some(remote_vv.clone());
    rec.access_state_hash = Some("ash-xyz".to_owned());
    rec.pull_continuation = Some("cont-7".to_owned());
    rec.snapshot_end_version.clone_from(&remote_vv);
    rec.pending_base_version = Some(remote_vv);
    let _ = upsert_document(&mut dev.conn, &rec)?;

    assert!(dev.mgr.sync_refresh_all(&mut dev.conn).is_empty());
    let refreshed = dev.open(&OpenDocumentSessionOptions::new(
        "doc-sync",
        111,
        "2026-04-01T00:01:30Z",
    ))?;
    assert!(!refreshed.has_pending_local_writes);
    assert_eq!(refreshed.document_id.as_deref(), Some("srv-sync-1"));
    assert_eq!(refreshed.text, "Local start + remote");

    let after = dev.save(
        "doc-sync",
        &insert_text(20, " + local2"),
        "2026-04-01T00:02:00Z",
    )?;
    assert_eq!(after.text, "Local start + remote + local2");
    let persisted = dev.record("doc-sync")?;
    assert_eq!(persisted.document_id.as_deref(), Some("srv-sync-1"));
    assert_eq!(persisted.last_commit_lsn.as_deref(), Some("42"));
    assert_eq!(persisted.access_state_hash.as_deref(), Some("ash-xyz"));
    assert_eq!(persisted.pull_continuation.as_deref(), Some("cont-7"));
    let proj = get_document_projection(&mut dev.conn, "doc-sync")?.ok_or("missing proj")?;
    assert_eq!(proj.title, "Local start + remote + local2");

    let queued = dev.queued("doc-sync")?;
    assert_eq!(queued.len(), 1);
    let raw = decode_base64(&queued.first().ok_or("missing queued")?.update_data)?;
    let meta = get_import_blob_metadata(&raw)?;
    assert_ne!(meta.partial_start_version_vector, empty_version_vector());
    Ok(())
}

#[test]
fn batch_edit_rolls_back_atomically_on_partial_error() -> TestResult {
    let mut dev = EditingDevice::new("editing-batch-rollback", 31, &["c-1"])?;
    let _ = dev.open(&note_in("c-1", "doc-b", 120, "Original"))?;

    let err = dev.stage(
        "doc-b",
        &DocumentSessionEdit::Batch(vec![
            set_text("Should roll back"),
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
        "2026-04-01T00:01:00Z",
    );
    assert!(matches!(err, Err(EditingError::InvalidInput(_))));
    let session = dev.mgr.get("doc-b").ok_or("missing")?;
    assert!(!session.unsaved_local_edits());
    assert_eq!(
        session
            .snapshot(None, ProjectionSliceChanges::default())
            .text,
        "Original"
    );

    // Mid-batch UTF-16 surrogate-pair split must also roll back completely without leaking ops.
    let split_err = dev.stage(
        "doc-b",
        &DocumentSessionEdit::Batch(vec![
            set_text("🚀"),
            DocumentSessionEdit::SpliceText {
                pos: 1,
                delete_len: 0,
                insert: "x".to_owned(),
                encoding: crate::editing::TextSpliceEncoding::Utf16,
            },
        ]),
        "2026-04-01T00:02:00Z",
    );
    assert!(matches!(split_err, Err(EditingError::InvalidInput(_))));
    let after_next = dev.save("doc-b", &insert_text(8, "!"), "2026-04-01T00:03:00Z")?;
    assert_eq!(after_next.text, "Original!");
    Ok(())
}

#[test]
fn deferred_birth_and_defer_remote_sync_survive_close_and_reopen() -> TestResult {
    let mut dev = EditingDevice::new("editing-defer-reopen", 41, &["c-1"])?;
    let mut opts = OpenDocumentSessionOptions::new("doc-def-reopen", 130, CREATED_AT);
    opts.container_id = Some("c-1".to_owned());
    opts.document_kind = "file".to_owned();
    opts.defer_initial_update = true;
    let created = dev.open(&opts)?;
    assert!(created.defer_initial_update);

    assert!(dev.mgr.close_session("doc-def-reopen"));
    let mut reopen_opts =
        OpenDocumentSessionOptions::new("doc-def-reopen", 130, "2026-04-01T00:01:00Z");
    reopen_opts.create_if_missing = false;
    let reopened = dev.open(&reopen_opts)?;
    assert!(reopened.defer_initial_update);
    assert!(reopened.has_pending_local_writes);
    assert_eq!(dev.queued("doc-def-reopen")?.len(), 0);

    let settled = dev.mgr.settle_deferred_initial_update(
        &mut dev.conn,
        &mut dev.rng,
        "doc-def-reopen",
        "2026-04-01T00:02:00Z",
    )?;
    assert!(!settled.defer_initial_update);
    assert!(settled.queued_update_id.is_some());

    let deferred = dev.edit(
        "doc-def-reopen",
        &set_text("Deferred body"),
        DocumentSessionCommitMode::DeferRemoteSync,
        "2026-04-01T00:03:00Z",
    )?;
    assert!(deferred.queued_update_id.is_none());
    assert!(dev.mgr.close_session("doc-def-reopen"));

    let reopened_active = dev.open(&reopen_opts)?;
    assert!(!reopened_active.defer_initial_update);
    assert!(reopened_active.has_pending_local_writes);
    assert_eq!(reopened_active.text, "Deferred body");
    let flushed = dev.save(
        "doc-def-reopen",
        &insert_text(13, " + synced"),
        "2026-04-01T00:04:00Z",
    )?;
    assert!(flushed.queued_update_id.is_some());
    assert_eq!(flushed.pending_base_version, flushed.version_vector);
    Ok(())
}

#[test]
fn sync_refresh_all_isolates_per_session_failures() -> TestResult {
    let mut dev = EditingDevice::new("editing-refresh-isolate", 47, &["c-1"])?;
    for (lid, text) in [("doc-1-bad", "Bad"), ("doc-2-ok", "Ok")] {
        let _ = dev.open(&note_in("c-1", lid, 140, text))?;
    }

    let _ = dev.conn.exec(&SqlQuery {
        sql: r#"UPDATE "document_history_updates" SET update_data = '!!!corrupt!!!'
                WHERE app_kind = 'documents' AND local_id = 'doc-1-bad'"#
            .to_owned(),
        bindings: Vec::new(),
    })?;
    let _ = dev.conn.exec(&SqlQuery {
        sql: r#"UPDATE "documents" SET snapshot_end_version = 'forced-diff'
                WHERE app_kind = 'documents' AND local_id = 'doc-1-bad'"#
            .to_owned(),
        bindings: Vec::new(),
    })?;

    let remote = create_document_with_peer_id(241)?;
    let base_bytes = export_updates_since(dev.mgr.get("doc-2-ok").ok_or("missing")?.doc(), None)?;
    import_updates(&remote, &[base_bytes.as_slice()])?;
    let base_vv = encode_version_vector(&remote);
    set_document_text(&remote, "Ok + remote")?;
    let delta = export_updates_since(&remote, Some(&base_vv))?;
    let next_vv = encode_version_vector(&remote);
    append_history_updates(
        &mut dev.conn,
        &[pulled_update(
            DOCUMENTS_APP_KIND,
            "doc-2-ok",
            "remote:ok2",
            &delta,
            "2026-04-01T00:01:00Z",
        )],
    )?;
    let mut rec = dev.record("doc-2-ok")?;
    rec.snapshot_end_version = next_vv;
    let _ = upsert_document(&mut dev.conn, &rec)?;

    let failures = dev.mgr.sync_refresh_all(&mut dev.conn);
    assert_eq!(failures.len(), 1);
    assert_eq!(failures.first().map(|(l, _)| l.as_str()), Some("doc-1-bad"));
    assert!(!dev.mgr.is_open("doc-1-bad"));
    let ok_snap = dev
        .mgr
        .get("doc-2-ok")
        .ok_or("missing")?
        .snapshot(None, ProjectionSliceChanges::default());
    assert_eq!(ok_snap.text, "Ok + remote");
    Ok(())
}
