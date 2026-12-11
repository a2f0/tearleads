use super::document_index::{
    DocumentIndexEffect, DocumentIndexEvent, DocumentIndexMachineState, DocumentIndexName,
    DocumentIndexPassOutcome, DocumentIndexPassRequest, DocumentIndexPhase, DocumentIndexState,
    DocumentIndexesCoordinator, READY_INDEX_PASS, REFRESH_INDEX_PASS, transition_document_index,
};

#[test]
fn document_index_machine_lifecycle_and_coalesced_queue() {
    let s0 = DocumentIndexMachineState::new();
    assert_eq!(s0.phase, DocumentIndexPhase::Stopped);

    // Requests while stopped are ignored.
    let ignored = transition_document_index(s0, DocumentIndexEvent::Request(READY_INDEX_PASS));
    assert_eq!(ignored.effect, DocumentIndexEffect::None);
    assert!(!ignored.snapshot_changed);

    // Start -> Idle.
    let started = transition_document_index(ignored.state, DocumentIndexEvent::Start);
    assert_eq!(started.state.phase, DocumentIndexPhase::Idle);
    assert_eq!(started.effect, DocumentIndexEffect::None);

    // First request begins pass 1.
    let req1 = transition_document_index(
        started.state,
        DocumentIndexEvent::Request(DocumentIndexPassRequest {
            force_refresh: false,
            report_progress: true,
        }),
    );
    let DocumentIndexEffect::Begin(pass1) = req1.effect else {
        unreachable!("expected pass 1 to begin");
    };
    assert_eq!(pass1.pass_id, 1);
    assert!(!pass1.force_refresh);
    assert!(pass1.report_progress);

    // Progress while running updates snapshot to Indexing when remaining work exists.
    let prog = transition_document_index(
        req1.state,
        DocumentIndexEvent::Progress {
            pass_id: 1,
            indexed_count: 3,
            total_count: 10,
        },
    );
    assert!(prog.snapshot_changed);
    assert_eq!(
        prog.state.snapshot.state,
        DocumentIndexState::Indexing {
            indexed_count: 3,
            total_count: 10,
        }
    );

    // Multiple requests while running merge into one queued request (OR-ing flags).
    let q1 = transition_document_index(
        prog.state,
        DocumentIndexEvent::Request(DocumentIndexPassRequest {
            force_refresh: false,
            report_progress: false,
        }),
    );
    assert_eq!(q1.effect, DocumentIndexEffect::None);
    let q2 = transition_document_index(q1.state, DocumentIndexEvent::Request(REFRESH_INDEX_PASS));
    assert_eq!(q2.effect, DocumentIndexEffect::None);
    let DocumentIndexPhase::Running { queued, .. } = q2.state.phase else {
        unreachable!("expected running phase");
    };
    assert_eq!(
        queued,
        Some(DocumentIndexPassRequest {
            force_refresh: true,
            report_progress: false,
        })
    );
    verify_queued_pass_completion(q2.state);
}

fn verify_queued_pass_completion(state: DocumentIndexMachineState) {
    // Completing pass 1 with indexed_this_run == 0 and force_refresh == false does not bump revision,
    // immediately begins coalesced pass 2.
    let done1 = transition_document_index(
        state,
        DocumentIndexEvent::Completed {
            pass_id: 1,
            indexed_count: 10,
            indexed_this_run: 0,
            total_count: 10,
        },
    );
    assert_eq!(done1.state.snapshot.revision, 0);
    assert_eq!(
        done1.state.snapshot.state,
        DocumentIndexState::Ready {
            indexed_count: 10,
            total_count: 10,
        }
    );
    let DocumentIndexEffect::Begin(pass2) = done1.effect else {
        unreachable!("expected queued pass 2 to begin");
    };
    assert_eq!(pass2.pass_id, 2);
    assert!(pass2.force_refresh);

    // Progress on pass 2 (report_progress == false) does not regress Ready -> Indexing.
    let prog2 = transition_document_index(
        done1.state,
        DocumentIndexEvent::Progress {
            pass_id: 2,
            indexed_count: 10,
            total_count: 10,
        },
    );
    assert!(!prog2.snapshot_changed);
    assert_eq!(
        prog2.state.snapshot.state,
        DocumentIndexState::Ready {
            indexed_count: 10,
            total_count: 10,
        }
    );

    // Completing pass 2 (force_refresh == true) bumps revision even when indexed_this_run == 0.
    let done2 = transition_document_index(
        prog2.state,
        DocumentIndexEvent::Completed {
            pass_id: 2,
            indexed_count: 10,
            indexed_this_run: 0,
            total_count: 10,
        },
    );
    assert_eq!(done2.state.phase, DocumentIndexPhase::Idle);
    assert_eq!(done2.state.snapshot.revision, 1);
    assert!(done2.snapshot_changed);
}

#[test]
fn document_index_machine_drops_stale_pass_ids_across_restart_and_handles_errors() {
    let s = transition_document_index(DocumentIndexMachineState::new(), DocumentIndexEvent::Start)
        .state;
    let r1 = transition_document_index(s, DocumentIndexEvent::Request(READY_INDEX_PASS));
    let DocumentIndexEffect::Begin(pass1) = r1.effect else {
        unreachable!("expected pass 1");
    };
    assert_eq!(pass1.pass_id, 1);

    // Stop resets state to Idle and preserves last_pass_id = 1.
    let stopped = transition_document_index(r1.state, DocumentIndexEvent::Stop);
    assert_eq!(stopped.state.phase, DocumentIndexPhase::Stopped);
    assert_eq!(stopped.state.last_pass_id, 1);
    assert_eq!(stopped.state.snapshot.state, DocumentIndexState::Idle);

    // Restart and start pass 2.
    let restarted = transition_document_index(stopped.state, DocumentIndexEvent::Start).state;
    let r2 = transition_document_index(restarted, DocumentIndexEvent::Request(READY_INDEX_PASS));
    let DocumentIndexEffect::Begin(pass2) = r2.effect else {
        unreachable!("expected pass 2");
    };
    assert_eq!(pass2.pass_id, 2);

    // Stale completion/failure/abandon from pass 1 is ignored completely.
    let stale_done = transition_document_index(
        r2.state,
        DocumentIndexEvent::Completed {
            pass_id: 1,
            indexed_count: 99,
            indexed_this_run: 99,
            total_count: 99,
        },
    );
    assert!(!stale_done.snapshot_changed);
    assert_eq!(stale_done.state.snapshot.revision, 0);

    // Failure on pass 2 transitions snapshot to Error and returns to Idle.
    let failed = transition_document_index(
        stale_done.state,
        DocumentIndexEvent::Failed {
            pass_id: 2,
            message: "sqlite busy".to_owned(),
        },
    );
    assert!(failed.snapshot_changed);
    assert_eq!(failed.state.phase, DocumentIndexPhase::Idle);
    assert_eq!(
        failed.state.snapshot.state,
        DocumentIndexState::Error {
            message: "sqlite busy".to_owned(),
        }
    );

    // Abandon leaves prior snapshot intact and returns to Idle.
    let r3 = transition_document_index(failed.state, DocumentIndexEvent::Request(READY_INDEX_PASS));
    let DocumentIndexEffect::Begin(pass3) = r3.effect else {
        unreachable!("expected pass 3");
    };
    assert_eq!(pass3.pass_id, 3);
    let abandoned = transition_document_index(
        r3.state,
        DocumentIndexEvent::Abandoned {
            pass_id: pass3.pass_id,
        },
    );
    assert!(!abandoned.snapshot_changed);
    assert_eq!(abandoned.state.phase, DocumentIndexPhase::Idle);
}

#[test]
fn document_indexes_coordinator_retain_release_and_dispose() {
    let mut coord = DocumentIndexesCoordinator::new();
    assert_eq!(coord.request_refresh(), Vec::new());

    // First retain while DB not ready starts machines without kicking passes.
    assert_eq!(coord.retain(false), Vec::new());
    // Second nested retain does not duplicate startup.
    assert_eq!(coord.retain(true), Vec::new());

    // DB becomes ready -> starts initial passes on both Search and Calendar.
    let passes = coord.on_runtime_ready_changed(true);
    assert_eq!(passes.len(), 2);
    assert_eq!(
        passes.first().map(|(n, _)| *n),
        Some(DocumentIndexName::Search)
    );
    assert_eq!(
        passes.get(1).map(|(n, _)| *n),
        Some(DocumentIndexName::Calendar)
    );

    // Complete Search pass 1 and Calendar pass 1.
    let next_search = coord.report_outcome(
        DocumentIndexName::Search,
        DocumentIndexPassOutcome::Completed {
            pass_id: 1,
            indexed_count: 4,
            indexed_this_run: 4,
            total_count: 4,
        },
    );
    assert!(next_search.is_none());
    let next_cal = coord.report_outcome(
        DocumentIndexName::Calendar,
        DocumentIndexPassOutcome::Completed {
            pass_id: 1,
            indexed_count: 2,
            indexed_this_run: 2,
            total_count: 2,
        },
    );
    assert!(next_cal.is_none());

    let snap = coord.snapshot();
    assert_eq!(snap.search.revision, 1);
    assert_eq!(snap.calendar.revision, 1);

    // First release keeps ref_count == 1 (still running, refresh still works).
    coord.release();
    assert_eq!(coord.request_refresh().len(), 2);

    // Second release stops both machines.
    coord.release();
    assert_eq!(coord.request_refresh(), Vec::new());
    assert_eq!(coord.snapshot().search.state, DocumentIndexState::Idle);

    // Dispose prevents any subsequent retain from starting again.
    coord.dispose();
    assert_eq!(coord.retain(true), Vec::new());
}
