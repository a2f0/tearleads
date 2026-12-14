//! Organization sync pause read and per-organization pause/resume map machines.
//!
//! Fail-closed read contract: if reading persisted pauses fails, sync holds all
//! organizations (`organization_sync_pauses_unreadable == true`) across the
//! `Failed` state and any subsequent `Reading { after_failure: true }` retry
//! until a read succeeds (`Read`).
//!
//! Disjoint map contract: organizations absent from the map sync normally;
//! present entries are either `Paused` (takes precedence over stale resume
//! rows on `Loaded`) or `ResumeOwed { nonce }` (cleared only when an expected
//! nonce matches).

use std::collections::{BTreeMap, BTreeSet};

use tearleads_core::canonical::StringMap;

/// State of reading a scope's persisted organization sync pauses from storage.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OrganizationSyncPauseRead {
    /// Pauses have not been read from storage yet.
    Unread,
    /// A storage read is in flight.
    Reading {
        /// True when the immediately preceding read failed (fail-closed holds all orgs).
        after_failure: bool,
    },
    /// Storage pauses are loaded in memory.
    Read,
    /// Last storage read failed; sync holds all organizations until a read succeeds.
    Failed,
}

/// Event driving [`transition_org_sync_pause_read`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OrganizationSyncPauseReadEvent {
    /// Start reading pauses if currently unread or failed.
    Start,
    /// Active read completed successfully.
    Succeed,
    /// Active read failed.
    Fail,
}

/// Returns `true` when in-memory pause state may be stale after a read failure.
#[must_use]
pub const fn organization_sync_pauses_unreadable(state: OrganizationSyncPauseRead) -> bool {
    matches!(
        state,
        OrganizationSyncPauseRead::Failed
            | OrganizationSyncPauseRead::Reading {
                after_failure: true
            }
    )
}

/// Pure transition for [`OrganizationSyncPauseRead`].
#[must_use]
pub const fn transition_org_sync_pause_read(
    state: OrganizationSyncPauseRead,
    event: OrganizationSyncPauseReadEvent,
) -> OrganizationSyncPauseRead {
    match event {
        OrganizationSyncPauseReadEvent::Start => match state {
            OrganizationSyncPauseRead::Unread => OrganizationSyncPauseRead::Reading {
                after_failure: false,
            },
            OrganizationSyncPauseRead::Failed => OrganizationSyncPauseRead::Reading {
                after_failure: true,
            },
            OrganizationSyncPauseRead::Reading { .. } | OrganizationSyncPauseRead::Read => state,
        },
        OrganizationSyncPauseReadEvent::Succeed => match state {
            OrganizationSyncPauseRead::Reading { .. } => OrganizationSyncPauseRead::Read,
            _ => state,
        },
        OrganizationSyncPauseReadEvent::Fail => match state {
            OrganizationSyncPauseRead::Reading { .. } => OrganizationSyncPauseRead::Failed,
            _ => state,
        },
    }
}

/// Per-organization pause / resume-catch-up state (disjoint by construction).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OrganizationSyncPauseEntry {
    /// Organization is paused; sync lanes skip it.
    Paused,
    /// Organization recently resumed and owes a reset crawl keyed by `nonce`.
    ResumeOwed {
        /// Resume reset nonce matching the persisted reset row.
        nonce: String,
    },
}

/// Map of organization IDs to their disjoint pause/resume-owed state.
pub type OrganizationSyncPauseMap = StringMap<OrganizationSyncPauseEntry>;

/// Event driving [`transition_org_sync_pause_map`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OrganizationSyncPauseEvent {
    /// Loaded authoritative rows from storage (`paused` wins over stale `resume_resets`).
    Loaded {
        /// Currently paused organization IDs.
        paused: BTreeSet<String>,
        /// Organization IDs with persisted resume-reset nonces.
        resume_resets: BTreeMap<String, String>,
    },
    /// Applied a local pause/resume update.
    Replaced {
        /// Organizations newly set to paused.
        paused: Vec<String>,
        /// Organizations newly resumed with fresh reset nonces.
        resumed: Vec<(String, String)>,
    },
    /// Cleared completed resume resets only when their expected nonces still match.
    Cleared {
        /// Expected `(organization_id -> nonce)` entries to clear.
        expected_resets: BTreeMap<String, String>,
    },
}

/// Pure transition for [`OrganizationSyncPauseMap`].
#[must_use]
pub fn transition_org_sync_pause_map(
    state: &OrganizationSyncPauseMap,
    event: &OrganizationSyncPauseEvent,
) -> OrganizationSyncPauseMap {
    match event {
        OrganizationSyncPauseEvent::Loaded {
            paused,
            resume_resets,
        } => {
            let mut next = StringMap::new();
            for (org_id, nonce) in resume_resets {
                if !paused.contains(org_id) {
                    next.insert(
                        org_id.clone(),
                        OrganizationSyncPauseEntry::ResumeOwed {
                            nonce: nonce.clone(),
                        },
                    );
                }
            }
            for org_id in paused {
                next.insert(org_id.clone(), OrganizationSyncPauseEntry::Paused);
            }
            next
        }
        OrganizationSyncPauseEvent::Replaced { paused, resumed } => {
            let mut next = state.clone();
            for org_id in paused {
                next.insert(org_id.clone(), OrganizationSyncPauseEntry::Paused);
            }
            for (org_id, nonce) in resumed {
                next.insert(
                    org_id.clone(),
                    OrganizationSyncPauseEntry::ResumeOwed {
                        nonce: nonce.clone(),
                    },
                );
            }
            next
        }
        OrganizationSyncPauseEvent::Cleared { expected_resets } => {
            let mut next = state.clone();
            for (org_id, expected_nonce) in expected_resets {
                if matches!(
                    next.get(org_id),
                    Some(OrganizationSyncPauseEntry::ResumeOwed { nonce }) if nonce == expected_nonce
                ) {
                    next.remove(org_id);
                }
            }
            next
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pause_read_holds_sync_fail_closed_across_retry_after_failure() {
        let r1 = transition_org_sync_pause_read(
            OrganizationSyncPauseRead::Unread,
            OrganizationSyncPauseReadEvent::Start,
        );
        assert!(!organization_sync_pauses_unreadable(r1));

        let failed = transition_org_sync_pause_read(r1, OrganizationSyncPauseReadEvent::Fail);
        assert!(organization_sync_pauses_unreadable(failed));

        let retry = transition_org_sync_pause_read(failed, OrganizationSyncPauseReadEvent::Start);
        assert!(organization_sync_pauses_unreadable(retry));

        let read = transition_org_sync_pause_read(retry, OrganizationSyncPauseReadEvent::Succeed);
        assert!(!organization_sync_pauses_unreadable(read));
    }

    #[test]
    fn pause_map_keeps_paused_and_resume_owed_disjoint_and_checks_nonces() {
        let mut paused = BTreeSet::new();
        paused.insert("org-a".to_owned());
        let mut resets = BTreeMap::new();
        resets.insert("org-a".to_owned(), "stale-nonce".to_owned());
        resets.insert("org-b".to_owned(), "nonce-1".to_owned());

        let loaded = transition_org_sync_pause_map(
            &OrganizationSyncPauseMap::new(),
            &OrganizationSyncPauseEvent::Loaded {
                paused,
                resume_resets: resets,
            },
        );
        assert_eq!(
            loaded.get("org-a"),
            Some(&OrganizationSyncPauseEntry::Paused)
        );
        assert_eq!(
            loaded.get("org-b"),
            Some(&OrganizationSyncPauseEntry::ResumeOwed {
                nonce: "nonce-1".to_owned()
            })
        );

        let mut wrong_clear = BTreeMap::new();
        wrong_clear.insert("org-b".to_owned(), "wrong".to_owned());
        let still_owed = transition_org_sync_pause_map(
            &loaded,
            &OrganizationSyncPauseEvent::Cleared {
                expected_resets: wrong_clear,
            },
        );
        assert!(still_owed.contains_key("org-b"));

        let mut right_clear = BTreeMap::new();
        right_clear.insert("org-b".to_owned(), "nonce-1".to_owned());
        let cleared = transition_org_sync_pause_map(
            &still_owed,
            &OrganizationSyncPauseEvent::Cleared {
                expected_resets: right_clear,
            },
        );
        assert!(!cleared.contains_key("org-b"));
    }
}
