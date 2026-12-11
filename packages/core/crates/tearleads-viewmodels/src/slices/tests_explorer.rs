use super::explorer::{
    DocSummaryDirEvent, DocSummaryDirStatus, DocSummaryLoadEvent, DocSummaryLoadState,
    ExplorerUploadItemEvent, ExplorerUploadItemState, ExplorerUploadStatus,
    transition_document_summary_directory, transition_document_summary_load,
    transition_explorer_upload_item,
};

#[test]
fn explorer_upload_item_transitions_and_terminal_guards() {
    let queued = ExplorerUploadItemState {
        status: ExplorerUploadStatus::Queued,
        error: None,
        local_id: None,
        storage_keys: Vec::new(),
    };
    let imported_ev = || ExplorerUploadItemEvent::Imported {
        local_id: "local-1".to_owned(),
        storage_keys: vec!["blob-1".to_owned()],
    };

    let (importing, changed) =
        transition_explorer_upload_item(queued.clone(), ExplorerUploadItemEvent::ImportStarted);
    assert!(changed && importing.status == ExplorerUploadStatus::Importing);

    let (stored, changed) = transition_explorer_upload_item(importing, imported_ev());
    assert!(changed && stored.status == ExplorerUploadStatus::Imported);
    assert_eq!(stored.local_id.as_deref(), Some("local-1"));
    assert_eq!(stored.storage_keys, vec!["blob-1"]);

    let (uploaded, changed) =
        transition_explorer_upload_item(stored.clone(), ExplorerUploadItemEvent::UploadConfirmed);
    assert!(changed && uploaded.status == ExplorerUploadStatus::Uploaded);

    let (removed, changed) =
        transition_explorer_upload_item(stored.clone(), ExplorerUploadItemEvent::DocumentMissing);
    assert!(changed && removed.status == ExplorerUploadStatus::Removed);
    assert!(
        !transition_explorer_upload_item(queued.clone(), ExplorerUploadItemEvent::UploadConfirmed)
            .1
    );

    for event in [
        ExplorerUploadItemEvent::ImportStarted,
        imported_ev(),
        ExplorerUploadItemEvent::FileFailed {
            error: "late".to_owned(),
        },
        ExplorerUploadItemEvent::SelectionFailed {
            error: "late".to_owned(),
        },
        ExplorerUploadItemEvent::Cancelled,
        ExplorerUploadItemEvent::UploadConfirmed,
        ExplorerUploadItemEvent::DocumentMissing,
    ] {
        let (next, changed) = transition_explorer_upload_item(uploaded.clone(), event);
        assert!(!changed && next == uploaded);
    }

    let (cancelled, changed) =
        transition_explorer_upload_item(queued.clone(), ExplorerUploadItemEvent::Cancelled);
    assert!(changed && cancelled.status == ExplorerUploadStatus::Cancelled);
    assert!(!transition_explorer_upload_item(cancelled, imported_ev()).1);

    let (failed_after_import, changed) = transition_explorer_upload_item(
        stored.clone(),
        ExplorerUploadItemEvent::FileFailed {
            error: "summary read failed".to_owned(),
        },
    );
    assert!(changed && failed_after_import.status == ExplorerUploadStatus::Failed);
    assert_eq!(
        failed_after_import.error.as_deref(),
        Some("summary read failed")
    );
    assert!(
        !transition_explorer_upload_item(
            stored.clone(),
            ExplorerUploadItemEvent::SelectionFailed {
                error: "refused".to_owned(),
            },
        )
        .1
    );
    assert!(!transition_explorer_upload_item(stored, ExplorerUploadItemEvent::Cancelled).1);

    let (sel_failed, changed) = transition_explorer_upload_item(
        queued,
        ExplorerUploadItemEvent::SelectionFailed {
            error: "refused".to_owned(),
        },
    );
    assert!(changed && sel_failed.status == ExplorerUploadStatus::Failed);
}

#[test]
fn document_summary_load_handles_retries_and_staleness() {
    let loading = DocSummaryLoadState::Loading { request: 1.0 };
    assert_eq!(
        transition_document_summary_load(
            loading.clone(),
            DocSummaryLoadEvent::LoadFinished {
                request: 1.0,
                has_summary: true,
            },
        ),
        (DocSummaryLoadState::Loaded, true, true)
    );
    let (missing, use_ev, changed) = transition_document_summary_load(
        loading.clone(),
        DocSummaryLoadEvent::LoadFinished {
            request: 1.0,
            has_summary: false,
        },
    );
    assert!(changed && !use_ev && missing == DocSummaryLoadState::Missing { request: 1.0 });

    let (reloading, _, _) = transition_document_summary_load(
        loading,
        DocSummaryLoadEvent::LoadStarted { request: 2.0 },
    );
    assert!(
        !transition_document_summary_load(
            reloading.clone(),
            DocSummaryLoadEvent::LoadFinished {
                request: 1.0,
                has_summary: true,
            },
        )
        .2
    );
    assert!(
        !transition_document_summary_load(
            reloading,
            DocSummaryLoadEvent::LoadFailed {
                request: 1.0,
                message: "stale".to_owned(),
            },
        )
        .2
    );

    let (retrying, _, changed) = transition_document_summary_load(
        missing,
        DocSummaryLoadEvent::LoadStarted { request: 2.0 },
    );
    assert!(changed && retrying == DocSummaryLoadState::Missing { request: 2.0 });
    assert_eq!(
        transition_document_summary_load(
            retrying.clone(),
            DocSummaryLoadEvent::LoadFinished {
                request: 2.0,
                has_summary: false,
            },
        ),
        (DocSummaryLoadState::Missing { request: 2.0 }, false, true)
    );
    assert_eq!(
        transition_document_summary_load(
            retrying,
            DocSummaryLoadEvent::LoadFinished {
                request: 2.0,
                has_summary: true,
            },
        ),
        (DocSummaryLoadState::Loaded, true, true)
    );
}

#[test]
fn document_summary_load_known_replaces_and_settled_ignores_stale() {
    let failed = DocSummaryLoadState::Failed {
        request: 1.0,
        message: "closed".to_owned(),
    };
    assert_eq!(
        transition_document_summary_load(
            failed.clone(),
            DocSummaryLoadEvent::Known {
                same_summary: false,
            },
        ),
        (DocSummaryLoadState::Loaded, true, true)
    );
    assert_eq!(
        transition_document_summary_load(
            DocSummaryLoadState::Loaded,
            DocSummaryLoadEvent::Known { same_summary: true },
        ),
        (DocSummaryLoadState::Loaded, false, false)
    );
    assert_eq!(
        transition_document_summary_load(
            DocSummaryLoadState::Loaded,
            DocSummaryLoadEvent::Known {
                same_summary: false,
            },
        ),
        (DocSummaryLoadState::Loaded, true, true)
    );

    for state in [DocSummaryLoadState::Loaded, failed] {
        assert!(
            !transition_document_summary_load(
                state.clone(),
                DocSummaryLoadEvent::LoadFinished {
                    request: 1.0,
                    has_summary: true,
                },
            )
            .2
        );
        assert_eq!(
            transition_document_summary_load(
                state,
                DocSummaryLoadEvent::LoadStarted { request: 5.0 },
            ),
            (DocSummaryLoadState::Loading { request: 5.0 }, false, true)
        );
    }
}

#[test]
fn document_summary_directory_exhaustive_matrix_and_coalescing() {
    use DocSummaryDirEvent as E;
    use DocSummaryDirStatus as S;

    let matrix: &[(S, E, Option<S>)] = &[
        (S::Idle, E::LoadRequested, Some(S::Loading)),
        (S::Idle, E::Persisted, None),
        (S::Idle, E::PassStarted, None),
        (S::Idle, E::LoopFinished, None),
        (S::Idle, E::Disposed, Some(S::Disposed)),
        (S::Loading, E::LoadRequested, Some(S::LoadingWithReload)),
        (S::Loading, E::Persisted, Some(S::LoadingWithReload)),
        (S::Loading, E::PassStarted, None),
        (S::Loading, E::LoopFinished, Some(S::Idle)),
        (S::Loading, E::Disposed, Some(S::Disposed)),
        (S::LoadingWithReload, E::LoadRequested, None),
        (S::LoadingWithReload, E::Persisted, None),
        (S::LoadingWithReload, E::PassStarted, Some(S::Loading)),
        (S::LoadingWithReload, E::LoopFinished, Some(S::Idle)),
        (S::LoadingWithReload, E::Disposed, Some(S::Disposed)),
        (S::Disposed, E::LoadRequested, None),
        (S::Disposed, E::Persisted, None),
        (S::Disposed, E::PassStarted, None),
        (S::Disposed, E::LoopFinished, None),
        (S::Disposed, E::Disposed, None),
    ];
    assert_eq!(matrix.len(), 20);
    for &(state, event, expected) in matrix {
        let (next, changed) = transition_document_summary_directory(state, event);
        if let Some(target) = expected {
            assert!(changed, "{state:?} + {event:?} expected change");
            assert_eq!(next, target);
        } else {
            assert!(!changed, "{state:?} + {event:?} expected no-op");
            assert_eq!(next, state);
        }
    }

    let mut s = S::Idle;
    for ev in [
        E::LoadRequested,
        E::PassStarted,
        E::Persisted,
        E::LoadRequested,
        E::Persisted,
    ] {
        s = transition_document_summary_directory(s, ev).0;
    }
    assert_eq!(s, S::LoadingWithReload);
    s = transition_document_summary_directory(s, E::PassStarted).0;
    assert_eq!(s, S::Loading);
    s = transition_document_summary_directory(s, E::LoopFinished).0;
    assert_eq!(s, S::Idle);

    for ev in [
        E::LoadRequested,
        E::Persisted,
        E::Disposed,
        E::LoopFinished,
        E::LoadRequested,
    ] {
        s = transition_document_summary_directory(s, ev).0;
    }
    assert_eq!(s, S::Disposed);
}
