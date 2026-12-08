//! The proof that one state is in a history's index, read from a store of
//! the index's nodes.
//!
//! The store is its caller's and is read through a callback there, so the
//! walk is in two steps. The core first says which way the walk goes at each
//! level ([`IndexProofStep::Path`]); the caller reads a node a level, each
//! by the hash the node above it names; and the core then checks every node
//! in order, as the TypeScript checked each as it read it.

use super::super::state::positive_safe_integer;
use super::MalformedHistory;
use super::references::wire_size;
use crate::encode_lower_hex;
use crate::keying::reader::{Field, hash_value};
use crate::keying::{JsValue, KeyingResult, KeyingVerificationCode, refuse};
use crate::transparency::{Digest, digest_from_hex, largest_power_of_two_less_than, node_hash};

/// What `resolvePrincipalHistoryIndexProof` is given, and the nodes read.
#[derive(Debug, Clone, Copy)]
pub struct IndexProofInput<'t, 'e> {
    /// The index's root.
    pub root_hash: JsValue<'t>,
    /// How many states the index is of.
    pub tree_size: JsValue<'t>,
    /// The version of the state the proof is for.
    pub version: JsValue<'t>,
    /// What the store answered at each level walked, from the root down:
    /// a node, or a value that is none. `None` before any is read.
    pub nodes: Option<&'e [JsValue<'t>]>,
}

/// Where a walk stands.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum IndexProofStep {
    /// The way down from the root: at each level, whether the state is
    /// under the node's right child.
    Path(Vec<bool>),
    /// The state's leaf, and the siblings on the way up to the root.
    Proof {
        /// The leaf's hash.
        leaf: Digest,
        /// The audit path, from the leaf's sibling up.
        audit_path: Vec<Digest>,
    },
}

const NODE: &str = "principal history index node";

fn digest(hex: &str) -> Result<Digest, MalformedHistory> {
    digest_from_hex(hex).ok_or(MalformedHistory("a hash is 64 lowercase hex digits"))
}

/// The walk from a tree's root to the leaf at `position`: whether it goes
/// right at each level.
fn path(mut size: u64, mut position: u64) -> Vec<bool> {
    let mut right = Vec::new();
    while size > 1 {
        let split = largest_power_of_two_less_than(size);
        let goes_right = position >= split;
        if goes_right {
            position = position.saturating_sub(split);
            size = size.saturating_sub(split);
        } else {
            size = split;
        }
        right.push(goes_right);
    }
    right
}

/// `resolvePrincipalHistoryIndexProof`, a step at a time.
///
/// # Errors
///
/// [`MalformedHistory`] for nodes that are not one for each level the walk
/// reached. Otherwise, in the TypeScript's order: `invalid_shape` for a
/// version outside the tree; the refusal of a root that is no hash; and, for
/// the first level it applies to, `missing_dependency` for a node the store
/// does not hold under the hash asked, the refusal of a child that is no
/// hash, or `hash_mismatch` for children that do not hash to their node.
pub fn resolve_history_index_proof(
    input: &IndexProofInput<'_, '_>,
) -> Result<KeyingResult<IndexProofStep>, MalformedHistory> {
    let sizes = positive_safe_integer(input.tree_size)
        .zip(positive_safe_integer(input.version))
        .filter(|(tree_size, version)| version <= tree_size)
        .and_then(|(tree_size, version)| wire_size(tree_size).zip(wire_size(version - 1.0)));
    let Some((tree_size, position)) = sizes else {
        return Ok(refuse(
            KeyingVerificationCode::InvalidShape,
            "principal history proof version is out of range",
        ));
    };
    let root = hash_value(
        input.root_hash,
        Field {
            label: "principal history proof",
            key: "rootHash",
        },
    );
    let root = match root {
        Ok(root) => root,
        Err(refusal) => return Ok(Err(refusal)),
    };
    let path = path(tree_size, position);
    let Some(nodes) = input.nodes else {
        if path.is_empty() {
            return Ok(Ok(IndexProofStep::Proof {
                leaf: digest(root)?,
                audit_path: Vec::new(),
            }));
        }
        return Ok(Ok(IndexProofStep::Path(path)));
    };
    if nodes.len() > path.len() {
        return Err(MalformedHistory(
            "nodes holds what the store answered at each level",
        ));
    }
    let mut hash = digest(root)?;
    let mut siblings = Vec::with_capacity(path.len());
    for (level, goes_right) in path.into_iter().enumerate() {
        let node = nodes.get(level).ok_or(MalformedHistory(
            "nodes holds what the store answered at each level",
        ))?;
        let named = node
            .as_record()
            .filter(|node| node.get("hash").well_formed_str() == Some(&encode_lower_hex(&hash)));
        let Some(node) = named else {
            return Ok(refuse(
                KeyingVerificationCode::MissingDependency,
                "principal history index node is missing",
            ));
        };
        let child = |key| hash_value(node.get(key), Field { label: NODE, key });
        let (left, right) = match (child("leftHash"), child("rightHash")) {
            (Err(refusal), _) | (Ok(_), Err(refusal)) => return Ok(Err(refusal)),
            (Ok(left), Ok(right)) => (digest(left)?, digest(right)?),
        };
        if node_hash(&left, &right) != hash {
            return Ok(refuse(
                KeyingVerificationCode::HashMismatch,
                "principal history index node hash mismatch",
            ));
        }
        let (next, sibling) = if goes_right {
            (right, left)
        } else {
            (left, right)
        };
        siblings.push(sibling);
        hash = next;
    }
    siblings.reverse();
    Ok(Ok(IndexProofStep::Proof {
        leaf: hash,
        audit_path: siblings,
    }))
}
