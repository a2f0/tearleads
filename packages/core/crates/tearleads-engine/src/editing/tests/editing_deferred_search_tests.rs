use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort as _};
use tearleads_client::repos::documents::{get_document_projection, upsert_document};
use tearleads_client::repos::search::search_documents_hybrid;

use super::session_fixture::{EditingDevice, TestResult, insert_text, note_in, set_text};
use crate::editing::{
    ApplySessionEditRequest, DocumentSession, DocumentSessionCommitMode, DocumentSessionManager,
    OpenDocumentSessionOptions, SessionSearchIndexEvent, SessionSearchIndexState,
    run_index_backfill_batch_with_cursor, transition_session_search_index,
};

/// A device with one note, open and indexed.
fn device_with_note(name: &str, seed: u8, local_id: &str, text: &str) -> TestResult<EditingDevice> {
    let mut dev = EditingDevice::new(name, seed, &["c-1"])?;
    let _ = dev.open(&note_in("c-1", local_id, 7, text))?;
    Ok(dev)
}

fn found(dev: &mut EditingDevice, query: &str) -> TestResult<Vec<String>> {
    Ok(search_documents_hybrid(&mut dev.conn, query, 10)?)
}

#[test]
fn session_search_index_state_machine_transitions_and_due_checks() {
    let s0 = SessionSearchIndexState::Fresh;
    assert!(!s0.is_deferred());
    assert_eq!(s0.due_flush_at_ms(1_000), None);
    assert!(!s0.is_due(5_000, 1_000));

    let s1 = transition_session_search_index(
        s0,
        SessionSearchIndexEvent::DeferredEditPersisted { at_ms: Some(2_000) },
    );
    assert!(s1.is_deferred());
    assert_eq!(s1.due_flush_at_ms(1_000), Some(3_000));
    assert!(!s1.is_due(2_999, 1_000));
    assert!(s1.is_due(3_000, 1_000));

    let s2 = transition_session_search_index(
        s1,
        SessionSearchIndexEvent::DeferredEditPersisted { at_ms: Some(2_800) },
    );
    assert_eq!(s2.due_flush_at_ms(1_000), Some(3_800));
    assert!(!s2.is_due(3_500, 1_000));
    assert!(s2.is_due(3_800, 1_000));

    let s3 = transition_session_search_index(s2, SessionSearchIndexEvent::SearchIndexSynced);
    assert_eq!(s3, SessionSearchIndexState::Fresh);
}

#[test]
fn session_edits_update_projections_immediately_while_deferring_fts5_until_flush() -> TestResult {
    let mut dev = device_with_note(
        "deferred-search-basic",
        0x31,
        "note-1",
        "InitialTitle\noriginalbody",
    )?;
    assert!(!dev.mgr.has_deferred_search_indexes());
    assert_eq!(found(&mut dev, "originalbody")?, vec!["note-1"]);

    let edit = insert_text(25, " zephyrtoken");
    let _ = dev.mgr.apply_edit_request(
        &mut dev.conn,
        &mut dev.rng,
        &ApplySessionEditRequest {
            local_id: "note-1",
            edit: &edit,
            attachment_projections: &[],
            commit_mode: DocumentSessionCommitMode::Immediate,
            base_version: None,
            now_iso: "2026-04-01T00:00:01Z",
            now_ms: Some(10_000),
        },
    )?;

    assert!(dev.mgr.has_deferred_search_indexes());
    assert_eq!(dev.mgr.next_deferred_search_flush_ms(1_000), Some(11_000));
    let proj = get_document_projection(&mut dev.conn, "note-1")?.ok_or("missing projection")?;
    assert_eq!(proj.title, "InitialTitle");
    let body_res = dev.conn.exec(&SqlQuery {
        sql: r#"SELECT text FROM "document_projection_text" WHERE local_id = ?1"#.to_owned(),
        bindings: vec![SqlValue::Text("note-1".to_owned())],
    })?;
    let body = match body_res
        .rows
        .first()
        .and_then(|row| row.columns.get("text"))
    {
        Some(SqlValue::Text(text)) => text.as_str(),
        _ => "",
    };
    assert!(body.contains("zephyrtoken"));
    assert_eq!(found(&mut dev, "zephyrtoken")?, Vec::<String>::new());
    assert_eq!(
        dev.mgr
            .flush_due_deferred_search_indexes(&mut dev.conn, 10_999, 1_000),
        0
    );
    assert_eq!(
        dev.mgr
            .flush_due_deferred_search_indexes(&mut dev.conn, 11_000, 1_000),
        1
    );
    assert!(!dev.mgr.has_deferred_search_indexes());
    assert_eq!(found(&mut dev, "zephyrtoken")?, vec!["note-1"]);
    assert_eq!(found(&mut dev, "phyrtok")?, vec!["note-1"]);
    Ok(())
}

#[test]
fn flushing_deferred_search_never_leaks_uncommitted_stage_only_edits() -> TestResult {
    let mut dev = device_with_note("deferred-search-staged", 0x32, "note-2", "Start")?;
    let _ = dev.save(
        "note-2",
        &set_text("Start committedalpha"),
        "2026-04-01T00:00:01Z",
    )?;
    let _ = dev.stage(
        "note-2",
        &set_text("Start committedalpha secretstagedbeta"),
        "2026-04-01T00:00:02Z",
    )?;
    assert!(
        dev.mgr
            .get("note-2")
            .is_some_and(DocumentSession::unsaved_local_edits)
    );

    assert!(
        dev.mgr
            .flush_session_search_index(&mut dev.conn, "note-2")?
    );
    assert_eq!(found(&mut dev, "committedalpha")?, vec!["note-2"]);
    assert_eq!(found(&mut dev, "secretstagedbeta")?, Vec::<String>::new());
    assert_eq!(found(&mut dev, "stagedbet")?, Vec::<String>::new());
    Ok(())
}

#[test]
fn ungraceful_session_drop_is_recovered_by_index_backfill_and_peer_recovery_preserves_deferred()
-> TestResult {
    let mut dev = device_with_note("deferred-search-crash", 0x33, "note-3", "Before")?;
    let _ = dev.save(
        "note-3",
        &set_text("Before crashrecoveredword"),
        "2026-04-01T00:00:01Z",
    )?;
    assert!(dev.mgr.has_deferred_search_indexes());
    dev.mgr = DocumentSessionManager::new();

    let batch = run_index_backfill_batch_with_cursor(&mut dev.conn, 16, None)?;
    assert!(batch.done && batch.processed_documents == 1);
    assert_eq!(found(&mut dev, "crashrecoveredword")?, vec!["note-3"]);

    let mut opts = OpenDocumentSessionOptions::new("note-3", 9, "2026-04-01T00:00:02Z");
    opts.container_id = Some("c-1".to_owned());
    let _ = dev.open(&opts)?;
    let _ = dev.save(
        "note-3",
        &set_text("Before crashrecoveredword peerrecoveredtoken"),
        "2026-04-01T00:00:03Z",
    )?;
    assert!(dev.mgr.has_deferred_search_indexes());
    assert_eq!(found(&mut dev, "peerrecoveredtoken")?, Vec::<String>::new());

    // Simulate `commit_peer_recovery_cas`: advance `peer_salt` without
    // re-materializing FTS5 projections. Refreshing must keep `Deferred`.
    let mut rec = dev.record("note-3")?;
    rec.peer_salt = Some("rebased-salt-2".to_owned());
    let _ = upsert_document(&mut dev.conn, &rec)?;
    assert!(dev.mgr.sync_refresh_all(&mut dev.conn).is_empty());
    assert!(dev.mgr.has_deferred_search_indexes());

    assert_eq!(dev.mgr.flush_all_deferred_search_indexes(&mut dev.conn), 1);
    assert!(!dev.mgr.has_deferred_search_indexes());
    assert_eq!(found(&mut dev, "peerrecoveredtoken")?, vec!["note-3"]);
    Ok(())
}

#[test]
fn batch_deferred_search_flush_continues_past_one_corrupt_session() -> TestResult {
    let mut dev = device_with_note("deferred-search-corrupt", 0x34, "note-a-bad", "Bad")?;
    let _ = dev.open(&note_in("c-1", "note-b-good", 8, "Good"))?;

    let _ = dev.save(
        "note-a-bad",
        &set_text("Bad committedbad"),
        "2026-04-01T00:00:01Z",
    )?;
    let _ = dev.stage(
        "note-a-bad",
        &set_text("Bad committedbad staged"),
        "2026-04-01T00:00:02Z",
    )?;
    let _ = dev.save(
        "note-b-good",
        &set_text("Good goodsiblingtoken"),
        "2026-04-01T00:00:03Z",
    )?;
    let _ = dev.conn.exec(&SqlQuery {
        sql: r#"UPDATE "document_history_updates" SET update_data = ?1 WHERE local_id = ?2"#
            .to_owned(),
        bindings: vec![
            SqlValue::Text("!!!not-valid-base64!!!".to_owned()),
            SqlValue::Text("note-a-bad".to_owned()),
        ],
    })?;

    assert_eq!(dev.mgr.flush_all_deferred_search_indexes(&mut dev.conn), 1);
    assert!(dev.mgr.has_deferred_search_indexes());
    assert_eq!(found(&mut dev, "goodsiblingtoken")?, vec!["note-b-good"]);
    Ok(())
}
