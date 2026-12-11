use super::queues::{
    QueueItemsSource, QueueReadEvent, QueueReadLoopEvent, QueueReadLoopRerun, QueueReadLoopState,
    QueueReadState, transition_queue_read, transition_queue_read_loop,
};

#[test]
fn queue_read_lifecycle_retagging_and_stale_guards() {
    let initial = QueueReadState::Loading { read: 0.0 };
    let (started, src, changed) =
        transition_queue_read(initial.clone(), QueueReadEvent::ReadStarted { read: 1.0 });
    assert!(changed);
    assert_eq!(started, QueueReadState::Loading { read: 1.0 });
    assert_eq!(src, QueueItemsSource::None);

    let (ready, src, changed) =
        transition_queue_read(started, QueueReadEvent::ReadFinished { read: 1.0 });
    assert!(changed);
    assert_eq!(ready, QueueReadState::Ready { read: 1.0 });
    assert_eq!(src, QueueItemsSource::UseEvent);

    let (retagged, src, changed) =
        transition_queue_read(ready.clone(), QueueReadEvent::ReadStarted { read: 2.0 });
    assert!(changed);
    assert_eq!(retagged, QueueReadState::Ready { read: 2.0 });
    assert_eq!(src, QueueItemsSource::KeepState);

    let (newer, _, _) = transition_queue_read(retagged, QueueReadEvent::ReadStarted { read: 3.0 });
    let (same, _, changed) =
        transition_queue_read(newer.clone(), QueueReadEvent::ReadFinished { read: 2.0 });
    assert!(!changed && same == newer);
    let (same, _, changed) = transition_queue_read(
        newer.clone(),
        QueueReadEvent::ReadFailed {
            read: 2.0,
            message: "late".to_owned(),
        },
    );
    assert!(!changed && same == newer);
    let (same, _, changed) =
        transition_queue_read(newer.clone(), QueueReadEvent::ReadStarted { read: 1.0 });
    assert!(!changed && same == newer);

    let (failed, src, changed) = transition_queue_read(
        newer,
        QueueReadEvent::ReadFailed {
            read: 3.0,
            message: "Storage unavailable".to_owned(),
        },
    );
    assert!(changed && src == QueueItemsSource::KeepState);
    let (retrying, src, changed) =
        transition_queue_read(failed, QueueReadEvent::ReadStarted { read: 4.0 });
    assert!(changed && src == QueueItemsSource::KeepState);
    let (recovered, src, changed) =
        transition_queue_read(retrying, QueueReadEvent::ReadFinished { read: 4.0 });
    assert!(changed && recovered == QueueReadState::Ready { read: 4.0 });
    assert_eq!(src, QueueItemsSource::UseEvent);

    let (loading_1, _, _) =
        transition_queue_read(initial, QueueReadEvent::ReadStarted { read: 1.0 });
    let (first_fail, src, changed) = transition_queue_read(
        loading_1,
        QueueReadEvent::ReadFailed {
            read: 1.0,
            message: "Storage unavailable".to_owned(),
        },
    );
    assert!(changed && src == QueueItemsSource::None);
    assert_eq!(
        first_fail,
        QueueReadState::Failed {
            read: 1.0,
            message: "Storage unavailable".to_owned(),
        }
    );
}

#[test]
fn queue_read_loop_coalesces_upgrades_and_drops_unwatched() {
    let idle = QueueReadLoopState::Idle { reads: 0.0 };
    let now = QueueReadLoopEvent::Requested { immediate: true };
    let later = QueueReadLoopEvent::Requested { immediate: false };

    let (reading, changed) = transition_queue_read_loop(idle, now);
    assert!(changed);
    assert_eq!(
        reading,
        QueueReadLoopState::Reading {
            reads: 1.0,
            rerun: QueueReadLoopRerun::None,
        }
    );

    let (waiting, changed) = transition_queue_read_loop(idle, later);
    assert!(changed && waiting == QueueReadLoopState::Waiting { reads: 0.0 });
    assert_eq!(transition_queue_read_loop(waiting, later), (waiting, false));
    assert_eq!(
        transition_queue_read_loop(waiting, QueueReadLoopEvent::DelayElapsed),
        (reading, true)
    );
    assert_eq!(transition_queue_read_loop(waiting, now), (reading, true));

    let (soon, changed) = transition_queue_read_loop(reading, later);
    assert!(changed);
    assert_eq!(
        soon,
        QueueReadLoopState::Reading {
            reads: 1.0,
            rerun: QueueReadLoopRerun::Soon,
        }
    );
    assert_eq!(transition_queue_read_loop(soon, later), (soon, false));
    assert_eq!(
        transition_queue_read_loop(soon, QueueReadLoopEvent::ReadSettled { watched: true }),
        (QueueReadLoopState::Waiting { reads: 1.0 }, true)
    );

    let (immediate, changed) = transition_queue_read_loop(soon, now);
    assert!(changed);
    assert_eq!(
        transition_queue_read_loop(immediate, later),
        (immediate, false)
    );
    assert_eq!(
        transition_queue_read_loop(immediate, QueueReadLoopEvent::ReadSettled { watched: true }),
        (
            QueueReadLoopState::Reading {
                reads: 2.0,
                rerun: QueueReadLoopRerun::None,
            },
            true,
        )
    );
    assert_eq!(
        transition_queue_read_loop(reading, QueueReadLoopEvent::ReadSettled { watched: true }),
        (QueueReadLoopState::Idle { reads: 1.0 }, true)
    );
    assert_eq!(
        transition_queue_read_loop(waiting, QueueReadLoopEvent::Unwatched),
        (idle, true)
    );
    assert_eq!(
        transition_queue_read_loop(immediate, QueueReadLoopEvent::Unwatched),
        (reading, true)
    );
    assert_eq!(
        transition_queue_read_loop(
            immediate,
            QueueReadLoopEvent::ReadSettled { watched: false },
        ),
        (QueueReadLoopState::Idle { reads: 1.0 }, true)
    );
    for event in [
        QueueReadLoopEvent::DelayElapsed,
        QueueReadLoopEvent::ReadSettled { watched: true },
        QueueReadLoopEvent::Unwatched,
    ] {
        assert_eq!(transition_queue_read_loop(idle, event), (idle, false));
    }
}
