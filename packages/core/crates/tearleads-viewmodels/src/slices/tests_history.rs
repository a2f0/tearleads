use super::history::{
    DocHistoryEvent, DocHistoryHandleAction, DocHistoryShownAction, DocHistorySource,
    DocHistoryState, transition_document_history,
};
use super::history_actions::{
    DocHistoryCopyEvent, DocHistoryCopyState, DocHistoryRestoreEvent, DocHistoryRestoreState,
    transition_document_history_copy, transition_document_history_restore,
};

fn ready_history(stops_len: u32) -> DocHistoryState {
    let loading = transition_document_history(
        DocHistoryState::Loading { run: 0.0 },
        DocHistoryEvent::OpenStarted { run: 1.0 },
    )
    .state;
    transition_document_history(
        loading,
        DocHistoryEvent::Opened {
            run: 1.0,
            has_history: true,
            stops_len,
        },
    )
    .state
}

fn approx_eq(left: f64, right: f64) -> bool {
    (left - right).abs() < f64::EPSILON
}

#[test]
fn document_history_open_seek_and_step_guards() {
    let opening = DocHistoryState::Loading { run: 2.0 };
    assert_eq!(
        transition_document_history(
            opening.clone(),
            DocHistoryEvent::Opened {
                run: 2.0,
                has_history: false,
                stops_len: 0,
            },
        )
        .state,
        DocHistoryState::Unavailable { run: 2.0 }
    );
    assert!(
        !transition_document_history(
            opening.clone(),
            DocHistoryEvent::Opened {
                run: 1.0,
                has_history: true,
                stops_len: 3,
            },
        )
        .changed
    );
    assert_eq!(
        transition_document_history(
            opening,
            DocHistoryEvent::OpenFailed {
                run: 2.0,
                message: "boom".to_owned(),
            },
        )
        .state,
        DocHistoryState::Failed {
            run: 2.0,
            message: "boom".to_owned(),
        }
    );

    let s5 = ready_history(5);
    assert_eq!(
        transition_document_history(s5.clone(), DocHistoryEvent::Seeked { index: 1.6 }).state,
        DocHistoryState::Ready {
            run: 1.0,
            source: DocHistorySource::Local,
            newer_available: false,
            playing: false,
            selected_index: 2.0,
            shown_index: None,
            stops_len: 5,
            local_stops_len: 0,
        }
    );
    assert!(
        !transition_document_history(s5.clone(), DocHistoryEvent::Seeked { index: 99.0 }).changed
    );
    assert!(
        !transition_document_history(s5.clone(), DocHistoryEvent::Seeked { index: f64::NAN })
            .changed
    );
    assert!(
        !transition_document_history(s5.clone(), DocHistoryEvent::Stepped { delta: 1 }).changed
    );
    assert_eq!(
        transition_document_history(s5, DocHistoryEvent::OpenStarted { run: 9.0 }).state,
        DocHistoryState::Loading { run: 9.0 }
    );
}

#[test]
fn document_history_playback_signed_swap_and_non_ready_guards() {
    assert!(!transition_document_history(ready_history(1), DocHistoryEvent::PlayToggled).changed);
    let playing = transition_document_history(ready_history(3), DocHistoryEvent::PlayToggled).state;
    assert!(matches!(
        playing,
        DocHistoryState::Ready {
            playing: true,
            selected_index,
            ..
        } if approx_eq(selected_index, 0.0)
    ));
    assert!(!transition_document_history(playing.clone(), DocHistoryEvent::Tick).changed);
    let shown0 = transition_document_history(
        playing,
        DocHistoryEvent::Shown {
            same_history: true,
            shown_index: 0.0,
        },
    );
    assert_eq!(shown0.shown_action, DocHistoryShownAction::UseEvent);
    let step1 = transition_document_history(shown0.state, DocHistoryEvent::Tick).state;
    let shown1 = transition_document_history(
        step1,
        DocHistoryEvent::Shown {
            same_history: true,
            shown_index: 1.0,
        },
    )
    .state;
    let finished = transition_document_history(shown1, DocHistoryEvent::Tick).state;
    assert!(matches!(
        finished,
        DocHistoryState::Ready {
            playing: false,
            selected_index,
            ..
        } if approx_eq(selected_index, 2.0)
    ));

    let signed_t = transition_document_history(
        ready_history(3),
        DocHistoryEvent::SignedShown { stops_len: 5 },
    );
    assert_eq!(
        signed_t.history_action,
        DocHistoryHandleAction::SwapToSigned
    );
    assert_eq!(signed_t.shown_action, DocHistoryShownAction::Clear);
    assert!(
        !transition_document_history(
            ready_history(3),
            DocHistoryEvent::SignedShown { stops_len: 0 },
        )
        .changed
    );
    let flagged =
        transition_document_history(signed_t.state, DocHistoryEvent::NewerFound { run: 1.0 }).state;
    let back = transition_document_history(flagged, DocHistoryEvent::LocalShown);
    assert_eq!(back.history_action, DocHistoryHandleAction::RestoreLocal);
    assert!(matches!(
        back.state,
        DocHistoryState::Ready {
            source: DocHistorySource::Local,
            newer_available: true,
            selected_index,
            ..
        } if approx_eq(selected_index, 2.0)
    ));
    assert_eq!(
        transition_document_history(
            back.state,
            DocHistoryEvent::ReplayFailed {
                same_history: true,
                message: "closed".to_owned(),
            },
        )
        .state,
        DocHistoryState::Failed {
            run: 1.0,
            message: "closed".to_owned(),
        }
    );
    for ev in [
        DocHistoryEvent::Seeked { index: 0.0 },
        DocHistoryEvent::PlayToggled,
        DocHistoryEvent::Tick,
        DocHistoryEvent::LocalShown,
    ] {
        assert!(
            !transition_document_history(DocHistoryState::Unavailable { run: 1.0 }, ev).changed
        );
    }
}

#[test]
fn document_history_copy_lifecycle_and_guards() {
    let (confirming, _, changed) = transition_document_history_copy(
        DocHistoryCopyState::Idle,
        DocHistoryCopyEvent::Requested {
            index: 3.0,
            version_time: Some("noon".to_owned()),
        },
    );
    assert!(changed);
    assert_eq!(
        transition_document_history_copy(confirming.clone(), DocHistoryCopyEvent::Cancelled).0,
        DocHistoryCopyState::Idle
    );
    assert_eq!(
        transition_document_history_copy(
            confirming.clone(),
            DocHistoryCopyEvent::StopShown { index: Some(4.0) },
        )
        .0,
        DocHistoryCopyState::Idle
    );
    assert_eq!(
        transition_document_history_copy(confirming.clone(), DocHistoryCopyEvent::Withdrawn).0,
        DocHistoryCopyState::Refused { index: Some(3.0) }
    );

    let (saving, _, _) =
        transition_document_history_copy(confirming, DocHistoryCopyEvent::Confirmed { run: 1.0 });
    let (hidden, _, changed) = transition_document_history_copy(
        saving.clone(),
        DocHistoryCopyEvent::StopShown { index: None },
    );
    assert!(
        changed
            && hidden
                == DocHistoryCopyState::Saving {
                    index: None,
                    run: 1.0
                }
    );
    let (saved_hidden, use_copy, _) = transition_document_history_copy(
        hidden,
        DocHistoryCopyEvent::Finished {
            run: 1.0,
            has_copy: true,
        },
    );
    assert!(use_copy && saved_hidden == DocHistoryCopyState::Saved { index: None });
    let (anchored, _, changed) = transition_document_history_copy(
        saved_hidden,
        DocHistoryCopyEvent::StopShown { index: Some(9.0) },
    );
    assert!(changed && anchored == DocHistoryCopyState::Saved { index: Some(9.0) });
    assert!(
        !transition_document_history_copy(
            anchored.clone(),
            DocHistoryCopyEvent::StopShown { index: Some(9.0) },
        )
        .2
    );
    assert!(
        !transition_document_history_copy(
            anchored.clone(),
            DocHistoryCopyEvent::StopShown { index: None },
        )
        .2
    );
    assert_eq!(
        transition_document_history_copy(
            anchored,
            DocHistoryCopyEvent::StopShown { index: Some(10.0) },
        )
        .0,
        DocHistoryCopyState::Idle
    );
    for ev in [
        DocHistoryCopyEvent::Cancelled,
        DocHistoryCopyEvent::Withdrawn,
        DocHistoryCopyEvent::Confirmed { run: 2.0 },
        DocHistoryCopyEvent::Finished {
            run: 7.0,
            has_copy: true,
        },
    ] {
        assert!(!transition_document_history_copy(saving.clone(), ev).2);
    }
    assert_eq!(
        transition_document_history_copy(saving, DocHistoryCopyEvent::ScopeChanged),
        (DocHistoryCopyState::Idle, false, true)
    );
}

#[test]
fn document_history_restore_lifecycle_and_guards() {
    let (confirming, _) = transition_document_history_restore(
        DocHistoryRestoreState::Idle,
        DocHistoryRestoreEvent::Requested {
            index: 3.0,
            version_time: Some("noon".to_owned()),
        },
    );
    let (restoring, _) = transition_document_history_restore(
        confirming,
        DocHistoryRestoreEvent::Confirmed { run: 1.0 },
    );
    assert_eq!(
        transition_document_history_restore(
            restoring.clone(),
            DocHistoryRestoreEvent::Finished {
                run: 1.0,
                restored: true,
                failed_attachments: None,
            },
        ),
        (DocHistoryRestoreState::Idle, true)
    );
    let (refused, _) = transition_document_history_restore(
        restoring.clone(),
        DocHistoryRestoreEvent::Finished {
            run: 1.0,
            restored: false,
            failed_attachments: None,
        },
    );
    assert_eq!(refused, DocHistoryRestoreState::Refused);
    assert_eq!(
        transition_document_history_restore(refused, DocHistoryRestoreEvent::StopChanged).0,
        DocHistoryRestoreState::Idle
    );
    let (partial, _) = transition_document_history_restore(
        restoring.clone(),
        DocHistoryRestoreEvent::Finished {
            run: 1.0,
            restored: true,
            failed_attachments: Some(2.0),
        },
    );
    assert_eq!(
        partial,
        DocHistoryRestoreState::AttachmentsPartial { failed_count: 2.0 }
    );
    for ev in [
        DocHistoryRestoreEvent::Cancelled,
        DocHistoryRestoreEvent::StopChanged,
        DocHistoryRestoreEvent::Confirmed { run: 2.0 },
        DocHistoryRestoreEvent::Finished {
            run: 2.0,
            restored: true,
            failed_attachments: None,
        },
    ] {
        assert!(!transition_document_history_restore(restoring.clone(), ev).1);
    }
}
