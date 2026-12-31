//! People whom this device does not know yet, and whose signatures it needs to verify a
//! folder or a document.
//!
//! The server says who signed it and answers for their identity, so it can make up both.
//! They stay in memory until it has turned out to be valid, and only those whose keys
//! that took are stored.

use std::borrow::Cow;

use tearleads_client::ports::StoragePort;
use tearleads_core::canonical::{StringMap, StringSet};

use crate::sync::held_placements::VerifiedDocumentHeadRef;
use crate::sync::runner::executor::{DefaultSyncLaneExecutor, scoped_user_key};
use crate::sync::runner::executor_chains::TrustedUserChainHistory;
use crate::sync::steps::step_http::{StepPorts, StepRuntimeDeps};
use crate::sync::transport::remote_reset::run_sync_savepoint;
use crate::sync::trust::named_identity::UnstoredIdentity;
use crate::sync::trust::vouched_users::VouchedUsers;
use crate::sync::{SyncError, WriterKeyMap};

#[derive(Default)]
pub(in crate::sync) struct HeldPeople(Vec<UnstoredIdentity>);

impl HeldPeople {
    pub(in crate::sync) const fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    pub(in crate::sync) fn iter(&self) -> impl Iterator<Item = &UnstoredIdentity> {
        self.0.iter()
    }

    pub(in crate::sync) fn contains_in(
        &self,
        organization_id: Option<&str>,
        user_id: &str,
    ) -> bool {
        self.0
            .iter()
            .any(|person| person.user_id() == user_id && person.belongs_to(organization_id))
    }

    pub(in crate::sync) fn get_in(
        &self,
        organization_id: Option<&str>,
        user_id: &str,
    ) -> Option<&UnstoredIdentity> {
        self.0
            .iter()
            .find(|person| person.user_id() == user_id && person.belongs_to(organization_id))
    }

    pub(in crate::sync) fn of(person: UnstoredIdentity) -> Self {
        Self(vec![person])
    }

    pub(in crate::sync) fn add(&mut self, person: UnstoredIdentity) {
        self.0.push(person);
    }

    pub(in crate::sync) fn extend(&mut self, other: Self) {
        for person in other.0 {
            let duplicate = self.0.iter().any(|existing| {
                existing.organization_id() == person.organization_id()
                    && existing.user_id() == person.user_id()
            });
            if !duplicate {
                self.0.push(person);
            }
        }
    }

    pub(in crate::sync) fn retain_scoped_users(&mut self, keep: &StringSet) {
        self.0.retain(|person| {
            keep.contains(&scoped_user_key(person.organization_id(), person.user_id()))
        });
    }

    /// Keeps only people corroborated by `document`'s verified folders and group
    /// policies. Unvouched `PeerClaim` candidates are dropped so untrusted claim
    /// metadata can neither abort sync with `HashMismatch` nor bypass corroboration.
    #[inline(never)]
    pub(in crate::sync) fn retain_vouched_for_document(
        &mut self,
        document: VerifiedDocumentHeadRef<'_>,
        organization_id: &str,
        groups: &StringMap<crate::sync::mutations::GroupPrincipalPolicyRef>,
    ) {
        self.0.retain(|person| {
            if !person.belongs_to(Some(organization_id)) {
                return false;
            }
            let named = crate::sync::mutations::projection_signers::named_in_verified_document(
                document.as_projection(),
                organization_id,
                person.user_id(),
                groups,
            );
            !named.is_empty() && named.into_iter().all(|it| person.matches(it))
        });
    }

    /// The keys in `known` and those of everyone here scoped to `organization_id`.
    pub(in crate::sync) fn signers_for_org<'k>(
        &self,
        organization_id: Option<&str>,
        known: &'k WriterKeyMap,
    ) -> Cow<'k, WriterKeyMap> {
        if self.is_empty() {
            return Cow::Borrowed(known);
        }
        let mut signers = known.clone();
        for person in self.0.iter().filter(|p| p.belongs_to(organization_id)) {
            signers.extend(person.signers.clone());
        }
        Cow::Owned(signers)
    }

    /// The signers in `exec` for `organization_id` plus any staged here for that org.
    pub(in crate::sync) fn effective_signers_for_org<'a>(
        &self,
        exec: &'a DefaultSyncLaneExecutor,
        organization_id: Option<&str>,
    ) -> Cow<'a, WriterKeyMap> {
        let base = exec.signers_for_org(organization_id);
        if self.is_empty() {
            return base;
        }
        let mut signers = base.into_owned();
        for person in self.0.iter().filter(|p| p.belongs_to(organization_id)) {
            signers.extend(person.signers.clone());
        }
        Cow::Owned(signers)
    }

    /// The device chains in `known` and those of everyone here scoped to `organization_id`.
    pub(in crate::sync) fn histories_for_org<'h>(
        &self,
        organization_id: Option<&str>,
        known: &'h StringMap<TrustedUserChainHistory>,
    ) -> Cow<'h, StringMap<TrustedUserChainHistory>> {
        if self.is_empty() {
            return Cow::Borrowed(known);
        }
        let mut histories = known.clone();
        for person in self.0.iter().filter(|p| p.belongs_to(organization_id)) {
            histories.extend(person.histories.clone());
        }
        Cow::Owned(histories)
    }

    /// Stores those whom `vouched` names, inside a transaction of the caller. The others are
    /// forgotten.
    ///
    /// # Errors
    /// Returns [`SyncError`] if this device has stored another identity meanwhile.
    pub(in crate::sync) fn store_in<S: StoragePort + ?Sized>(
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
    pub(in crate::sync) fn store_vouched<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        vouched: &VouchedUsers,
    ) -> Result<(), SyncError> {
        let is_one = |person: &UnstoredIdentity| {
            vouched.contains_in(person.organization_id(), person.user_id())
        };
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
pub(in crate::sync) struct StoredPeople(Vec<UnstoredIdentity>);

impl StoredPeople {
    /// Hands them to the executor, once the transaction has ended.
    ///
    /// # Errors
    /// Returns [`SyncError`] if the executor has read other devices of somebody.
    pub(in crate::sync) fn register(
        &self,
        exec: &mut DefaultSyncLaneExecutor,
    ) -> Result<(), SyncError> {
        self.0.iter().try_for_each(|person| person.register(exec))
    }
}

#[cfg(test)]
#[path = "held_people_tests.rs"]
mod tests;
