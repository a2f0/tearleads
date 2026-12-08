//! The index of a principal's history: a Merkle tree over the leaves of the
//! states accepted, kept as its frontier, the root of each complete subtree
//! on the tree's right edge.

use super::MalformedHistory;
use crate::keying::JsValue;
use crate::transparency::{Digest, digest_from_hex, node_hash};

/// The most levels a frontier has: one for each bit of a safe integer.
const MAX_FRONTIER_LEVELS: usize = 53;

/// An interior node of the index: content-addressed proof material.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HistoryIndexNode {
    /// The node's hash: the hash of its two children.
    pub hash: Digest,
    /// Its left child.
    pub left: Digest,
    /// Its right child.
    pub right: Digest,
}

/// The index as a history verifier carries it, and the nodes made since.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct HistoryIndex {
    frontier: Vec<Option<Digest>>,
    nodes: Vec<HistoryIndexNode>,
}

impl HistoryIndex {
    /// The index whose frontier is `frontier`: an array with a hash or
    /// `null` at each level.
    ///
    /// # Errors
    ///
    /// [`MalformedHistory`] for a value that is no frontier.
    pub fn resume(frontier: JsValue<'_>) -> Result<Self, MalformedHistory> {
        let malformed = MalformedHistory("indexFrontier must hold a hash or null at each level");
        let levels = frontier.as_array().ok_or(malformed)?;
        if levels.len() > MAX_FRONTIER_LEVELS {
            return Err(malformed);
        }
        let frontier = levels
            .iter()
            .map(|level| {
                if level.is_null() {
                    return Ok(None);
                }
                level
                    .well_formed_str()
                    .and_then(digest_from_hex)
                    .map(Some)
                    .ok_or(malformed)
            })
            .collect::<Result<_, _>>()?;
        Ok(Self {
            frontier,
            nodes: Vec::new(),
        })
    }

    /// The index whose frontier is `frontier`, lowest level first.
    #[must_use]
    pub const fn of(frontier: Vec<Option<Digest>>) -> Self {
        Self {
            frontier,
            nodes: Vec::new(),
        }
    }

    /// The frontier: the root of the complete subtree at each level, lowest
    /// first, or `None` for a level with none.
    #[must_use]
    pub fn frontier(&self) -> &[Option<Digest>] {
        &self.frontier
    }

    /// The nodes made since the index was resumed, each once, in the order
    /// they were first made.
    #[must_use]
    pub fn nodes(&self) -> &[HistoryIndexNode] {
        &self.nodes
    }

    fn join(&mut self, left: Digest, right: Digest) -> Digest {
        let hash = node_hash(&left, &right);
        if !self.nodes.iter().any(|node| node.hash == hash) {
            self.nodes.push(HistoryIndexNode { hash, left, right });
        }
        hash
    }

    /// `appendPrincipalHistoryIndex` for one state: adds `leaf` at the
    /// tree's right edge, joining each complete subtree it completes.
    pub fn append(&mut self, leaf: Digest) {
        let mut carry = leaf;
        let mut height = 0;
        loop {
            let level = self.frontier.get_mut(height).map(Option::take);
            match level {
                Some(Some(left)) => {
                    carry = self.join(left, carry);
                    height += 1;
                }
                Some(None) => {
                    if let Some(level) = self.frontier.get_mut(height) {
                        *level = Some(carry);
                    }
                    return;
                }
                None => {
                    self.frontier.push(Some(carry));
                    return;
                }
            }
        }
    }

    /// `principalHistoryIndexRoot`: the root over every leaf, or `None` for
    /// an index with none. The nodes that lead to it are among
    /// [`nodes`](Self::nodes) after.
    pub fn root(&mut self) -> Option<Digest> {
        let mut root = None;
        for subtree in self.frontier.clone().into_iter().flatten() {
            root = Some(match root {
                None => subtree,
                Some(right) => self.join(subtree, right),
            });
        }
        root
    }
}
