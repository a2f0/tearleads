//! People whom this device does not know yet, and whose signatures it needs to verify a
//! folder or a document.
//!
//! The server says who signed it and answers for their identity, so it can make up both.
//! They stay in memory until it has turned out to be valid, and only those whose keys
//! that took are stored.

use std::borrow::Cow;

use super::named_identity::UnstoredIdentity;
use super::step_http::{StepPorts, StepRuntimeDeps};
use super::{SyncError, WriterKeyMap};

#[derive(Default)]
pub(super) struct HeldPeople(Vec<UnstoredIdentity>);

impl HeldPeople {
    pub(super) const fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    pub(super) fn add(&mut self, person: UnstoredIdentity) {
        self.0.push(person);
    }

    /// The keys in `known` and those of everyone here.
    pub(super) fn signers<'k>(&self, known: &'k WriterKeyMap) -> Cow<'k, WriterKeyMap> {
        if self.is_empty() {
            return Cow::Borrowed(known);
        }
        Cow::Owned(self.signers_without(known, None))
    }

    fn signers_without(&self, known: &WriterKeyMap, left_out: Option<&str>) -> WriterKeyMap {
        let mut signers = known.clone();
        for person in &self.0 {
            if left_out != Some(person.user_id()) {
                signers.extend(person.signers.clone());
            }
        }
        signers
    }

    /// Keeps only those without whose keys `verify` fails. With all of them it succeeds.
    pub(super) fn keep_needed(
        &mut self,
        known: &WriterKeyMap,
        verify: impl Fn(&WriterKeyMap) -> Result<(), SyncError>,
    ) {
        let is_needed = |person: &UnstoredIdentity| {
            verify(&self.signers_without(known, Some(person.user_id()))).is_err()
        };
        let mut needed = Vec::from_iter(self.0.iter().map(is_needed)).into_iter();
        self.0.retain(|_| needed.next().unwrap_or_default());
    }

    /// Stores everyone here.
    ///
    /// # Errors
    /// Returns [`SyncError`] if this device has stored another identity meanwhile.
    pub(super) fn store<P: StepPorts>(
        self,
        deps: &mut StepRuntimeDeps<'_, P>,
    ) -> Result<(), SyncError> {
        self.0.iter().try_for_each(|person| person.store(deps))
    }

    /// Stores those of `user_ids` who are here.
    ///
    /// # Errors
    /// As for [`Self::store`].
    pub(super) fn store_those<P: StepPorts>(
        &mut self,
        user_ids: &[String],
        deps: &mut StepRuntimeDeps<'_, P>,
    ) -> Result<(), SyncError> {
        let is_one = |person: &UnstoredIdentity| user_ids.iter().any(|id| id == person.user_id());
        let (those, rest) = std::mem::take(&mut self.0).into_iter().partition(is_one);
        self.0 = rest;
        Self(those).store(deps)
    }
}
