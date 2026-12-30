//! When an administrator's install looks at the member keys of an organization.

use crate::admin::key_look_schedule::{
    FinishedKeyLook, KeyLookFacts, LOOK_AT_MEMBER_KEYS_EVERY_MS, should_look_at_member_keys,
};
use tearleads_core::canonical::StringSet;

const LOOKED_AT_MS: i64 = 1_775_100_000_000;
const MINUTE_MS: i64 = 60 * 1000;

/// A look finished at [`LOOKED_AT_MS`], and nothing has changed since.
fn facts() -> KeyLookFacts {
    KeyLookFacts {
        feed_cursor: "c1".to_owned(),
        reasons: StringSet::new(),
        has_other_members: true,
        last: Some(FinishedKeyLook {
            at_ms: LOOKED_AT_MS,
            feed_cursor: "c1".to_owned(),
            reasons: StringSet::new(),
            refusals: Vec::new(),
            refused_times: 0,
        }),
    }
}

fn keys(names: &[&str]) -> StringSet {
    names.iter().map(|name| (*name).to_owned()).collect()
}

fn looks_after(facts: &KeyLookFacts, elapsed_ms: i64) -> bool {
    should_look_at_member_keys(facts, LOOKED_AT_MS + elapsed_ms)
}

#[test]
fn the_first_start_looks() {
    let first = KeyLookFacts {
        last: None,
        ..facts()
    };
    assert!(looks_after(&first, 0));
}

#[test]
fn a_start_on_the_same_day_does_not_look() {
    for elapsed in [0, MINUTE_MS, LOOK_AT_MEMBER_KEYS_EVERY_MS - 1] {
        assert!(!looks_after(&facts(), elapsed), "{elapsed}");
    }
}

#[test]
fn a_start_a_day_later_looks() {
    assert!(looks_after(&facts(), LOOK_AT_MEMBER_KEYS_EVERY_MS));
}

/// The stored time may be years ahead. Waiting for it would end the looks.
#[test]
fn a_clock_that_was_moved_back_does_not_stop_the_looks() {
    assert!(looks_after(&facts(), -1));
    assert!(looks_after(&facts(), -400 * LOOK_AT_MEMBER_KEYS_EVERY_MS));
}

#[test]
fn a_changed_organization_is_looked_at_again_after_ten_minutes() {
    let changed = KeyLookFacts {
        feed_cursor: "c2".to_owned(),
        ..facts()
    };
    assert!(!looks_after(&changed, 10 * MINUTE_MS - 1));
    assert!(looks_after(&changed, 10 * MINUTE_MS));
}

/// Such a key costs no request to find out, so nothing has to pass first.
#[test]
fn a_newer_key_that_is_known_already_is_acted_on_at_once() {
    let known = KeyLookFacts {
        reasons: keys(&["carol:2"]),
        ..facts()
    };
    assert!(looks_after(&known, 0));
}

/// Otherwise an install that cannot rotate would look without end.
#[test]
fn a_newer_key_that_the_last_look_could_not_act_on_waits() {
    let mut refused = facts();
    refused.reasons = keys(&["carol:2"]);
    refused.last.as_mut().unwrap().reasons = keys(&["bob:2", "carol:2"]);
    assert!(!looks_after(&refused, MINUTE_MS));
    assert!(looks_after(&refused, LOOK_AT_MEMBER_KEYS_EVERY_MS));
    // The next key of the same member is news again.
    refused.reasons = keys(&["carol:3"]);
    assert!(looks_after(&refused, MINUTE_MS));
}

#[test]
fn an_organization_with_one_member_is_not_looked_at() {
    let mut alone = KeyLookFacts {
        has_other_members: false,
        last: None,
        ..facts()
    };
    assert!(!looks_after(&alone, 0));
    // Unless the groups are known to be wrapped for the member's old key.
    alone.reasons = keys(&["alice:2"]);
    assert!(looks_after(&alone, 0));
}

/// What ended the refusal may be in the change, so nothing has to pass first.
#[test]
fn a_refused_group_is_tried_again_at_once_when_something_changed() {
    let mut refused = facts();
    refused.last.as_mut().unwrap().refused_times = 9;
    assert!(!looks_after(&refused, 0));

    let moved = KeyLookFacts {
        feed_cursor: "c2".to_owned(),
        ..refused.clone()
    };
    assert!(looks_after(&moved, 0));
    for reason in ["carol:2", "carol:verified"] {
        let known = KeyLookFacts {
            reasons: keys(&[reason]),
            ..refused.clone()
        };
        assert!(looks_after(&known, 0), "{reason}");
    }
}

/// The wait doubles, so a group that is refused for good costs no more than the
/// daily look in the end.
#[test]
fn a_refused_group_is_tried_again_after_a_growing_wait() {
    let mut refused = facts();
    for (times, minutes) in [
        (1, 10),
        (2, 20),
        (3, 40),
        (8, 1_280),
        (9, 1_440),
        (500, 1_440),
    ] {
        refused.last.as_mut().unwrap().refused_times = times;
        assert!(!looks_after(&refused, minutes * MINUTE_MS - 1), "{times}");
        assert!(looks_after(&refused, minutes * MINUTE_MS), "{times}");
    }
    // Also if nobody else is there.
    refused.has_other_members = false;
    assert!(looks_after(&refused, LOOK_AT_MEMBER_KEYS_EVERY_MS));
}
