//! Whom this device has asked for their newest key before it wrote something, and how long
//! that counts.
//!
//! A user who removes a device gets a new key. The server announces that over the
//! active organization's read-model stream and via audience-scoped
//! `user_key_epoch_changed` realtime hints across organizations and direct-grant
//! containers. Whoever writes still asks the people whom the folder names once for
//! each connection so missed or withheld hints are bounded.

use tearleads_core::canonical::StringMap;

use crate::admin::key_look_schedule::LOOK_AFTER_CHANGE_EVERY_MS;
use crate::sync::executor::{scoped_user_id, scoped_user_key};
use crate::sync::realtime::AnnouncedOrganization;

/// How long a question counts if no later change would be announced, or if it failed.
const COUNTS_FOR_MS: u64 = LOOK_AFTER_CHANGE_EVERY_MS.unsigned_abs();

/// How long one write asks before it goes on. The next write asks the others.
const ASK_FOR_MS: u64 = 2_000;

/// How many requests one write asks with.
const MAX_QUESTIONS: usize = 16;

/// Hard upper bound on HTTP round-trips for a single tape-driven workflow.
/// Sized to accommodate up to `MAX_STAGED_CARRIED_REKEYS` (1,024) staged
/// carried rekeys (32 projection query pages + 16 chunk uploads + stage open/
/// promote + policy/signer reads and stale re-sign headroom).
pub const MAX_WORKFLOW_HTTP_STEPS: usize = 128;

/// How many requests a change of the page may send for keys that can wait. It may send 128 in
/// all. A move needs six of the others, and as many again if the server has it start over.
const MAX_REQUESTS_FOR_KEYS: usize = 50;

/// Steps reserved after optional pre-mutation repair for the caller's main
/// mutation (which may itself stage up to `MAX_STAGED_CARRIED_REKEYS` carried
/// descendant rekeys). Kept equal to `MAX_WORKFLOW_HTTP_STEPS - MAX_REQUESTS_FOR_KEYS`
/// so `folder_key_repair` aligns `step.spent` with the remaining tape budget.
pub(in crate::sync) const RESERVED_WORKFLOW_STEPS_AFTER_REPAIR: usize =
    MAX_WORKFLOW_HTTP_STEPS - MAX_REQUESTS_FOR_KEYS;

/// How many requests a new key takes for its folder and for each one below it on the path:
/// these are outdated by it, and are read, given a key, and read again.
const REQUESTS_FOR_A_FOLDER: usize = 3;

/// How many more it takes if the server wants keys for other folders too.
const REQUESTS_FOR_CARRIED_FOLDERS: usize = 2;

/// A question for somebody's devices inside one organization.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(in crate::sync) struct Question {
    pub(in crate::sync) organization_id: String,
    pub(in crate::sync) user_id: String,
    at_ms: u64,
    /// The newer key that a directory named then, by its epoch.
    named_epoch: Option<u32>,
    /// The connection that it was asked on, see [`AnnouncedOrganization::declaration_id`].
    declaration_id: Option<String>,
}

fn asked_key(organization_id: &str, user_id: &str) -> String {
    scoped_user_key(Some(organization_id), user_id)
}

fn key_matches_user(key: &str, user_id: &str) -> bool {
    scoped_user_id(key) == user_id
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
    Wanted {
        organization_id: String,
        user_id: String,
    },
    /// A verified global identity superseded any per-organization refusal or cache for this user.
    ClearUser(String),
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
                    let key = asked_key(&question.organization_id, &question.user_id);
                    let _ = asked.insert(key, answer);
                }
                self
            }
            AskedPeopleEvent::Wanted {
                organization_id,
                user_id,
            } => {
                let (Self::NotConnected { asked } | Self::Connected { asked, .. }) = &mut self;
                let key = asked_key(&organization_id, &user_id);
                let is_answered = |it: &Asked| it.outcome == Outcome::Answered;
                if !asked.get(&key).is_some_and(is_answered) {
                    let _ = asked.remove(&key);
                }
                self
            }
            AskedPeopleEvent::ClearUser(user_id) => {
                let (Self::NotConnected { asked } | Self::Connected { asked, .. }) = &mut self;
                asked.retain(|key, _| !key_matches_user(key, &user_id));
                self
            }
        }
    }

    /// Whether this device refused what the server said of `user_id` inside
    /// `organization_id` when it asked last. It makes no key for them in that
    /// organization then, without affecting other organizations.
    pub(in crate::sync) fn has_refused(&self, organization_id: &str, user_id: &str) -> bool {
        let (Self::NotConnected { asked } | Self::Connected { asked, .. }) = self;
        asked
            .get(&asked_key(organization_id, user_id))
            .is_some_and(|it| it.outcome == Outcome::Refused)
    }

    /// Whether any organization currently holds a refusal entry for `user_id`.
    pub(in crate::sync) fn has_any_refusal(&self, user_id: &str) -> bool {
        let (Self::NotConnected { asked } | Self::Connected { asked, .. }) = self;
        asked
            .iter()
            .any(|(key, entry)| entry.outcome == Outcome::Refused && key_matches_user(key, user_id))
    }

    /// A question that is asked at `at_ms` for `organization_id`. A directory names
    /// the newer key `named_epoch`.
    pub(in crate::sync) fn question(
        &self,
        organization_id: String,
        user_id: String,
        named_epoch: Option<u32>,
        at_ms: u64,
    ) -> Question {
        Question {
            organization_id,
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
        let Some(asked) = asked.get(&asked_key(organization_id, user_id)) else {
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

/// Since when one write asks people, and with how many requests.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
enum Asking {
    #[default]
    NotStarted,
    Started {
        first_ms: u64,
        requests: usize,
    },
}

/// What one write has sent for the keys of its folders.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(in crate::sync) struct SpentOnKeys {
    asking: Asking,
    /// All of it, with the questions.
    requests: usize,
}

impl SpentOnKeys {
    /// Whether it may ask one more person at `now_ms` whom nobody knows to have a newer key.
    pub(in crate::sync) fn may_ask(self, now_ms: u64) -> bool {
        let may_go_on = match self.asking {
            Asking::NotStarted => true,
            Asking::Started { first_ms, requests } => {
                let spent = now_ms.checked_sub(first_ms);
                requests < MAX_QUESTIONS && spent.is_some_and(|spent| spent < ASK_FOR_MS)
            }
        };
        may_go_on && self.requests < MAX_REQUESTS_FOR_KEYS
    }

    /// How many requests a change of the page has left to read people for a key that can wait,
    /// if that has to go to so many `folders`.
    pub(in crate::sync) const fn left_for_people(self, folders: usize) -> usize {
        let for_keys = REQUESTS_FOR_A_FOLDER
            .saturating_mul(folders)
            .saturating_add(REQUESTS_FOR_CARRIED_FOLDERS);
        MAX_REQUESTS_FOR_KEYS
            .saturating_sub(self.requests)
            .saturating_sub(for_keys)
    }

    /// It asks somebody at `now_ms`, with a request that [`Self::after_request`] counts too.
    #[must_use]
    pub(in crate::sync) const fn after_question(self, now_ms: u64) -> Self {
        let (first_ms, requests) = match self.asking {
            Asking::NotStarted => (now_ms, 0),
            Asking::Started { first_ms, requests } => (first_ms, requests),
        };
        Self {
            asking: Asking::Started {
                first_ms,
                requests: requests + 1,
            },
            ..self
        }
    }

    /// It sends one more request.
    #[must_use]
    pub(in crate::sync) const fn after_request(self) -> Self {
        Self {
            requests: self.requests + 1,
            ..self
        }
    }

    /// How many best-effort descendant recitations a repair may still send
    /// within [`MAX_REQUESTS_FOR_KEYS`], preserving headroom for the caller's
    /// main mutation inside [`MAX_WORKFLOW_HTTP_STEPS`].
    pub(in crate::sync) const fn left_for_recites(self) -> usize {
        MAX_REQUESTS_FOR_KEYS.saturating_sub(self.requests)
    }

    /// Total HTTP requests spent by this repair pass so far.
    pub(in crate::sync) const fn requests_sent(self) -> usize {
        self.requests
    }

    /// Ensures the tracked request count is at least `requests` (e.g. when a
    /// tape-driven workflow already issued requests before starting a repair).
    #[must_use]
    pub(in crate::sync) const fn with_at_least_requests(self, requests: usize) -> Self {
        Self {
            requests: if requests > self.requests {
                requests
            } else {
                self.requests
            },
            ..self
        }
    }
}

#[cfg(test)]
#[path = "asked_people_tests.rs"]
mod tests;
