use super::history_verification::{
    DocHistoryVerificationEffect, DocHistoryVerificationEvent, DocHistoryVerificationResult,
    DocHistoryVerificationState, DocHistoryVersionEntry, is_same_history_version,
    transition_document_history_verification,
};

fn sample_versions() -> (
    Vec<DocHistoryVersionEntry>,
    Vec<DocHistoryVersionEntry>,
    Vec<DocHistoryVersionEntry>,
) {
    let capture = vec![
        DocHistoryVersionEntry {
            peer_id: "1".to_owned(),
            counter: 4.0,
        },
        DocHistoryVersionEntry {
            peer_id: "2".to_owned(),
            counter: 9.0,
        },
    ];
    let reordered = vec![capture[1].clone(), capture[0].clone()];
    let later = vec![
        DocHistoryVersionEntry {
            peer_id: "1".to_owned(),
            counter: 5.0,
        },
        capture[1].clone(),
    ];
    (capture, reordered, later)
}

#[test]
fn verification_settles_verified_mismatch_and_unavailable_reasons() {
    let (capture, reordered, _) = sample_versions();
    assert!(is_same_history_version(&capture, &reordered));

    let checking = DocHistoryVerificationState::Checking {
        run: 1.0,
        capture_version: capture,
    };

    let ver = transition_document_history_verification(
        checking.clone(),
        DocHistoryVerificationEvent::Settled {
            run: 1.0,
            result: DocHistoryVerificationResult::Verified {
                local_version: reordered.clone(),
            },
        },
    );
    assert_eq!(
        ver.state,
        DocHistoryVerificationState::Verified { run: 1.0 }
    );
    assert_eq!(ver.effects, Vec::new());

    let mis = transition_document_history_verification(
        checking.clone(),
        DocHistoryVerificationEvent::Settled {
            run: 1.0,
            result: DocHistoryVerificationResult::Mismatch {
                local_version: reordered,
            },
        },
    );
    assert_eq!(
        mis.state,
        DocHistoryVerificationState::Mismatch { run: 1.0 }
    );
    assert_eq!(mis.effects, Vec::new());

    let epoch = transition_document_history_verification(
        checking.clone(),
        DocHistoryVerificationEvent::Settled {
            run: 1.0,
            result: DocHistoryVerificationResult::UnavailableEpochUnreachable {
                content_key_epoch: 3.0,
            },
        },
    );
    assert_eq!(
        epoch.state,
        DocHistoryVerificationState::Unavailable {
            run: 1.0,
            reason: "epoch_key_unreachable".to_owned(),
            content_key_epoch: Some(3.0),
        }
    );

    let interrupted = transition_document_history_verification(
        checking,
        DocHistoryVerificationEvent::Settled {
            run: 1.0,
            result: DocHistoryVerificationResult::Null,
        },
    );
    assert_eq!(
        interrupted.state,
        DocHistoryVerificationState::Unavailable {
            run: 1.0,
            reason: "interrupted".to_owned(),
            content_key_epoch: None,
        }
    );
}

#[test]
fn verification_rejects_outdated_captures_and_emits_cleanup_effects() {
    let (capture, _, later) = sample_versions();
    assert!(!is_same_history_version(&capture, &later));

    let checking = DocHistoryVerificationState::Checking {
        run: 1.0,
        capture_version: capture,
    };
    let outdated_verified = transition_document_history_verification(
        checking.clone(),
        DocHistoryVerificationEvent::Settled {
            run: 1.0,
            result: DocHistoryVerificationResult::Verified {
                local_version: later.clone(),
            },
        },
    );
    assert_eq!(
        outdated_verified.state,
        DocHistoryVerificationState::Unavailable {
            run: 1.0,
            reason: "capture_outdated".to_owned(),
            content_key_epoch: None,
        }
    );
    assert_eq!(outdated_verified.effects, Vec::new());

    let outdated_mismatch = transition_document_history_verification(
        checking,
        DocHistoryVerificationEvent::Settled {
            run: 1.0,
            result: DocHistoryVerificationResult::Mismatch {
                local_version: later,
            },
        },
    );
    assert_eq!(
        outdated_mismatch.effects,
        vec![DocHistoryVerificationEffect::CloseEventSigned]
    );
}

#[test]
fn verification_teardown_and_stale_effects() {
    let checking = DocHistoryVerificationState::Checking {
        run: 1.0,
        capture_version: Vec::new(),
    };
    assert_eq!(
        transition_document_history_verification(
            checking.clone(),
            DocHistoryVerificationEvent::Requested { run: 2.0 },
        )
        .effects,
        vec![DocHistoryVerificationEffect::AbortStateRun]
    );
    assert_eq!(
        transition_document_history_verification(
            DocHistoryVerificationState::Mismatch { run: 1.0 },
            DocHistoryVerificationEvent::Requested { run: 2.0 },
        )
        .effects,
        vec![DocHistoryVerificationEffect::CloseStateSigned]
    );
    let prog = transition_document_history_verification(
        checking.clone(),
        DocHistoryVerificationEvent::Progressed { run: 1.0 },
    );
    assert!(prog.changed && prog.use_event_progress);
    assert!(
        !transition_document_history_verification(
            checking.clone(),
            DocHistoryVerificationEvent::Progressed { run: 7.0 },
        )
        .changed
    );
    for state in [
        DocHistoryVerificationState::Idle,
        checking.clone(),
        DocHistoryVerificationState::Mismatch { run: 1.0 },
    ] {
        let stale = transition_document_history_verification(
            state.clone(),
            DocHistoryVerificationEvent::Settled {
                run: 7.0,
                result: DocHistoryVerificationResult::Mismatch {
                    local_version: Vec::new(),
                },
            },
        );
        assert!(!stale.changed);
        assert_eq!(
            stale.effects,
            vec![DocHistoryVerificationEffect::CloseEventSigned]
        );
    }
    assert_eq!(
        transition_document_history_verification(
            checking,
            DocHistoryVerificationEvent::CaptureChanged,
        )
        .effects,
        vec![DocHistoryVerificationEffect::AbortStateRun]
    );
    assert_eq!(
        transition_document_history_verification(
            DocHistoryVerificationState::Mismatch { run: 1.0 },
            DocHistoryVerificationEvent::CaptureChanged,
        )
        .effects,
        vec![DocHistoryVerificationEffect::CloseStateSigned]
    );
}
