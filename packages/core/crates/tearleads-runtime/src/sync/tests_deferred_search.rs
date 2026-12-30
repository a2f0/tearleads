//! End-to-end Protobuf tests for Option 1A deferred FTS5 search flushing
//! across search, close, backfill, clearSession, and sync idle timers.

use tearleads_client::repos::search::search_documents_hybrid;
use tearleads_proto::engine::v1::{
    ApplyDocumentSessionEditResponse, ClearRemoteSyncStateRequest, ClearRemoteSyncStateResponse,
    ClearSessionRequest, ClearSessionResponse, CloseDocumentSessionRequest,
    CloseDocumentSessionResponse, DocumentSessionCommitMode, RunIndexBackfillBatchRequest,
    RunIndexBackfillBatchResponse, SearchDocumentsRequest, SearchDocumentsResponse,
    SetTextSessionEdit, SyncInitRequest, SyncInitResponse, SyncOnTimerRequest, SyncOnTimerResponse,
    SyncOnWsCloseRequest, SyncOnWsCloseResponse, SyncOnWsOpenRequest, SyncOnWsOpenResponse,
    SyncSetSessionRequest, SyncSetSessionResponse, SyncStepRequest, SyncStepResponse,
    document_session_edit, host_effect, search_result_item,
};

use crate::containers::tests_proto_containers::{TestRes, boot_root};
use crate::documents::tests_proto_documents::doc_rpc;
use crate::documents::tests_proto_sessions::{apply_doc_session_edit, open_doc_session, sess_rpc};
use crate::host_bridge::HostStoragePort;
use crate::sync::sync_background::DEFERRED_SEARCH_IDLE_FLUSH_MS;
use crate::tests_proto_dispatch::ProtoHarness;

fn set_note_text(
    h: &mut ProtoHarness,
    local_id: &str,
    text: &str,
    mode: DocumentSessionCommitMode,
) -> TestRes<ApplyDocumentSessionEditResponse> {
    apply_doc_session_edit(
        h,
        local_id,
        document_session_edit::Edit::SetText(SetTextSessionEdit {
            text: text.to_owned(),
        }),
        mode,
    )
}

fn raw_fts_hits(h: &ProtoHarness, query: &str) -> TestRes<Vec<String>> {
    let mut storage = HostStoragePort::new(&h.host);
    Ok(search_documents_hybrid(&mut storage, query, 25)?)
}

fn open_deferred_note(local_id: &str, token: &str, init_sync: bool) -> TestRes<ProtoHarness> {
    let mut h = ProtoHarness::open_migrated()?;
    let _ = boot_root(&mut h, "root-1", "org-sess")?;
    if init_sync {
        let mut init = SyncInitRequest::default();
        "https://api.example.test".clone_into(&mut init.api_origin);
        "user-1".clone_into(&mut init.user_id);
        "dev-1".clone_into(&mut init.device_id);
        let _: SyncInitResponse =
            h.call("tearleads.engine.v1.EngineSyncService/SyncInit", &init)?;
    }
    let _ = open_doc_session(&mut h, local_id, "root-1", "note", "seed-d", "Initial")?;
    let _ = set_note_text(
        &mut h,
        local_id,
        &format!("Initial {token}"),
        DocumentSessionCommitMode::Immediate,
    )?;
    assert_eq!(raw_fts_hits(&h, token)?, Vec::<String>::new());
    Ok(h)
}

#[test]
fn search_documents_flushes_deferred_session_fts5_for_word_and_trigram_queries() -> TestRes<()> {
    let mut h = open_deferred_note("note-search", "quasarbeacon", false)?;
    for query in ["quasarbeacon", "sarbeac"] {
        let mut req = SearchDocumentsRequest::default();
        query.clone_into(&mut req.query);
        req.limit = Some(25);
        let resp: SearchDocumentsResponse = h.call(
            "tearleads.engine.v1.EngineQueryService/SearchDocuments",
            &req,
        )?;
        let ids: Vec<String> = resp
            .items
            .into_iter()
            .filter_map(|item| match item.item {
                Some(search_result_item::Item::Document(doc)) => Some(doc.local_id.clone()),
                _ => None,
            })
            .collect();
        assert_eq!(ids, vec!["note-search"]);
    }
    assert!(!h.state.editing_sessions.has_deferred_search_indexes());
    Ok(())
}

#[test]
fn close_document_session_flushes_committed_edits_without_leaking_discarded_staged_text()
-> TestRes<()> {
    let mut h = open_deferred_note("note-close", "durablenebula", false)?;
    let _ = set_note_text(
        &mut h,
        "note-close",
        "Initial durablenebula discardedphantom",
        DocumentSessionCommitMode::StageOnly,
    )?;
    let closed: CloseDocumentSessionResponse = h.call(
        &sess_rpc("CloseDocumentSession"),
        &CloseDocumentSessionRequest {
            local_id: "note-close".to_owned(),
            discard_unsaved: true,
        },
    )?;
    assert!(closed.closed && closed.discarded_unsaved_edits);
    assert_eq!(raw_fts_hits(&h, "durablenebula")?, vec!["note-close"]);
    assert_eq!(raw_fts_hits(&h, "discardedphantom")?, Vec::<String>::new());
    Ok(())
}

#[test]
fn backfill_batch_respects_read_only_and_flushes_dirty_open_sessions_when_writable() -> TestRes<()>
{
    let mut h = open_deferred_note("note-bf", "backfillcomet", false)?;
    let ro: RunIndexBackfillBatchResponse = h.call(
        &doc_rpc("RunIndexBackfillBatch"),
        &RunIndexBackfillBatchRequest {
            batch_limit: Some(16),
            after_document_local_id: None,
            read_only: true,
        },
    )?;
    assert_eq!((ro.processed_documents, ro.remaining_documents), (0, 1));
    assert_eq!(raw_fts_hits(&h, "backfillcomet")?, Vec::<String>::new());

    let rw: RunIndexBackfillBatchResponse = h.call(
        &doc_rpc("RunIndexBackfillBatch"),
        &RunIndexBackfillBatchRequest {
            batch_limit: Some(16),
            after_document_local_id: None,
            read_only: false,
        },
    )?;
    assert!(rw.done && rw.processed_documents == 1 && rw.remaining_documents == 0);
    assert_eq!(raw_fts_hits(&h, "backfillcomet")?, vec!["note-bf"]);
    assert!(!h.state.editing_sessions.has_deferred_search_indexes());
    Ok(())
}

fn first_scheduled_timer(
    status: Option<&tearleads_proto::engine::v1::SyncStatus>,
) -> Option<(u64, u64)> {
    status
        .map_or(&[][..], |s| s.effects.as_slice())
        .iter()
        .find_map(|eff| match &eff.effect {
            Some(host_effect::Effect::ScheduleTimer(t)) => Some((t.timer_id, t.delay_ms)),
            _ => None,
        })
}

#[test]
fn sync_step_schedules_idle_flush_timer_and_flushes_after_pause() -> TestRes<()> {
    let mut h = open_deferred_note("note-idle", "pulsarword", true)?;
    let step1: SyncStepResponse = h.call(
        "tearleads.engine.v1.EngineSyncService/SyncStep",
        &SyncStepRequest {},
    )?;
    assert_eq!(
        first_scheduled_timer(step1.status.as_ref()).map(|(_, delay)| delay),
        Some(DEFERRED_SEARCH_IDLE_FLUSH_MS)
    );
    assert_eq!(raw_fts_hits(&h, "pulsarword")?, Vec::<String>::new());

    h.host.advance_ms(DEFERRED_SEARCH_IDLE_FLUSH_MS);
    let _: SyncStepResponse = h.call(
        "tearleads.engine.v1.EngineSyncService/SyncStep",
        &SyncStepRequest {},
    )?;
    assert_flushed(&h, "pulsarword", "note-idle")
}

fn assert_flushed(h: &ProtoHarness, query: &str, expected_id: &str) -> TestRes<()> {
    assert!(!h.state.editing_sessions.has_deferred_search_indexes());
    assert_eq!(raw_fts_hits(h, query)?, vec![expected_id]);
    Ok(())
}

#[test]
fn clear_session_flushes_deferred_fts5_before_dropping_sessions() -> TestRes<()> {
    let mut h = open_deferred_note("note-clear", "solsticetoken", false)?;
    let cleared: ClearSessionResponse = h.call(
        "tearleads.engine.v1.EngineSystemService/ClearSession",
        &ClearSessionRequest {},
    )?;
    assert!(cleared.cleared);
    assert_eq!(raw_fts_hits(&h, "solsticetoken")?, vec!["note-clear"]);
    Ok(())
}

#[test]
fn backfill_batch_reserves_cursor_slot_when_deferred_sessions_reach_limit() -> TestRes<()> {
    let mut h = open_deferred_note("note-bf-1", "batchtokenone", false)?;
    for (id, seed, token) in [
        ("note-bf-2", "seed-2", "batchtokentwo"),
        ("note-bf-3", "seed-3", "batchtokenthree"),
    ] {
        let _ = open_doc_session(&mut h, id, "root-1", "note", seed, "Initial")?;
        let _ = set_note_text(
            &mut h,
            id,
            &format!("Initial {token}"),
            DocumentSessionCommitMode::Immediate,
        )?;
    }
    let first: RunIndexBackfillBatchResponse = h.call(
        &doc_rpc("RunIndexBackfillBatch"),
        &RunIndexBackfillBatchRequest {
            batch_limit: Some(2),
            after_document_local_id: None,
            read_only: false,
        },
    )?;
    assert!(!first.done);
    assert_eq!(
        (first.processed_documents, first.remaining_documents),
        (2, 1)
    );
    assert!(first.next_document_cursor.is_some());
    Ok(())
}

#[test]
fn ws_close_preserves_deferred_search_idle_flush_timer() -> TestRes<()> {
    let mut h = open_deferred_note("note-wsclose", "wsclosetoken", true)?;
    let mut session = SyncSetSessionRequest::default();
    "tok-1".clone_into(&mut session.token);
    "user-1".clone_into(&mut session.user_id);
    let _: SyncSetSessionResponse = h.call(
        "tearleads.engine.v1.EngineSyncService/SyncSetSession",
        &session,
    )?;
    let opened: SyncOnWsOpenResponse = h.call(
        "tearleads.engine.v1.EngineSyncService/SyncOnWsOpen",
        &SyncOnWsOpenRequest {},
    )?;
    let (timer_id, delay_ms) = first_scheduled_timer(opened.status.as_ref())
        .ok_or("expected deferred search idle timer on ws open")?;
    assert_eq!(delay_ms, DEFERRED_SEARCH_IDLE_FLUSH_MS);

    let closed: SyncOnWsCloseResponse = h.call(
        "tearleads.engine.v1.EngineSyncService/SyncOnWsClose",
        &SyncOnWsCloseRequest { code: Some(1006) },
    )?;
    let cancelled = closed
        .status
        .as_ref()
        .map_or(&[][..], |s| s.effects.as_slice())
        .iter()
        .any(|eff| matches!(eff.effect, Some(host_effect::Effect::CancelTimer(_))));
    assert!(!cancelled);

    h.host.advance_ms(DEFERRED_SEARCH_IDLE_FLUSH_MS);
    let _: SyncOnTimerResponse = h.call(
        "tearleads.engine.v1.EngineSyncService/SyncOnTimer",
        &SyncOnTimerRequest { timer_id },
    )?;
    assert_flushed(&h, "wsclosetoken", "note-wsclose")
}

#[test]
fn clear_remote_sync_state_flushes_deferred_fts5_before_clearing_sessions() -> TestRes<()> {
    let mut h = open_deferred_note("note-reset", "remoteresettoken", false)?;
    let _: ClearRemoteSyncStateResponse = h.call(
        "tearleads.engine.v1.EngineSyncService/ClearRemoteSyncState",
        &ClearRemoteSyncStateRequest {
            organization_id: "org-sess".to_owned(),
            now_iso: None,
            replacement: None,
        },
    )?;
    assert!(h.state.editing_sessions.is_empty());
    assert_eq!(raw_fts_hits(&h, "remoteresettoken")?, vec!["note-reset"]);
    Ok(())
}
