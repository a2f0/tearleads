//! A whole policy bundle held to a verified history: each state of it is of
//! the history's principal and in its place, and the states' index is the
//! history's.

use super::super::history_index_leaf;
use super::super::policy::{
    PolicyChainEntryInput, PolicyChainPrincipal, as_verifier_refusal, normalize_policy_chain_entry,
    same_number,
};
use super::index::HistoryIndex;
use crate::keying::{JsValue, KeyingResult, KeyingVerificationCode, refuse};
use crate::transparency::Digest;

/// One run of a bundle's entries, oldest first, and the index before them.
#[derive(Debug, Clone)]
pub struct BundleHistoryInput<'t, 'e> {
    /// The principal the verified history is of.
    pub principal: PolicyChainPrincipal<'t>,
    /// The version the run's first entry must have.
    pub first_version: f64,
    /// The run's entries.
    pub entries: &'e [JsValue<'t>],
    /// The index of the entries before the run.
    pub index: HistoryIndex,
    /// The verified history's index root, for a bundle's last run.
    pub expected_root: Option<Digest>,
}

/// Where the members and the grants of an entry stood as they were given.
type Places = (Vec<usize>, Vec<usize>);

/// `verifyPrincipalPolicyBundleAgainstHistory` behind its current state:
/// the entries of one run, and the index with them appended.
///
/// # Errors
///
/// For the first entry it applies to: the refusal of the entry's normalizer,
/// or `object_mismatch` for an entry of another principal or out of its
/// place. Then, for a last run, `hash_mismatch` if the index root over
/// every entry is not the verified history's. An error that is no
/// `KeyingVerificationError` is `invalid_shape` with its message.
pub fn verify_bundle_history(
    input: &BundleHistoryInput<'_, '_>,
) -> KeyingResult<(Vec<Places>, HistoryIndex)> {
    let mut index = input.index.clone();
    let mut places = Vec::with_capacity(input.entries.len());
    let mut version = input.first_version;
    for given in input.entries {
        let given = PolicyChainEntryInput::of(*given).map_err(as_verifier_refusal)?;
        let entry = normalize_policy_chain_entry(given).map_err(as_verifier_refusal)?;
        let state = &entry.state;
        if !same_number(state.version, version)
            || Some(state.principal_type) != input.principal.principal_type
            || Some(state.principal_id) != input.principal.principal_id
        {
            return refuse(
                KeyingVerificationCode::ObjectMismatch,
                "principal bundle history scope or order differs",
            );
        }
        index.append(history_index_leaf(given.state).map_err(as_verifier_refusal)?);
        places.push((entry.projection_order, entry.grant_order));
        version += 1.0;
    }
    if let Some(expected) = input.expected_root
        && index.root() != Some(expected)
    {
        return refuse(
            KeyingVerificationCode::HashMismatch,
            "principal bundle history differs from verified history",
        );
    }
    Ok((places, index))
}
