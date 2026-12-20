//! What a look at an organization's member keys already read. One run sends a
//! limited number of requests, so the look at a large organization takes several.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use super::roster_vouching_session::RosterVouching;
use super::shared_org_rotation_refusals::KeyRefusal;
use crate::sync::SyncError;
use crate::sync::device_chain::SyncedUserDeviceChain;

/// How long a chain counts as just read. A look that is resumed later reads it
/// again, because the member may have removed a device since.
const CHAIN_IS_FRESH_FOR_MS: u64 = 10 * 60 * 1000;

/// A member's device chain, verified against the pinned root keys.
#[derive(Debug)]
pub(super) struct ReadMemberChain {
    pub(super) root_signing_public_key: Vec<u8>,
    pub(super) synced: SyncedUserDeviceChain,
    pub(super) read_at_ms: u64,
}

/// The key epoch of a member that a group's key is wrapped for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct WrappedMember {
    pub(super) user_id: String,
    pub(super) user_key_epoch: u64,
}

/// The state of the `Members` group that a look belongs to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct LookedAtMembers {
    pub(super) organization_id: String,
    pub(super) state_hash: String,
}

/// A look that has not finished. The session's executor holds it, so it ends
/// with the session.
#[derive(Debug, Clone, Default)]
pub struct UnfinishedKeyLook {
    members: Option<LookedAtMembers>,
    /// The state that the chains of a finished look belong to.
    finished_at: Option<LookedAtMembers>,
    /// The wraps of each group state, by its hash.
    pub(super) groups: BTreeMap<String, Arc<[WrappedMember]>>,
    chains: BTreeMap<String, Arc<ReadMemberChain>>,
    /// Members whom a verified administrator vouches for, besides the pinned ones.
    pub(super) admitted: BTreeSet<String>,
    /// Members whose key must not be used, and why.
    pub(super) refused: BTreeMap<String, Arc<SyncError>>,
    /// Groups that could not be read or rotated, by the hash of their state. They
    /// are left out until the next look.
    pub(super) refused_groups: BTreeMap<String, KeyRefusal>,
    /// Those of them whose policy could not be read, by the same hash.
    pub(super) unreadable_groups: BTreeSet<String>,
    pub(super) vouching: Option<RosterVouching>,
    /// Another administrator committed first, and the look started again.
    pub(super) lost_a_race: bool,
}

impl UnfinishedKeyLook {
    /// Goes on with the look if the `Members` group has not changed since.
    pub(super) fn resume(&mut self, members: &LookedAtMembers, now_ms: u64) {
        if self.members.as_ref() != Some(members) {
            let before = std::mem::take(self);
            self.members = Some(members.clone());
            if before.is_at(&members.organization_id) {
                self.lost_a_race = before.lost_a_race;
                self.refused_groups = before.refused_groups;
                self.unreadable_groups = before.unreadable_groups;
            } else if before.finished_at.as_ref() == Some(members) {
                self.chains = before.chains;
            }
        }
        self.chains
            .retain(|_, chain| now_ms.saturating_sub(chain.read_at_ms) < CHAIN_IS_FRESH_FOR_MS);
    }

    /// Ends the look. If it left a refused group, the next one can follow at once.
    /// It reads the refused members again, and the others after ten minutes.
    pub(super) fn finish(&mut self, left_a_refusal: bool) {
        let mut before = std::mem::take(self);
        if left_a_refusal {
            before
                .chains
                .retain(|user_id, _| !before.refused.contains_key(user_id));
            self.chains = before.chains;
            self.finished_at = before.members;
        }
    }

    /// Whether this is a look at `organization_id`.
    pub(super) fn is_at(&self, organization_id: &str) -> bool {
        self.members
            .as_ref()
            .is_some_and(|members| members.organization_id == organization_id)
    }

    pub(super) const fn members(&self) -> Option<&LookedAtMembers> {
        self.members.as_ref()
    }

    pub(super) fn chain_of(&self, user_id: &str) -> Option<&Arc<ReadMemberChain>> {
        self.chains.get(user_id)
    }

    /// The chains that were read, without those of refused members.
    pub(super) fn usable_chains(&self) -> impl Iterator<Item = (&str, &ReadMemberChain)> {
        self.chains
            .iter()
            .filter(|(user_id, _)| !self.refused.contains_key(*user_id))
            .map(|(user_id, chain)| (user_id.as_str(), chain.as_ref()))
    }

    pub(super) fn keep(&mut self, user_id: &str, chain: ReadMemberChain) {
        let _ = self.chains.insert(user_id.to_owned(), Arc::new(chain));
    }

    /// Starts again after another administrator changed the organization first.
    pub(super) fn lose_race(&mut self) {
        let members = self.members.take().map(|members| LookedAtMembers {
            state_hash: String::new(),
            ..members
        });
        *self = Self {
            members,
            lost_a_race: true,
            ..Self::default()
        };
    }
}
