//! How long a question counts, and on which connection.

use crate::sync::executor::DefaultSyncLaneExecutor;

use super::{
    ASK_FOR_MS, AnnouncedOrganization, AskedPeople, AskedPeopleEvent, COUNTS_FOR_MS, MAX_QUESTIONS,
    MAX_REQUESTS_FOR_KEYS, Outcome, SpentOnKeys,
};

const T: u64 = 5_000_000;

const EVERY_OUTCOME: [Outcome; 3] = [Outcome::Answered, Outcome::Refused, Outcome::Failed];

fn connected(organization_id: &str, declaration: u32) -> AskedPeopleEvent {
    AskedPeopleEvent::Connected(AnnouncedOrganization {
        organization_id: organization_id.to_owned(),
        declaration_id: format!("org-interest-{declaration}"),
    })
}

impl DefaultSyncLaneExecutor {
    /// The server announces the changes of `organization_id`, and has answered for `people`
    /// since. No write asks for them again without a reason.
    pub(in crate::sync) fn has_asked<'u>(
        &mut self,
        organization_id: &str,
        people: impl IntoIterator<Item = &'u str>,
    ) {
        self.change_asked_people(connected(organization_id, 0));
        for user_id in people {
            let question =
                self.asked_people
                    .question(organization_id.to_owned(), user_id.to_owned(), None, 0);
            self.change_asked_people(AskedPeopleEvent::Ended(question, Outcome::Answered));
        }
    }

    /// The lane has refused what the server says of `user_id`, whose organization is this one.
    pub(in crate::sync) fn has_refused(&mut self, organization_id: &str, user_id: &str) {
        self.change_asked_people(connected(organization_id, 0));
        let question =
            self.asked_people
                .question(organization_id.to_owned(), user_id.to_owned(), None, 0);
        self.change_asked_people(AskedPeopleEvent::Ended(question, Outcome::Refused));
    }
}

fn after(events: impl IntoIterator<Item = AskedPeopleEvent>) -> AskedPeople {
    events
        .into_iter()
        .fold(AskedPeople::default(), AskedPeople::after)
}

/// Erin is asked at `T` in `org-1` for the key `named_epoch`, and that ends in this way.
fn asked(state: AskedPeople, named_epoch: Option<u32>, outcome: Outcome) -> AskedPeople {
    let question = state.question("org-1".to_owned(), "erin".to_owned(), named_epoch, T);
    state.after(AskedPeopleEvent::Ended(question, outcome))
}

/// Whether Erin is asked again, this long after `T`.
fn is_due_after(state: &AskedPeople, organization_id: &str, passed_ms: u64) -> bool {
    state.is_due("erin", organization_id, None, T + passed_ms)
}

/// When Erin is asked again, for a folder of `org-1`: never, or this long after `T`.
fn assert_counts_for(state: &AskedPeople, counts_for_ms: Option<u64>, label: &str) {
    for passed_ms in [0, COUNTS_FOR_MS - 1, COUNTS_FOR_MS, 1_000 * COUNTS_FOR_MS] {
        let is_due = counts_for_ms.is_some_and(|counts_for_ms| passed_ms >= counts_for_ms);
        let label = format!("{label}, after {passed_ms}");
        assert_eq!(is_due_after(state, "org-1", passed_ms), is_due, "{label}");
    }
}

#[test]
fn an_answer_counts_for_the_connection_and_otherwise_for_a_while() {
    let (while_connected, a_while) = (None, Some(COUNTS_FOR_MS));
    for (organization_id, outcome, counts_for) in [
        (Some("org-1"), Outcome::Answered, while_connected),
        (Some("org-1"), Outcome::Refused, while_connected),
        (Some("org-1"), Outcome::Failed, a_while),
        (Some("org-2"), Outcome::Answered, a_while),
        (Some("org-2"), Outcome::Refused, while_connected),
        (Some("org-2"), Outcome::Failed, a_while),
        (None, Outcome::Answered, a_while),
        (None, Outcome::Refused, a_while),
        (None, Outcome::Failed, a_while),
    ] {
        let state = after(organization_id.map(|id| connected(id, 1)));
        assert!(is_due_after(&state, "org-1", 0), "nobody was asked");
        let state = asked(state, None, outcome);
        assert_counts_for(
            &state,
            counts_for,
            &format!("{organization_id:?} {outcome:?}"),
        );
        assert!(state.is_due("frank", "org-1", None, T), "nobody asked him");
    }
}

#[test]
fn a_new_connection_asks_everybody_again() {
    for outcome in EVERY_OUTCOME {
        let state = asked(after([connected("org-1", 1)]), None, outcome);
        let same = state.clone().after(connected("org-1", 1));
        assert_eq!(same, state, "{outcome:?}");
        for next in [connected("org-1", 2), connected("org-2", 2)] {
            let state = state.clone().after(next);
            assert!(is_due_after(&state, "org-1", 0), "{outcome:?}");
        }
    }
}

/// A removal may follow that nobody announces. The next write can start before the server has
/// confirmed the next connection.
#[test]
fn a_lost_connection_asks_everybody_again() {
    for outcome in EVERY_OUTCOME {
        let state = asked(after([connected("org-1", 1)]), None, outcome);
        let state = state.after(AskedPeopleEvent::Disconnected);
        assert!(is_due_after(&state, "org-1", 0), "{outcome:?}");
        // One that was not there does not end again.
        let state = asked(state, None, outcome);
        let same = state.clone().after(AskedPeopleEvent::Disconnected);
        assert_eq!(same, state, "{outcome:?}");
    }
}

/// Somebody may have removed a device after the question, and before the connection.
#[test]
fn an_answer_does_not_count_on_another_connection_than_its_question() {
    let connections = [
        None,
        Some(connected("org-1", 1)),
        Some(connected("org-1", 2)),
    ];
    for earlier in &connections {
        for later in &connections {
            let state = after(earlier.clone());
            let question = state.question("org-1".to_owned(), "erin".to_owned(), None, T);
            let change = later.clone().unwrap_or(AskedPeopleEvent::Disconnected);
            let answered = AskedPeopleEvent::Ended(question, Outcome::Answered);
            let state = state.after(change).after(answered);
            let is_due = is_due_after(&state, "org-1", 0);
            assert_eq!(is_due, earlier != later, "{earlier:?}, {later:?}");
        }
    }
}

#[test]
fn a_directory_that_names_a_newer_key_is_a_reason_to_ask_again() {
    for outcome in EVERY_OUTCOME {
        for (known, named, is_due) in [
            (None, Some(2), true),
            (Some(2), Some(3), true),
            (Some(2), Some(2), false),
            (Some(3), Some(2), false),
            (Some(2), None, false),
        ] {
            let state = asked(after([connected("org-1", 1)]), known, outcome);
            let label = format!("{outcome:?}, {known:?}, {named:?}");
            assert_eq!(state.is_due("erin", "org-1", named, T), is_due, "{label}");
        }
    }
}

/// Only a refusal keeps this device from making a key for them. If the user asks for something
/// that needs one, only an answer counts on.
#[test]
fn what_the_user_wants_is_asked_for_again_unless_it_was_answered() {
    for connection in [None, Some(connected("org-1", 1))] {
        for outcome in EVERY_OUTCOME {
            let state = asked(after(connection.clone()), None, outcome);
            let label = format!("{connection:?}, {outcome:?}");
            let is_refusal = outcome == Outcome::Refused;
            assert_eq!(state.has_refused("org-1", "erin"), is_refusal, "{label}");
            assert!(!state.has_refused("org-2", "erin"), "{label}");
            assert!(!state.has_refused("org-1", "frank"), "{label}");

            let state = state.after(AskedPeopleEvent::Wanted {
                organization_id: "org-1".to_owned(),
                user_id: "erin".to_owned(),
            });
            let is_due = outcome != Outcome::Answered;
            assert_eq!(state.is_due("erin", "org-1", None, T), is_due, "{label}");
            assert!(!state.has_refused("org-1", "erin"), "{label}");
        }
    }
}

#[test]
fn a_clock_that_was_set_back_makes_an_answer_count_for_nothing() {
    let state = asked(AskedPeople::default(), None, Outcome::Answered);
    assert!(!state.is_due("erin", "org-1", None, T));
    assert!(state.is_due("erin", "org-1", None, T - 1));
}

#[test]
fn a_write_asks_for_a_limited_time() {
    let start = SpentOnKeys::default();
    assert!(start.may_ask(T));
    let once = start.after_question(T);
    for spent in [once, once.after_question(T + 1)] {
        for (now_ms, may_ask) in [
            (T, true),
            (T + ASK_FOR_MS - 1, true),
            (T + ASK_FOR_MS, false),
            (T - 1, false),
        ] {
            assert_eq!(spent.may_ask(now_ms), may_ask, "{spent:?}, {now_ms}");
        }
    }
}

#[test]
fn a_write_asks_with_a_limited_number_of_requests() {
    let mut spent = SpentOnKeys::default();
    for sent in 0..MAX_QUESTIONS {
        assert!(spent.may_ask(T), "{sent}");
        spent = spent.after_question(T);
    }
    // Reading somebody can take one more than there was left.
    for spent in [spent, spent.after_question(T)] {
        assert!(!spent.may_ask(T), "{spent:?}");
    }
}

/// The other requests leave the questions their number, until too few are left for the write.
#[test]
fn what_a_write_sends_for_keys_is_limited() {
    let mut spent = SpentOnKeys::default();
    for sent in 0..MAX_REQUESTS_FOR_KEYS {
        assert!(spent.may_ask(T), "{sent}");
        for (folders, for_keys) in [(1, 5), (2, 8), (10, 32)] {
            let left = MAX_REQUESTS_FOR_KEYS.saturating_sub(sent + for_keys);
            assert_eq!(spent.left_for_people(folders), left, "{sent}, {folders}");
        }
        assert_eq!(spent.left_for_people(usize::MAX), 0);
        spent = spent.after_request();
    }
    assert!(!spent.may_ask(T));
    assert_eq!(spent.after_request().left_for_people(1), 0);
}
