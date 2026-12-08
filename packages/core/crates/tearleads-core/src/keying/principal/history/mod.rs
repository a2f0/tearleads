//! Principal policy history: a principal's chain of states verified a page
//! at a time, the index over the states accepted, and the entries selected
//! from an accepted history by a proof against that index.
//!
//! The history verifier is an object of `@tearleads/crypto`, and its state
//! stays there. What it has accepted crosses with each page
//! ([`HistoryPageInput`]), and what a page adds comes back
//! ([`HistoryPageAccepted`]). The verifier publishes it once every signature
//! of the page holds.

mod bundle;
mod index;
mod page;
mod proof;
mod references;

pub use self::bundle::{BundleHistoryInput, verify_bundle_history};
pub use self::index::{HistoryIndex, HistoryIndexNode};
pub use self::page::{
    HistoryPageAccepted, HistoryPageFailure, HistoryPageInput, HistoryPageRefusal,
    HistoryPageStage, HistoryPageWalk, verify_history_page,
};
pub use self::proof::{IndexProofInput, IndexProofStep, resolve_history_index_proof};
pub use self::references::{HistoryReferencesInput, verify_history_references};
use super::policy::{PolicyChainEntry, same_number};
use crate::keying::JsValue;

/// A request a history verifier could not have made: evidence of its own
/// that is not what it holds.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MalformedHistory(pub &'static str);

/// A head the verifier retains, as it normalized one: every field of it.
#[derive(Debug, Clone, Copy)]
pub(super) struct RetainedHead<'t> {
    principal_type: &'t str,
    principal_id: &'t str,
    version: f64,
    key_epoch: f64,
    state_hash: &'t str,
    key_fingerprint: &'t str,
}

impl<'t> RetainedHead<'t> {
    /// The head `value` holds, or `None` for a value that is not one: the
    /// verifier's own evidence, which is never read as a head that matches
    /// nothing.
    pub(super) fn read(value: JsValue<'t>) -> Option<Self> {
        let record = value.as_record()?;
        let text = |field| record.get(field).well_formed_str();
        let number = |field| record.get(field).as_number();
        Some(Self {
            principal_type: text("principalType")?,
            principal_id: text("principalId")?,
            version: number("version")?,
            key_epoch: number("keyEpoch")?,
            state_hash: text("stateHash")?,
            key_fingerprint: text("keyFingerprint")?,
        })
    }

    pub(super) fn is_at(&self, entry: &PolicyChainEntry<'_>) -> bool {
        same_number(self.version, entry.state.version)
    }

    /// `principalPolicyStateMatchesReference`.
    pub(super) fn is(&self, entry: &PolicyChainEntry<'_>) -> bool {
        let state = &entry.state;
        self.is_at(entry)
            && self.principal_type == state.principal_type
            && self.principal_id == state.principal_id
            && same_number(self.key_epoch, state.key_epoch)
            && self.state_hash == entry.state_hash
            && self.key_fingerprint == state.key_fingerprint
    }
}

/// The verifier's local checkpoint: the version and the hash of the state
/// it has accepted.
#[derive(Debug, Clone, Copy)]
pub(super) struct RetainedCheckpoint<'t> {
    version: f64,
    state_hash: &'t str,
}

impl<'t> RetainedCheckpoint<'t> {
    /// The checkpoint `value` holds, or `None` for a value that is not one.
    pub(super) fn read(value: JsValue<'t>) -> Option<Self> {
        let record = value.as_record()?;
        Some(Self {
            version: record.get("version").as_number()?,
            state_hash: record.get("stateHash").well_formed_str()?,
        })
    }

    /// Whether `entry` is at the checkpoint's version and is another state.
    pub(super) fn conflicts_with(&self, entry: &PolicyChainEntry<'_>) -> bool {
        same_number(self.version, entry.state.version) && self.state_hash != entry.state_hash
    }
}

#[cfg(test)]
mod tests;
