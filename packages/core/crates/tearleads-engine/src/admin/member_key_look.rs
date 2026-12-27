//! What a look at an organization's member keys already read. One run sends a
//! limited number of requests, so the look at a large organization takes several.

use std::sync::Arc;

use tearleads_core::canonical::{StringMap, StringSet};
use tearleads_core::keying::device::progress::UserDeviceChain;

use super::roster_vouching_session::RosterVouching;
use super::shared_org_rotation_direct::DirectFolder;
use super::shared_org_rotation_refusals::KeyRefusal;
use crate::sync::device_chain::SyncedUserDeviceChain;
use crate::sync::{SyncError, f64_to_u64};

/// How long a chain counts as just read. A look that is resumed later reads it
/// again, because the member may have removed a device since.
const CHAIN_IS_FRESH_FOR_MS: u64 = 10 * 60 * 1000;

/// Follows the user in a reason to look that only the server has given, see
/// [`KeyLookFacts::reasons`](super::key_look_schedule::KeyLookFacts::reasons).
pub(super) const NAMED_BY_SERVER: &str = ":named";

/// A member's device chain, verified against the pinned root keys.
#[derive(Debug)]
pub(super) struct ReadMemberChain {
    pub(super) root_signing_public_key: Vec<u8>,
    pub(super) synced: SyncedUserDeviceChain,
    pub(super) read_at_ms: u64,
}

/// The key epoch and fingerprint of a member that a group's key is wrapped for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct WrappedMember {
    pub(super) user_id: String,
    pub(super) user_key_epoch: u64,
    pub(super) member_key_fingerprint: String,
}

/// The state of the `Members` group that a look belongs to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct LookedAtMembers {
    pub(super) organization_id: String,
    pub(super) state_hash: String,
}

/// Explicit lifecycle phase of an [`UnfinishedKeyLook`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
enum KeyLookPhase {
    /// No look is under way and no chains were kept from an earlier refusal.
    #[default]
    Idle,
    /// A look is under way for this `Members` state.
    InProgress(LookedAtMembers),
    /// The last look ended with a refusal and kept non-refused chains for a quick retry.
    FinishedWithRefusal(LookedAtMembers),
}

/// A look that has not finished. The session's executor holds it, so it ends
/// with the session.
#[derive(Debug, Clone, Default)]
pub struct UnfinishedKeyLook {
    phase: KeyLookPhase,
    /// The wraps of each group state, by its hash.
    pub(super) groups: StringMap<Arc<[WrappedMember]>>,
    pub(super) chains: StringMap<Arc<ReadMemberChain>>,
    /// The reasons given by the server that have dropped a kept chain already.
    tried_names: StringSet,
    /// Members whom a verified administrator vouches for, besides the pinned ones.
    pub(super) admitted: StringSet,
    /// Members whose key must not be used, and why.
    pub(super) refused: StringMap<Arc<SyncError>>,
    /// Groups that could not be read or rotated, by the hash of their state. They
    /// are left out until the next look.
    pub(super) refused_groups: StringMap<KeyRefusal>,
    /// Those of them whose policy could not be read, by the same hash.
    pub(super) unreadable_groups: StringSet,
    /// The folders shared with a user by name that this look has dealt with.
    pub(super) direct_folders: StringMap<DirectFolder>,
    /// Folders with a new key that those below them do not cite yet.
    pub(super) to_recite: Vec<String>,
    pub(super) vouching: Option<RosterVouching>,
    /// Whom this install had verified itself when the refusals were decided.
    verified: StringSet,
    /// Whether the run under way refused a member or a group.
    refused_now: bool,
    /// Another administrator committed first, and the look started again.
    pub(super) lost_a_race: bool,
    /// The previous run hit the request limit before making any look progress.
    pub(super) stalled_last_run: bool,
}

impl UnfinishedKeyLook {
    /// Drops any kept chain whose epoch is older than a newer key epoch already
    /// known from `reasons` (`"{userId}:{epoch}"`) or `known_chains`, so the next
    /// look fetches the newer chain instead of reusing the stale cache.
    ///
    /// An epoch that only the server names does so once. It may be made up, and a look
    /// that takes several runs would otherwise read the same chains in each of them.
    pub fn drop_older_chains(
        &mut self,
        reasons: &StringSet,
        known_chains: &StringMap<UserDeviceChain>,
    ) {
        let mut newer_epochs: StringMap<u64> = StringMap::new();
        for (user_id, chain) in known_chains {
            if let Ok(epoch) = f64_to_u64(chain.head_key_epoch) {
                let _ = newer_epochs.insert(user_id.clone(), epoch);
            }
        }
        let tried_before = std::mem::take(&mut self.tried_names);
        for reason in reasons {
            if let Some((mut user_id, raw_epoch)) = reason.rsplit_once(':')
                && let Ok(epoch) = raw_epoch.parse::<u64>()
            {
                if let Some(named) = user_id.strip_suffix(NAMED_BY_SERVER) {
                    let _ = self.tried_names.insert(reason.clone());
                    if tried_before.contains(reason) {
                        continue;
                    }
                    user_id = named;
                }
                let next = newer_epochs.get(user_id).copied().unwrap_or(0).max(epoch);
                let _ = newer_epochs.insert(user_id.to_owned(), next);
            }
        }
        self.chains.retain(|user_id, chain| {
            let Some(&known) = newer_epochs.get(user_id) else {
                return true;
            };
            f64_to_u64(chain.synced.chain.head_key_epoch).is_ok_and(|cached| cached >= known)
        });
    }

    /// Goes on with the look if the `Members` group has not changed since.
    /// `verified` are the users whom this install has verified itself by now.
    pub(super) fn resume(&mut self, members: &LookedAtMembers, verified: StringSet, now_ms: u64) {
        if self.members() != Some(members) {
            let before = std::mem::take(self);
            self.phase = KeyLookPhase::InProgress(members.clone());
            self.tried_names = before.tried_names;
            match before.phase {
                KeyLookPhase::InProgress(prev)
                    if prev.organization_id == members.organization_id =>
                {
                    self.lost_a_race = before.lost_a_race;
                    self.stalled_last_run = before.stalled_last_run;
                    self.refused_groups = before.refused_groups;
                    self.unreadable_groups = before.unreadable_groups;
                    self.verified = before.verified;
                    self.to_recite = before.to_recite;
                }
                KeyLookPhase::FinishedWithRefusal(prev) if prev == *members => {
                    self.chains = before.chains;
                }
                _ => {}
            }
        }
        if self.verified != verified {
            // Each of them may be who was refused, or vouch for them now.
            self.refused.clear();
            self.refused_groups.clear();
            self.unreadable_groups.clear();
            self.admitted.clear();
            self.direct_folders
                .retain(|_, folder| !matches!(folder, DirectFolder::Refused(_)));
            self.vouching = None;
            self.verified = verified;
        }
        self.chains.retain(|_, chain| {
            now_ms >= chain.read_at_ms && now_ms - chain.read_at_ms < CHAIN_IS_FRESH_FOR_MS
        });
    }

    /// Ends the look. If it left a refused group, the next one can follow at once.
    /// It reads the refused members again, and the others after ten minutes.
    pub(super) fn finish(&mut self, left_a_refusal: bool) {
        let mut before = std::mem::take(self);
        if left_a_refusal && let KeyLookPhase::InProgress(members) = before.phase {
            before
                .chains
                .retain(|user_id, _| !before.refused.contains_key(user_id));
            self.chains = before.chains;
            self.tried_names = before.tried_names;
            self.phase = KeyLookPhase::FinishedWithRefusal(members);
        }
    }

    /// Whether this is a look at `organization_id`.
    pub(super) fn is_at(&self, organization_id: &str) -> bool {
        self.members()
            .is_some_and(|members| members.organization_id == organization_id)
    }

    pub(super) const fn members(&self) -> Option<&LookedAtMembers> {
        match &self.phase {
            KeyLookPhase::InProgress(members) => Some(members),
            KeyLookPhase::Idle | KeyLookPhase::FinishedWithRefusal(_) => None,
        }
    }

    /// The wraps of the group in the state `state_hash`, if they were read.
    pub(super) fn wraps_of(&self, state_hash: &str) -> Option<&[WrappedMember]> {
        self.groups.get(state_hash).map(Arc::as_ref)
    }

    pub(super) fn chain_of(&self, user_id: &str) -> Option<&Arc<ReadMemberChain>> {
        self.chains.get(user_id)
    }

    pub(super) fn keep(&mut self, user_id: &str, chain: ReadMemberChain) {
        let _ = self.chains.insert(user_id.to_owned(), Arc::new(chain));
    }

    /// Drops `user_id`'s cached chain, admission, and refusal from this look,
    /// plus any aliased user whose kept chain was signed by `verified_root_signing_fp`.
    pub(crate) fn evict_user(
        &mut self,
        user_id: &str,
        verified_root_signing_fp: Option<&str>,
    ) -> bool {
        let mut dropped = self.chains.remove(user_id).is_some()
            | self.admitted.remove(user_id)
            | self.refused.remove(user_id).is_some();
        if let Some(fp) = verified_root_signing_fp {
            let admitted = &mut self.admitted;
            let refused = &mut self.refused;
            self.chains.retain(|uid, chain| {
                if chain.synced.chain.root_signing_key_fingerprint == fp {
                    let _ = admitted.remove(uid);
                    let _ = refused.remove(uid);
                    dropped = true;
                    return false;
                }
                true
            });
        }
        if dropped {
            self.vouching = None;
        }
        dropped
    }

    /// Has the keys read again of those who `may_have_changed`. This look reads nobody again
    /// whom it refused, and what it knows of them says which groups are current.
    pub(super) fn forget_chains(&mut self, may_have_changed: impl Fn(&str) -> bool) {
        let refused = &self.refused;
        self.chains
            .retain(|user_id, _| refused.contains_key(user_id) || !may_have_changed(user_id));
    }

    /// Leaves a member out, whose key must not be used.
    pub(super) fn refuse_member(&mut self, user_id: String, err: SyncError) {
        let _ = self.refused.insert(user_id, Arc::new(err));
        self.refused_now = true;
    }

    /// Leaves out the group in the state `state_hash`.
    pub(super) fn refuse_group(&mut self, state_hash: &str, refusal: KeyRefusal) {
        let _ = self.refused_groups.insert(state_hash.to_owned(), refusal);
        self.refused_now = true;
    }

    /// Leaves out a folder that is shared with a user by name.
    pub(super) fn refuse_folder(&mut self, folder_id: &str, refusal: KeyRefusal) {
        let _ = self
            .direct_folders
            .insert(folder_id.to_owned(), DirectFolder::Refused(refusal));
        self.refused_now = true;
    }

    /// Snapshot of progress counters used to detect zero-progress runs.
    pub(super) fn progress_counts(&self) -> [usize; 7] {
        [
            self.groups.len(),
            self.chains.len(),
            self.admitted.len(),
            self.refused.len(),
            self.refused_groups.len(),
            self.unreadable_groups.len(),
            self.direct_folders.len(),
        ]
    }

    /// Rejects two consecutive `OutOfRequests` runs that make zero look progress.
    pub(super) fn check_stall(
        &mut self,
        progress_before: [usize; 7],
        requests_before: usize,
        requests_after: usize,
        out_of_requests: bool,
    ) -> Result<(), SyncError> {
        let made_progress =
            self.progress_counts() != progress_before || requests_after > requests_before;
        if out_of_requests && !made_progress {
            if self.stalled_last_run {
                *self = Self::default();
                return Err(SyncError::protocol(
                    "shared organization key look reached the per-run request limit without making progress",
                ));
            }
            self.stalled_last_run = true;
        } else {
            self.stalled_last_run = false;
        }
        Ok(())
    }

    /// Ends a run, and returns whether it refused a member or a group.
    pub(super) const fn end_run(&mut self) -> bool {
        std::mem::replace(&mut self.refused_now, false)
    }

    /// Starts again after another administrator changed the organization first.
    pub(super) fn lose_race(&mut self) {
        let before = std::mem::take(self);
        if let KeyLookPhase::InProgress(mut members) = before.phase {
            members.state_hash.clear();
            self.phase = KeyLookPhase::InProgress(members);
        }
        self.lost_a_race = true;
        self.refused_now = before.refused_now;
        self.to_recite = before.to_recite;
    }
}
