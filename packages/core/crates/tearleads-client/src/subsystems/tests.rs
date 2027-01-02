use super::containers::{
    RECONNECT_MAX_RETRY_MS, ReconnectRefreshEvent as Event, ReconnectRefreshOutcome as Outcome,
    ReconnectRefreshState as Refresh, TreeCatchUpStatus as Tree, transition_reconnect_refresh,
    transition_tree_catch_up,
};
use super::documents::{
    RemovedSlotDetachEvent as SlotEvent, RemovedSlotDetachState as Slot,
    RemovedSlotSightingWrite as Write, transition_removed_slot_detach,
};
use super::identity::{
    ORGANIZATION_CREATION_PURGED_ERROR_CODE, OrganizationCreationOutcome,
    OrganizationCreationStatus as Creation, USER_KEY_EPOCH_STALE_ERROR_CODE,
    transition_organization_creation,
};
use super::loro::{
    LoroIsolation, LoroWindowKind, OrphanClaimContext, OrphanVerdict, OrphanWindow,
    judge_orphan_window, transition_loro_isolation,
};

const fn pending(delay_ms: f64, refusals: u32) -> Refresh {
    Refresh::Pending { delay_ms, refusals }
}

const fn crawling(delay_ms: f64, refusals: u32) -> Refresh {
    Refresh::Crawling { delay_ms, refusals }
}

const fn backoff(delay_ms: f64, refusals: u32) -> Refresh {
    Refresh::Backoff { delay_ms, refusals }
}

const fn finish(outcome: Outcome) -> Event {
    Event::Finish {
        same_crawl: true,
        outcome,
    }
}

const RETRY: Event = Event::Retry { same_crawl: true };

#[test]
fn a_refresh_waits_longer_each_time_and_gives_up_after_three_refusals() {
    for (state, event, next) in [
        (Refresh::Idle, Event::Acknowledged, pending(1_000.0, 0)),
        (
            Refresh::Deferred,
            Event::RuntimeChanged,
            pending(1_000.0, 0),
        ),
        (pending(2_000.0, 1), Event::Start, crawling(2_000.0, 1)),
        (
            crawling(2_000.0, 1),
            finish(Outcome::Complete),
            Refresh::Idle,
        ),
        (
            crawling(2_000.0, 1),
            finish(Outcome::Retry),
            backoff(2_000.0, 0),
        ),
        (
            crawling(2_000.0, 1),
            finish(Outcome::Busy),
            backoff(2_000.0, 1),
        ),
        (
            crawling(2_000.0, 1),
            finish(Outcome::Refused),
            backoff(2_000.0, 2),
        ),
        (
            crawling(2_000.0, 2),
            finish(Outcome::Refused),
            Refresh::Deferred,
        ),
        (
            crawling(2_000.0, 1),
            finish(Outcome::UnexpectedFailure),
            Refresh::Deferred,
        ),
        (backoff(2_000.0, 1), RETRY, pending(4_000.0, 1)),
        (
            backoff(40_000.0, 1),
            RETRY,
            pending(RECONNECT_MAX_RETRY_MS, 1),
        ),
        (crawling(2_000.0, 1), Event::Disposed, Refresh::Disposed),
    ] {
        let transition = transition_reconnect_refresh(state, event);
        assert_eq!(transition.next, next, "{state:?} {event:?}");
        assert!(transition.changed, "{state:?} {event:?}");
        assert_eq!(transition.use_event_crawl, event == Event::Start);
    }
}

#[test]
fn a_refresh_ignores_an_earlier_crawl_and_everything_once_disposed() {
    let earlier_crawl = Event::Finish {
        same_crawl: false,
        outcome: Outcome::Complete,
    };
    for (state, event) in [
        (crawling(2_000.0, 1), earlier_crawl),
        (backoff(2_000.0, 1), Event::Retry { same_crawl: false }),
        (backoff(2_000.0, 1), finish(Outcome::Complete)),
        (crawling(2_000.0, 1), RETRY),
        (Refresh::Idle, Event::RuntimeChanged),
        (Refresh::Idle, Event::Start),
        (Refresh::Disposed, Event::Acknowledged),
        (Refresh::Disposed, Event::RuntimeChanged),
    ] {
        let transition = transition_reconnect_refresh(state, event);
        assert_eq!(transition.next, state, "{state:?} {event:?}");
        assert!(!transition.changed, "{state:?} {event:?}");
    }
}

#[test]
fn only_a_complete_crawl_vouches_until_the_next_acknowledgement() {
    for (state, complete, settled) in [
        (Tree::None, true, Tree::None),
        (Tree::Owed, true, Tree::Complete),
        (Tree::Owed, false, Tree::Incomplete),
        (Tree::Incomplete, true, Tree::Complete),
        (Tree::Incomplete, false, Tree::Incomplete),
        (Tree::Complete, false, Tree::Complete),
    ] {
        assert_eq!(
            transition_tree_catch_up(state, false, complete),
            (settled, settled != state),
            "{state:?}"
        );
        assert_eq!(
            transition_tree_catch_up(state, true, complete),
            (Tree::Owed, true)
        );
    }
}

#[test]
fn a_removed_slot_is_stored_once_and_forgotten_when_settled() {
    let refused = |binding: &str| Slot::Refused {
        binding_id: binding.to_owned(),
        version_vector: "v1".to_owned(),
    };
    let refusal = SlotEvent::DetachRefused {
        binding_id: "b2".to_owned(),
        version_vector: "v1".to_owned(),
    };
    for (state, event, next, write) in [
        (Slot::None, SlotEvent::Recorded, Slot::Seen, Write::Record),
        (Slot::Seen, SlotEvent::Recorded, Slot::Seen, Write::Keep),
        (refused("b1"), SlotEvent::Recorded, Slot::Seen, Write::Keep),
        (Slot::None, SlotEvent::Restored, Slot::Seen, Write::Keep),
        (
            refused("b1"),
            SlotEvent::Restored,
            refused("b1"),
            Write::Keep,
        ),
        (Slot::Seen, refusal.clone(), refused("b2"), Write::Keep),
        (Slot::None, refusal, refused("b2"), Write::Record),
        (Slot::Seen, SlotEvent::Settled, Slot::None, Write::Forget),
        (Slot::None, SlotEvent::Settled, Slot::None, Write::Keep),
    ] {
        let label = format!("{state:?} {event:?}");
        let changed = state != next;
        assert_eq!(
            transition_removed_slot_detach(state, event),
            (next, write, changed),
            "{label}"
        );
    }
}

/// An answer to the pending request, refused for `error_code`.
const fn refusal(http_status: i32, error_code: &str) -> OrganizationCreationOutcome<'_> {
    OrganizationCreationOutcome {
        same_request: true,
        has_result: true,
        result_ok: false,
        result_is_http: true,
        http_status,
        error_code,
        replaces_organization: false,
        #[cfg(feature = "billing")]
        native_subscription_restore: false,
    }
}

#[test]
fn an_organization_creation_ends_only_on_an_answer_that_names_why() {
    let stale = refusal(409, USER_KEY_EPOCH_STALE_ERROR_CODE);
    let purged = refusal(410, ORGANIZATION_CREATION_PURGED_ERROR_CODE);
    let received = OrganizationCreationOutcome {
        result_ok: true,
        ..refusal(200, "")
    };
    for (outcome, next) in [
        (received, Creation::Received),
        (stale, Creation::StaleUserKeyEpoch),
        (purged, Creation::Refused),
    ] {
        assert_eq!(
            transition_organization_creation(Creation::Pending, &outcome),
            (next, true)
        );
        assert_eq!(
            transition_organization_creation(Creation::Refused, &outcome),
            (Creation::Refused, false)
        );
    }

    let replacement = OrganizationCreationOutcome {
        replaces_organization: true,
        ..purged
    };
    let other_request = OrganizationCreationOutcome {
        same_request: false,
        ..received
    };
    for outcome in [
        replacement,
        other_request,
        refusal(409, "conflict"),
        refusal(410, "gone"),
        refusal(500, USER_KEY_EPOCH_STALE_ERROR_CODE),
        #[cfg(feature = "billing")]
        OrganizationCreationOutcome {
            native_subscription_restore: true,
            ..purged
        },
    ] {
        assert_eq!(
            transition_organization_creation(Creation::Pending, &outcome),
            (Creation::Pending, false),
            "{outcome:?}"
        );
    }
}

fn ids(names: &[&str]) -> Vec<String> {
    names.iter().map(|&name| name.to_owned()).collect()
}

#[test]
fn an_orphan_window_charges_its_only_update_and_isolates_several() {
    let judge = |kind, counts, update_ids: &[&str], ended_failed| {
        let window = OrphanWindow {
            counts,
            document_id: "doc",
            judge: "judge",
            kind,
            update_ids: &ids(update_ids),
        };
        let context = OrphanClaimContext {
            document_id: "doc",
            ended_failed,
            ended_hidden: false,
            judge: "judge",
        };
        let verdict = judge_orphan_window(&window, &context);
        for other in [
            OrphanClaimContext {
                document_id: "other",
                ..context
            },
            OrphanClaimContext {
                judge: "other",
                ..context
            },
            OrphanClaimContext {
                ended_hidden: true,
                ..context
            },
        ] {
            assert_eq!(judge_orphan_window(&window, &other), OrphanVerdict::Discard);
        }
        verdict
    };
    let isolate = |names| OrphanVerdict::Isolate {
        suspects: ids(names),
    };
    let count = OrphanVerdict::Count {
        update_id: "u1".to_owned(),
    };

    assert_eq!(judge(LoroWindowKind::Read, true, &["u1"], false), count);
    assert_eq!(
        judge(LoroWindowKind::Read, true, &["u1", "u2"], false),
        isolate(&["u1", "u2"])
    );
    assert_eq!(
        judge(LoroWindowKind::Read, true, &["u1"], true),
        isolate(&["u1"])
    );
    assert_eq!(
        judge(LoroWindowKind::Read, false, &["u1"], false),
        isolate(&["u1"])
    );
    for (kind, updates) in [
        (LoroWindowKind::History, &["u1"][..]),
        (LoroWindowKind::Read, &[]),
    ] {
        assert_eq!(judge(kind, true, updates, false), OrphanVerdict::Discard);
    }
}

#[test]
fn an_isolation_lasts_until_its_suspects_pass_or_a_pull_completes() {
    let isolating = |document: &str, names| LoroIsolation::Isolating {
        document_id: document.to_owned(),
        suspects: ids(names),
    };
    let add = |state, names| transition_loro_isolation(state, true, "doc", &ids(names), false);
    let read = |state, names, completed| {
        transition_loro_isolation(state, false, "doc", &ids(names), completed)
    };

    assert_eq!(add(LoroIsolation::Free, &[]), LoroIsolation::Free);
    let first = add(LoroIsolation::Free, &["u1", "u2", "u1"]);
    assert_eq!(first, isolating("doc", &["u1", "u2"]));
    assert_eq!(
        add(first.clone(), &["u3", "u2"]),
        isolating("doc", &["u1", "u2", "u3"])
    );
    assert_eq!(
        add(isolating("other", &["u9"]), &["u1"]),
        isolating("doc", &["u1"])
    );

    assert_eq!(
        read(first.clone(), &["u1"], false),
        isolating("doc", &["u2"])
    );
    assert_eq!(
        read(first.clone(), &["u1", "u2"], false),
        LoroIsolation::Free
    );
    assert_eq!(read(first, &[], true), LoroIsolation::Free);
    assert_eq!(
        read(isolating("other", &["u9"]), &[], false),
        LoroIsolation::Free
    );
}
