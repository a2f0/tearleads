//! Principal policy history: a principal's chain of states verified a page
//! at a time, the index over the states accepted, and the entries selected
//! from an accepted history by a proof against that index.
//!
//! The history verifier is an object of `@tearleads/crypto`, and its state
//! stays there. What it has accepted crosses with each page
//! ([`HistoryPageInput`]), and what a page adds comes back
//! ([`HistoryPageAccepted`]). The verifier publishes it once every signature
//! of the page holds.

mod index;
mod page;
mod references;

pub use self::index::{HistoryIndex, HistoryIndexNode};
pub use self::page::{
    HistoryPageAccepted, HistoryPageFailure, HistoryPageInput, HistoryPageRefusal,
    HistoryPageStage, HistoryPageWalk, verify_history_page,
};
pub use self::references::{HistoryReferencesInput, verify_history_references};
use super::policy::{PolicyChainEntry, same_number};
use crate::keying::JsValue;

/// A request a history verifier could not have made: evidence of its own
/// that is not what it holds.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MalformedHistory(pub &'static str);

/// A head the verifier retains, or its checkpoint: fields it normalized.
pub(super) struct Retained<'t> {
    principal_type: Option<&'t str>,
    principal_id: Option<&'t str>,
    version: Option<f64>,
    key_epoch: Option<f64>,
    pub(super) state_hash: Option<&'t str>,
    key_fingerprint: Option<&'t str>,
}

impl<'t> Retained<'t> {
    pub(super) fn read(value: JsValue<'t>) -> Option<Self> {
        let record = value.as_record()?;
        let text = |field| record.get(field).well_formed_str();
        let number = |field| record.get(field).as_number();
        Some(Self {
            principal_type: text("principalType"),
            principal_id: text("principalId"),
            version: number("version"),
            key_epoch: number("keyEpoch"),
            state_hash: text("stateHash"),
            key_fingerprint: text("keyFingerprint"),
        })
    }

    pub(super) fn is_at(&self, entry: &PolicyChainEntry<'_>) -> bool {
        self.version
            .is_some_and(|version| same_number(version, entry.state.version))
    }

    /// `principalPolicyStateMatchesReference`.
    pub(super) fn is(&self, entry: &PolicyChainEntry<'_>) -> bool {
        let state = &entry.state;
        self.is_at(entry)
            && self.principal_type == Some(state.principal_type)
            && self.principal_id == Some(state.principal_id)
            && self
                .key_epoch
                .is_some_and(|epoch| same_number(epoch, state.key_epoch))
            && self.state_hash == Some(entry.state_hash)
            && self.key_fingerprint == Some(state.key_fingerprint)
    }
}

#[cfg(test)]
mod tests;
