//! When a group name that was not read is asked for again.

use tearleads_client::repos::group_names::UnreadGroupName;
use tearleads_core::canonical::{StringMap, sort_stable_by_key};

const FIRST_RETRY_MS: u64 = 10_000;
const LONGEST_RETRY_MS: u64 = 60_000;

/// Why a pass did not read a name.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NameMiss {
    /// A key or an answer was missing, which may change at any time.
    Missed,
    /// The name was not asked for, because others had failed before it.
    Postponed,
    /// The server does not give the group out, or this device holds a false policy of
    /// it. Only a new state of a group that holds the key can change that.
    Refused,
}

/// A name that was not read.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Wait {
    /// The group's state whose name it is.
    state_hash: String,
    /// The states of Admins and Members then, who hold the key of the names.
    key_states: String,
    /// How many passes in a row asked for it.
    attempts: u32,
    /// `None` if no time brings it back.
    retry_at_ms: Option<u64>,
}

/// The names of one organization that passes did not read, by group. What was read
/// is in storage, so this holds only until the app ends.
#[derive(Debug, Default)]
pub struct GroupNameSchedule {
    waits: StringMap<Wait>,
}

impl GroupNameSchedule {
    /// Which of the `unread` names to ask for now. Those that failed most often come
    /// last, so that one with a fault of its own does not hold up the others.
    #[must_use]
    pub fn due(
        &self,
        mut unread: Vec<UnreadGroupName>,
        key_states: &str,
        now_ms: u64,
    ) -> Vec<UnreadGroupName> {
        unread.retain(|name| {
            self.wait_of(name).is_none_or(|wait| {
                wait.key_states != key_states || wait.retry_at_ms.is_some_and(|at| at <= now_ms)
            })
        });
        sort_stable_by_key(&mut unread, |name| self.attempts(name));
        unread
    }

    /// Takes in which of the `asked` names a pass has not read. `unread` are all that
    /// were to be read when it started; no other name waits for anything any more.
    pub fn settle(
        &mut self,
        unread: &[UnreadGroupName],
        asked: &[UnreadGroupName],
        missed: &[(UnreadGroupName, NameMiss)],
        key_states: &str,
        now_ms: u64,
    ) {
        // All of a pass come back together, so one longest wait counts for them.
        let attempt = 1 + asked.iter().map(|it| self.attempts(it)).max().unwrap_or(0);
        let delay = FIRST_RETRY_MS
            .saturating_mul(1 << (attempt - 1).min(8))
            .min(LONGEST_RETRY_MS);
        let waits = missed.iter().map(|(name, miss)| {
            let wait = Wait {
                state_hash: name.state_hash.clone(),
                key_states: key_states.to_owned(),
                attempts: match miss {
                    NameMiss::Postponed => self.attempts(name),
                    NameMiss::Missed | NameMiss::Refused => attempt,
                },
                retry_at_ms: (*miss != NameMiss::Refused).then(|| now_ms.saturating_add(delay)),
            };
            (name.group_id.clone(), wait)
        });
        let waits: Vec<_> = waits.collect();
        self.waits.retain(|group_id, wait| {
            let is_it = |name: &UnreadGroupName| {
                name.group_id == group_id && name.state_hash == wait.state_hash
            };
            unread.iter().any(is_it) && !asked.iter().any(is_it)
        });
        self.waits.extend(waits);
    }

    /// When the first name is due again, if time brings any back.
    #[must_use]
    pub fn next_due_ms(&self) -> Option<u64> {
        self.waits.values().filter_map(|it| it.retry_at_ms).min()
    }

    fn wait_of(&self, name: &UnreadGroupName) -> Option<&Wait> {
        let wait = self.waits.get(&name.group_id)?;
        (wait.state_hash == name.state_hash).then_some(wait)
    }

    fn attempts(&self, name: &UnreadGroupName) -> u32 {
        self.wait_of(name).map_or(0, |wait| wait.attempts)
    }
}

#[cfg(test)]
mod tests {
    use super::NameMiss::{Missed, Postponed, Refused};
    use super::*;

    const KEYS: &str = "admins-1|members-1";

    fn name(group_id: &str) -> UnreadGroupName {
        UnreadGroupName {
            group_id: group_id.to_owned(),
            state_hash: format!("{group_id}-1"),
        }
    }

    fn ids(names: &[UnreadGroupName]) -> Vec<&str> {
        names.iter().map(|it| it.group_id.as_str()).collect()
    }

    #[test]
    fn a_missed_name_is_asked_for_again_after_longer_and_longer_waits() {
        let mut schedule = GroupNameSchedule::default();
        let mut now = 1_000;
        for wait in [10_000, 20_000, 40_000, 60_000, 60_000] {
            assert_eq!(schedule.due(vec![name("a")], KEYS, now), [name("a")]);
            let all = [name("a")];
            schedule.settle(&all, &all, &[(name("a"), Missed)], KEYS, now);
            assert_eq!(schedule.next_due_ms(), Some(now + wait));
            assert_eq!(schedule.due(vec![name("a")], KEYS, now + wait - 1), []);
            now += wait;
        }
        schedule.settle(&[], &[], &[], KEYS, now);
        assert_eq!(schedule.next_due_ms(), None, "it was read");
    }

    #[test]
    fn a_new_state_of_the_group_or_of_who_holds_the_key_ends_the_wait() {
        for (miss, retry_at) in [(Missed, Some(10_000)), (Refused, None)] {
            let mut schedule = GroupNameSchedule::default();
            let all = [name("a")];
            schedule.settle(&all, &all, &[(name("a"), miss)], KEYS, 0);
            assert_eq!(schedule.next_due_ms(), retry_at);
            assert_eq!(schedule.due(vec![name("a")], KEYS, 1), []);
            let newer = UnreadGroupName {
                state_hash: "a-2".to_owned(),
                ..name("a")
            };
            assert_eq!(schedule.due(vec![newer.clone()], KEYS, 1), [newer]);
            let due = schedule.due(vec![name("a")], "admins-1|members-2", 1);
            assert_eq!(due, [name("a")]);
        }
    }

    #[test]
    fn a_name_that_was_not_asked_for_comes_before_those_that_failed() {
        let mut schedule = GroupNameSchedule::default();
        let all = || vec![name("a"), name("b"), name("c"), name("d")];
        let missed = [
            (name("a"), Missed),
            (name("b"), Refused),
            (name("c"), Postponed),
        ];
        schedule.settle(&all(), &all(), &missed, KEYS, 0);
        assert_eq!(ids(&schedule.due(all(), KEYS, 5)), ["d"], "it was read");
        assert_eq!(ids(&schedule.due(all(), KEYS, 10_000)), ["c", "d", "a"]);
        // The others still wait after a pass that asked for "d" alone.
        schedule.settle(&all(), &[name("d")], &[], KEYS, 5);
        assert_eq!(schedule.next_due_ms(), Some(10_000));
        assert_eq!(ids(&schedule.due(all(), KEYS, 10_000)), ["c", "d", "a"]);
    }
}
