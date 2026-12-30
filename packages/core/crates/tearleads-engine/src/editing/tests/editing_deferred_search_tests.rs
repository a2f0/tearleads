use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort as _};
use tearleads_client::repos::documents::{get_document, get_document_projection, upsert_document};
use tearleads_client::repos::search::search_documents_hybrid;

use super::editing_sessions_tests::seed_container;
use crate::editing::{
    ApplySessionEditRequest, DocumentSession, DocumentSessionCommitMode, DocumentSessionEdit,
    DocumentSessionManager, OpenDocumentSessionOptions, SessionSearchIndexEvent,
    SessionSearchIndexState, TextSpliceEncoding, read_index_backfill_progress,
    run_index_backfill_batch, transition_session_search_index,
};
use crate::test_support::{TempTestDir, TestRng, open_chacha_db};

fn open_note_in_manager(
    mgr: &mut DocumentSessionManager,
    conn: &mut tearleads_sqlite::NativeSqliteConnection,
    rng: &mut TestRng,
    local_id: &str,
    peer_id: u64,
    initial_text: &str,
) -> Result<(), Box<dyn std::error::Error>> {
    let mut opts = OpenDocumentSessionOptions::new(local_id, peer_id, "2026-04-01T00:00:00Z");
    opts.container_id = Some("c-1".to_owned());
    opts.organization_id = Some("org-1".to_owned());
    opts.create_if_missing = true;
    opts.initial_text = Some(initial_text.to_owned());
    let _ = mgr.open_session(conn, rng, &opts)?;
    Ok(())
}

fn open_note_fixture(
    name: &str,
    key_byte: u8,
    local_id: &str,
    initial_text: &str,
) -> Result<
    (
        TempTestDir,
        tearleads_sqlite::NativeSqliteConnection,
        TestRng,
        DocumentSessionManager,
    ),
    Box<dyn std::error::Error>,
> {
    let dir = TempTestDir::new(name);
    let mut conn = open_chacha_db(&dir, "deferred.db", key_byte);
    let mut rng = TestRng(key_byte);
    seed_container(&mut conn, "c-1")?;
    let mut mgr = DocumentSessionManager::new();
    open_note_in_manager(&mut mgr, &mut conn, &mut rng, local_id, 7, initial_text)?;
    Ok((dir, conn, rng, mgr))
}

fn set_note_text(
    mgr: &mut DocumentSessionManager,
    conn: &mut tearleads_sqlite::NativeSqliteConnection,
    rng: &mut TestRng,
    local_id: &str,
    text: &str,
    mode: DocumentSessionCommitMode,
    now_iso: &str,
) -> Result<(), Box<dyn std::error::Error>> {
    let _ = mgr.apply_edit(
        conn,
        rng,
        local_id,
        &DocumentSessionEdit::SetText {
            text: text.to_owned(),
        },
        mode,
        now_iso,
    )?;
    Ok(())
}

fn fts_hits(
    conn: &mut tearleads_sqlite::NativeSqliteConnection,
    query: &str,
) -> Result<Vec<String>, Box<dyn std::error::Error>> {
    Ok(search_documents_hybrid(conn, query, 10)?)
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
fn session_edits_update_projections_immediately_while_deferring_fts5_until_flush()
-> Result<(), Box<dyn std::error::Error>> {
    let (_dir, mut conn, mut rng, mut mgr) = open_note_fixture(
        "deferred-search-basic",
        0x31,
        "note-1",
        "InitialTitle\noriginalbody",
    )?;
    assert!(!mgr.has_deferred_search_indexes());
    assert_eq!(
        search_documents_hybrid(&mut conn, "originalbody", 10)?,
        vec!["note-1"]
    );

    let edit = DocumentSessionEdit::SpliceText {
        pos: 25,
        delete_len: 0,
        insert: " zephyrtoken".to_owned(),
        encoding: TextSpliceEncoding::Unicode,
    };
    let _ = mgr.apply_edit_request(
        &mut conn,
        &mut rng,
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

    assert!(mgr.has_deferred_search_indexes());
    assert_eq!(mgr.next_deferred_search_flush_ms(1_000), Some(11_000));
    let proj = get_document_projection(&mut conn, "note-1")?.ok_or("missing projection")?;
    assert_eq!(proj.title, "InitialTitle");
    let body_res = conn.exec(&SqlQuery {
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
    assert_eq!(fts_hits(&mut conn, "zephyrtoken")?, Vec::<String>::new());
    assert_eq!(
        mgr.flush_due_deferred_search_indexes(&mut conn, 10_999, 1_000),
        0
    );
    assert_eq!(
        mgr.flush_due_deferred_search_indexes(&mut conn, 11_000, 1_000),
        1
    );
    assert!(!mgr.has_deferred_search_indexes());
    assert_eq!(fts_hits(&mut conn, "zephyrtoken")?, vec!["note-1"]);
    assert_eq!(fts_hits(&mut conn, "phyrtok")?, vec!["note-1"]);
    Ok(())
}

#[test]
fn flushing_deferred_search_never_leaks_uncommitted_stage_only_edits()
-> Result<(), Box<dyn std::error::Error>> {
    let (_dir, mut conn, mut rng, mut mgr) =
        open_note_fixture("deferred-search-staged", 0x32, "note-2", "Start")?;
    set_note_text(
        &mut mgr,
        &mut conn,
        &mut rng,
        "note-2",
        "Start committedalpha",
        DocumentSessionCommitMode::Immediate,
        "2026-04-01T00:00:01Z",
    )?;
    set_note_text(
        &mut mgr,
        &mut conn,
        &mut rng,
        "note-2",
        "Start committedalpha secretstagedbeta",
        DocumentSessionCommitMode::StageOnly,
        "2026-04-01T00:00:02Z",
    )?;
    assert!(
        mgr.get("note-2")
            .is_some_and(DocumentSession::unsaved_local_edits)
    );

    assert!(mgr.flush_session_search_index(&mut conn, "note-2")?);
    assert_eq!(fts_hits(&mut conn, "committedalpha")?, vec!["note-2"]);
    assert_eq!(
        fts_hits(&mut conn, "secretstagedbeta")?,
        Vec::<String>::new()
    );
    assert_eq!(fts_hits(&mut conn, "stagedbet")?, Vec::<String>::new());
    Ok(())
}

#[test]
fn ungraceful_session_drop_is_recovered_by_index_backfill_and_peer_recovery_preserves_deferred()
-> Result<(), Box<dyn std::error::Error>> {
    let (_dir, mut conn, mut rng, mut mgr) =
        open_note_fixture("deferred-search-crash", 0x33, "note-3", "Before")?;
    set_note_text(
        &mut mgr,
        &mut conn,
        &mut rng,
        "note-3",
        "Before crashrecoveredword",
        DocumentSessionCommitMode::Immediate,
        "2026-04-01T00:00:01Z",
    )?;
    assert!(mgr.has_deferred_search_indexes());
    drop(mgr);

    let progress = read_index_backfill_progress(&mut conn)?;
    assert_eq!((progress.search_total, progress.search_indexed), (1, 0));
    let batch = run_index_backfill_batch(&mut conn, 16)?;
    assert!(batch.done && batch.processed_documents == 1);
    assert_eq!(
        search_documents_hybrid(&mut conn, "crashrecoveredword", 10)?,
        vec!["note-3"]
    );

    let mut mgr = DocumentSessionManager::new();
    let mut opts = OpenDocumentSessionOptions::new("note-3", 9, "2026-04-01T00:00:02Z");
    opts.container_id = Some("c-1".to_owned());
    let _ = mgr.open_session(&mut conn, &mut rng, &opts)?;
    set_note_text(
        &mut mgr,
        &mut conn,
        &mut rng,
        "note-3",
        "Before crashrecoveredword peerrecoveredtoken",
        DocumentSessionCommitMode::Immediate,
        "2026-04-01T00:00:03Z",
    )?;
    assert!(mgr.has_deferred_search_indexes());
    assert_eq!(
        search_documents_hybrid(&mut conn, "peerrecoveredtoken", 10)?,
        Vec::<String>::new()
    );

    // Simulate `commit_peer_recovery_cas`: advance `peer_salt` without
    // re-materializing FTS5 projections. Refreshing must keep `Deferred`.
    let mut rec = get_document(&mut conn, "documents", "note-3")?.ok_or("missing doc")?;
    rec.peer_salt = Some("rebased-salt-2".to_owned());
    let _ = upsert_document(&mut conn, &rec)?;
    assert!(mgr.sync_refresh_all(&mut conn).is_empty());
    assert!(mgr.has_deferred_search_indexes());

    assert_eq!(mgr.flush_all_deferred_search_indexes(&mut conn), 1);
    assert!(!mgr.has_deferred_search_indexes());
    assert_eq!(
        search_documents_hybrid(&mut conn, "peerrecoveredtoken", 10)?,
        vec!["note-3"]
    );
    Ok(())
}

#[test]
fn batch_deferred_search_flush_continues_past_one_corrupt_session()
-> Result<(), Box<dyn std::error::Error>> {
    let (_dir, mut conn, mut rng, mut mgr) =
        open_note_fixture("deferred-search-corrupt", 0x34, "note-a-bad", "Bad")?;
    open_note_in_manager(&mut mgr, &mut conn, &mut rng, "note-b-good", 8, "Good")?;

    for (id, text, mode, iso) in [
        (
            "note-a-bad",
            "Bad committedbad",
            DocumentSessionCommitMode::Immediate,
            "2026-04-01T00:00:01Z",
        ),
        (
            "note-a-bad",
            "Bad committedbad staged",
            DocumentSessionCommitMode::StageOnly,
            "2026-04-01T00:00:02Z",
        ),
        (
            "note-b-good",
            "Good goodsiblingtoken",
            DocumentSessionCommitMode::Immediate,
            "2026-04-01T00:00:03Z",
        ),
    ] {
        set_note_text(&mut mgr, &mut conn, &mut rng, id, text, mode, iso)?;
    }
    let _ = conn.exec(&SqlQuery {
        sql: r#"UPDATE "document_history_updates" SET update_data = ?1 WHERE local_id = ?2"#
            .to_owned(),
        bindings: vec![
            SqlValue::Text("!!!not-valid-base64!!!".to_owned()),
            SqlValue::Text("note-a-bad".to_owned()),
        ],
    })?;

    assert_eq!(mgr.flush_all_deferred_search_indexes(&mut conn), 1);
    assert!(mgr.has_deferred_search_indexes());
    assert_eq!(
        search_documents_hybrid(&mut conn, "goodsiblingtoken", 10)?,
        vec!["note-b-good"]
    );
    Ok(())
}
