//! Whom this device has asked for their newest key before it wrote something, and how long
//! that counts.
//!
//! A user who removes a device gets a new key. The server announces that to those who are
//! connected, and only for the one organization that they declared. So whoever writes asks the
//! people whom the folder names, once for each connection.

use tearleads_core::canonical::StringMap;

use crate::admin::key_look_schedule::LOOK_AFTER_CHANGE_EVERY_MS;
use crate::sync::realtime::AnnouncedOrganization;

/// How long a question counts if no later change would be announced, or if it failed.
const COUNTS_FOR_MS: u64 = LOOK_AFTER_CHANGE_EVERY_MS.unsigned_abs();

/// How long one write asks before it goes on. The next write asks the others.
const ASK_FOR_MS: u64 = 2_000;

/// A question for somebody's devices.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(in crate::sync) struct Question {
    pub(in crate::sync) user_id: String,
    at_ms: u64,
    /// The newer key that a directory named then, by its epoch.
    named_epoch: Option<u32>,
    /// The connection that it was asked on, see [`AnnouncedOrganization::declaration_id`].
    declaration_id: Option<String>,
}

/// How a question ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(in crate::sync) enum Outcome {
    /// This device has verified the devices.
    Answered,
    /// It refuses what the server said, and has recorded that.
    Refused,
    /// It got no answer that it can use.
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(in crate::sync) struct Asked {
    at_ms: u64,
    named_epoch: Option<u32>,
    outcome: Outcome,
}

/// The people whom this device has asked. Whatever ends or starts a connection ends what was
/// asked before: a removal in between is announced to nobody.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(in crate::sync) enum AskedPeople {
    /// The server announces no change, or has not confirmed yet that it does.
    NotConnected { asked: StringMap<Asked> },
    /// It announces the changes of one organization.
    Connected {
        to: AnnouncedOrganization,
        asked: StringMap<Asked>,
    },
}

impl Default for AskedPeople {
    fn default() -> Self {
        Self::NotConnected {
            asked: StringMap::new(),
        }
    }
}

/// What changes [`AskedPeople`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub(in crate::sync) enum AskedPeopleEvent {
    Connected(AnnouncedOrganization),
    Disconnected,
    Ended(Question, Outcome),
    /// The user asks for something that this person is needed for, so only an answer counts.
    Wanted(String),
}

impl AskedPeople {
    const fn connection(&self) -> Option<&AnnouncedOrganization> {
        match self {
            Self::NotConnected { .. } => None,
            Self::Connected { to, .. } => Some(to),
        }
    }

    /// The state after `event`.
    #[must_use]
    pub(in crate::sync) fn after(mut self, event: AskedPeopleEvent) -> Self {
        match event {
            AskedPeopleEvent::Connected(to) if self.connection() != Some(&to) => Self::Connected {
                to,
                asked: StringMap::new(),
            },
            AskedPeopleEvent::Disconnected if self.connection().is_some() => Self::default(),
            AskedPeopleEvent::Connected(_) | AskedPeopleEvent::Disconnected => self,
            AskedPeopleEvent::Ended(question, outcome) => {
                let declaration_id = self.connection().map(|to| &to.declaration_id);
                if question.declaration_id.as_ref() == declaration_id {
                    let (Self::NotConnected { asked } | Self::Connected { asked, .. }) = &mut self;
                    let answer = Asked {
                        at_ms: question.at_ms,
                        named_epoch: question.named_epoch,
                        outcome,
                    };
                    let _ = asked.insert(question.user_id, answer);
                }
                self
            }
            AskedPeopleEvent::Wanted(user_id) => {
                let (Self::NotConnected { asked } | Self::Connected { asked, .. }) = &mut self;
                let is_answered = |it: &Asked| it.outcome == Outcome::Answered;
                if !asked.get(&user_id).is_some_and(is_answered) {
                    let _ = asked.remove(&user_id);
                }
                self
            }
        }
    }

    /// Whether this device refused what the server said of `user_id` when it asked last. It
    /// makes no key for them then, which would take the same answer.
    pub(in crate::sync) fn has_refused(&self, user_id: &str) -> bool {
        let (Self::NotConnected { asked } | Self::Connected { asked, .. }) = self;
        asked
            .get(user_id)
            .is_some_and(|it| it.outcome == Outcome::Refused)
    }

    /// A question that is asked at `at_ms`. A directory names the newer key `named_epoch`.
    pub(in crate::sync) fn question(
        &self,
        user_id: String,
        named_epoch: Option<u32>,
        at_ms: u64,
    ) -> Question {
        Question {
            user_id,
            at_ms,
            named_epoch,
            declaration_id: self.connection().map(|to| to.declaration_id.clone()),
        }
    }

    /// Whether to ask `user_id` before something is written in a folder of `organization_id`.
    /// A directory names the newer key `named_epoch`.
    pub(in crate::sync) fn is_due(
        &self,
        user_id: &str,
        organization_id: &str,
        named_epoch: Option<u32>,
        now_ms: u64,
    ) -> bool {
        let (Self::NotConnected { asked } | Self::Connected { asked, .. }) = self;
        let announced = self.connection().map(|to| to.organization_id.as_str());
        let Some(asked) = asked.get(user_id) else {
            return true;
        };
        let counts_on = match asked.outcome {
            Outcome::Answered => announced == Some(organization_id),
            // It would be refused again, and the user told of it once more.
            Outcome::Refused => announced.is_some(),
            Outcome::Failed => false,
        };
        // If the clock was set back, nobody knows how old the answer is.
        let age = now_ms.checked_sub(asked.at_ms);
        let is_recent = age.is_some_and(|age| age < COUNTS_FOR_MS);
        named_epoch > asked.named_epoch || !(counts_on || is_recent)
    }
}

/// Since when one write asks people.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(in crate::sync) enum AskingTime {
    #[default]
    NotStarted,
    Since(u64),
}

impl AskingTime {
    /// Whether it may ask one more person at `now_ms`.
    pub(in crate::sync) fn is_left(self, now_ms: u64) -> bool {
        match self {
            Self::NotStarted => true,
            Self::Since(first_ms) => {
                let spent = now_ms.checked_sub(first_ms);
                spent.is_some_and(|spent| spent < ASK_FOR_MS)
            }
        }
    }

    /// It asks somebody at `now_ms`.
    #[must_use]
    pub(in crate::sync) const fn asking(self, now_ms: u64) -> Self {
        match self {
            Self::NotStarted => Self::Since(now_ms),
            Self::Since(_) => self,
        }
    }
}

#[cfg(test)]
#[path = "asked_people_tests.rs"]
mod tests;
