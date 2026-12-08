//! Entries selected from an accepted history: each is the entry its
//! reference cites, and is in the history's index.

use super::super::history_index_leaf;
use super::super::policy::{
    PolicyChainEntryInput, as_verifier_refusal, normalize_policy_chain_entry, same_number,
};
use super::{MalformedHistory, RetainedHead};
use crate::keying::reader::{
    assert_exact_keys, read_hash_array, read_non_negative_integer, read_positive_integer,
    read_version,
};
use crate::keying::{JsValue, KeyingRefusal, KeyingResult, KeyingVerificationCode, refuse};
use crate::transparency::{
    Checkpoint, Digest, InclusionProof, MAX_INCLUSION_PATH_LEN, Refusal, RefusalCode,
    digest_from_hex, verify_inclusion,
};

/// A selection from a verified history.
#[derive(Debug, Clone, Copy)]
pub struct HistoryReferencesInput<'t, 'e> {
    /// The root of the verified history's index.
    pub index_root: Digest,
    /// The version of the verified history's current state.
    pub tree_size: f64,
    /// `{ reference, entry, proof }` for each entry selected.
    pub items: &'e [JsValue<'t>],
}

const PROOF: &str = "transparency inclusion proof";

/// `normalizeTransparencyInclusionProof`.
struct Proof {
    tree_size: f64,
    leaf_index: f64,
    audit_path: Vec<Digest>,
}

impl Proof {
    fn read(value: JsValue<'_>) -> KeyingResult<Self> {
        let record = assert_exact_keys(
            value,
            &["auditPath", "leafIndex", "treeSize", "version"],
            PROOF,
        )?;
        read_version(record, PROOF)?;
        let tree_size = read_positive_integer(record, "treeSize", PROOF)?;
        let leaf_index = read_non_negative_integer(record, "leafIndex", PROOF)?;
        let audit_path = read_hash_array(
            record.get("auditPath"),
            "transparency inclusion proof.auditPath",
        )?;
        Ok(Self {
            tree_size,
            leaf_index,
            audit_path: audit_path.into_iter().filter_map(digest_from_hex).collect(),
        })
    }
}

/// `number` as a `u64`, if it is an integer from zero to below `2^64`: what
/// `wireSize` of `@tearleads/crypto` lets cross. No number is cast.
pub(super) fn wire_size(number: f64) -> Option<u64> {
    if number.is_nan() || number < 0.0 || number.fract() != 0.0 {
        return None;
    }
    if number == 0.0 {
        return Some(0);
    }
    let bits = number.to_bits();
    let exponent = u32::try_from((bits >> 52) & 0x7ff).ok()?;
    let mantissa = (bits & ((1 << 52) - 1)) | (1 << 52);
    // The number is its mantissa times two to the exponent less 1075.
    match exponent.checked_sub(1075) {
        Some(left) => (left <= 11).then(|| mantissa << left),
        None => mantissa.checked_shr(1075 - exponent),
    }
}

fn require_wire_size(number: f64) -> KeyingResult<u64> {
    wire_size(number).map_or_else(
        || {
            refuse(
                KeyingVerificationCode::InvalidShape,
                "transparency tree size or leaf index exceeds 64 bits",
            )
        },
        Ok,
    )
}

/// A transparency refusal as the `KeyingVerificationError` it is thrown as.
fn transparency_refusal(refusal: Refusal) -> KeyingRefusal {
    let code = match refusal.code {
        RefusalCode::Equivocation => KeyingVerificationCode::Equivocation,
        RefusalCode::HashMismatch => KeyingVerificationCode::HashMismatch,
        RefusalCode::InvalidShape => KeyingVerificationCode::InvalidShape,
        RefusalCode::MissingDependency => KeyingVerificationCode::MissingDependency,
        RefusalCode::ObjectMismatch => KeyingVerificationCode::ObjectMismatch,
        RefusalCode::Rollback => KeyingVerificationCode::Rollback,
    };
    KeyingRefusal::verification(code, refusal.message)
}

/// The verified history a selection is from.
struct History {
    root: Digest,
    tree_size: f64,
    wire_tree_size: u64,
}

/// Where the members and the grants of an entry stood as they were given.
type Places = (Vec<usize>, Vec<usize>);

fn verify_item(
    history: &History,
    item: JsValue<'_>,
) -> Result<KeyingResult<Places>, MalformedHistory> {
    let malformed = MalformedHistory("an item must hold a reference, an entry, and a proof");
    let item = item.as_record().ok_or(malformed)?;
    let reference = RetainedHead::read(item.get("reference")).ok_or(malformed)?;
    let given = item.get("entry");
    let check = || {
        let input = PolicyChainEntryInput::of(given)?;
        let entry = normalize_policy_chain_entry(input)?;
        let proof = Proof::read(item.get("proof"))?;
        let version = entry.state.version;
        if !reference.is(&entry)
            || version > history.tree_size
            || !same_number(proof.leaf_index, version - 1.0)
        {
            return refuse(
                KeyingVerificationCode::ObjectMismatch,
                "principal history proof reference mismatch",
            );
        }
        let leaf = history_index_leaf(input.state)?;
        let tree_size = require_wire_size(proof.tree_size)?;
        let leaf_index = require_wire_size(proof.leaf_index)?;
        // A longer path is refused as having extra nodes whatever they are.
        let audit_path = proof
            .audit_path
            .get(..MAX_INCLUSION_PATH_LEN + 1)
            .unwrap_or(&proof.audit_path);
        verify_inclusion(
            &leaf,
            &Checkpoint {
                log_id: "principal-history",
                tree_size: history.wire_tree_size,
                root_hash: history.root,
            },
            &InclusionProof {
                tree_size,
                leaf_index,
                audit_path,
            },
        )
        .map_err(transparency_refusal)?;
        Ok((entry.projection_order, entry.grant_order))
    };
    Ok(check().map_err(as_verifier_refusal))
}

/// `verifyPrincipalPolicyHistoryReferences` for the items of a selection, in
/// order: each entry is the one its reference cites, and its leaf is in the
/// index the verified history's root commits to. No signature is replayed:
/// the leaf commits to the signature the history accepted.
///
/// Answers where the members and the grants of each entry stand once
/// normalized.
///
/// # Errors
///
/// [`MalformedHistory`] for a history or an item that is not what the
/// verifier holds. Otherwise, for the first item it applies to and in the
/// TypeScript's order: the refusal of the entry's normalizer; of the
/// proof's; `object_mismatch` for an entry that is not its reference's, is
/// past the history, or is not the leaf its proof is of; and the refusal of
/// the inclusion proof.
pub fn verify_history_references(
    input: &HistoryReferencesInput<'_, '_>,
) -> Result<KeyingResult<Vec<Places>>, MalformedHistory> {
    let history = History {
        root: input.index_root,
        tree_size: input.tree_size,
        wire_tree_size: wire_size(input.tree_size)
            .ok_or(MalformedHistory("treeSize must be a history's version"))?,
    };
    let mut places = Vec::with_capacity(input.items.len());
    for item in input.items {
        match verify_item(&history, *item)? {
            Ok(order) => places.push(order),
            Err(refusal) => return Ok(Err(refusal)),
        }
    }
    Ok(Ok(places))
}

#[cfg(test)]
mod tests {
    use super::wire_size;

    #[test]
    fn a_wire_size_is_an_integer_below_two_to_the_sixty_fourth() {
        let two_to_the_53 = 9_007_199_254_740_992.0_f64;
        for (number, wire) in [
            (0.0, Some(0)),
            (-0.0, Some(0)),
            (1.0, Some(1)),
            (5.0, Some(5)),
            (4_294_967_296.0, Some(1 << 32)),
            (two_to_the_53 - 1.0, Some((1 << 53) - 1)),
            (two_to_the_53, Some(1 << 53)),
            (two_to_the_53 * 1024.0, Some(1 << 63)),
            (two_to_the_53 * 2047.0, Some(2047 << 53)),
            (two_to_the_53 * 2048.0, None),
            (f64::MAX, None),
            (f64::INFINITY, None),
            (f64::NAN, None),
            (-1.0, None),
            (0.5, None),
            (1.5, None),
            (f64::MIN_POSITIVE, None),
        ] {
            assert_eq!(wire_size(number), wire, "{number}");
        }
    }
}
