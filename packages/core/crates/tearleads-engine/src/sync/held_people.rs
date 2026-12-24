//! People whom this device does not know yet, and whose signatures it needs to verify a
//! folder or a document.
//!
//! The server says who signed it and answers for their identity, so it can make up both.
//! They stay in memory until it has turned out to be valid, and only those whose keys
//! that took are stored.

use std::borrow::Cow;

use tearleads_client::ports::StoragePort;
use tearleads_core::canonical::{StringMap, StringSet};

use super::executor::DefaultSyncLaneExecutor;
use super::executor_chains::TrustedUserChainHistory;
use super::named_identity::UnstoredIdentity;
use super::remote_reset::run_sync_savepoint;
use super::step_http::{StepPorts, StepRuntimeDeps};
use super::vouched_users::VouchedUsers;
use super::{SyncError, WriterKeyMap};

#[derive(Default)]
pub(super) struct HeldPeople(Vec<UnstoredIdentity>);

impl HeldPeople {
    pub(super) const fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    pub(super) fn iter(&self) -> impl Iterator<Item = &UnstoredIdentity> {
        self.0.iter()
    }

    pub(super) fn contains(&self, user_id: &str) -> bool {
        self.0.iter().any(|person| person.user_id() == user_id)
    }

    pub(super) fn get(&self, user_id: &str) -> Option<&UnstoredIdentity> {
        self.0.iter().find(|person| person.user_id() == user_id)
    }

    pub(super) fn of(person: UnstoredIdentity) -> Self {
        Self(vec![person])
    }

    pub(super) fn add(&mut self, person: UnstoredIdentity) {
        self.0.push(person);
    }

    pub(super) fn extend(&mut self, other: Self) {
        for person in other.0 {
            if !self.contains(person.user_id()) {
                self.0.push(person);
            }
        }
    }

    pub(super) fn retain_users(&mut self, keep: &StringSet) {
        self.0.retain(|person| keep.contains(person.user_id()));
    }

    /// The keys in `known` and those of everyone here.
    pub(super) fn signers<'k>(&self, known: &'k WriterKeyMap) -> Cow<'k, WriterKeyMap> {
        if self.is_empty() {
            return Cow::Borrowed(known);
        }
        let mut signers = known.clone();
        for person in &self.0 {
            signers.extend(person.signers.clone());
        }
        Cow::Owned(signers)
    }

    /// The device chains in `known` and those of everyone here.
    pub(super) fn histories<'h>(
        &self,
        known: &'h StringMap<TrustedUserChainHistory>,
    ) -> Cow<'h, StringMap<TrustedUserChainHistory>> {
        if self.is_empty() {
            return Cow::Borrowed(known);
        }
        let mut histories = known.clone();
        for person in &self.0 {
            histories.extend(person.histories.clone());
        }
        Cow::Owned(histories)
    }

    /// Stores those whom `vouched` names, inside a transaction of the caller. The others are
    /// forgotten.
    ///
    /// # Errors
    /// Returns [`SyncError`] if this device has stored another identity meanwhile.
    pub(super) fn store_in<S: StoragePort + ?Sized>(
        self,
        tx: &mut S,
        vouched: &VouchedUsers,
    ) -> Result<StoredPeople, SyncError> {
        let mut stored = Vec::new();
        for person in self.0 {
            if person.store_in(tx, vouched)? {
                stored.push(person);
            }
        }
        Ok(StoredPeople(stored))
    }

    /// Stores those whom `vouched` names and hands them to the executor. The others stay here.
    ///
    /// # Errors
    /// As for [`Self::store_in`] and [`StoredPeople::register`].
    pub(super) fn store_vouched<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        vouched: &VouchedUsers,
    ) -> Result<(), SyncError> {
        let is_one = |person: &UnstoredIdentity| vouched.contains(person.user_id());
        let (those, rest): (Vec<_>, _) = std::mem::take(&mut self.0).into_iter().partition(is_one);
        self.0 = rest;
        if those.is_empty() {
            return Ok(());
        }
        let stored = run_sync_savepoint(deps.storage, "store_identity", |tx| {
            Self(those).store_in(tx, vouched)
        })?;
        deps.exec.note_trust_commit();
        stored.register(deps.exec)
    }
}

/// People whom this device has stored, and whom the executor has yet to learn of.
#[derive(Default)]
#[must_use]
pub(super) struct StoredPeople(Vec<UnstoredIdentity>);

impl StoredPeople {
    /// Hands them to the executor, once the transaction has ended.
    ///
    /// # Errors
    /// Returns [`SyncError`] if the executor has read other devices of somebody.
    pub(super) fn register(&self, exec: &mut DefaultSyncLaneExecutor) -> Result<(), SyncError> {
        self.0.iter().try_for_each(|person| person.register(exec))
    }
}

#[cfg(test)]
#[path = "held_people_tests.rs"]
mod tests;
