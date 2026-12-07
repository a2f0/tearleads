//! What the history port answers where its vectors cannot say: the index it
//! keeps, and the sizes a proof may name.

use super::super::index::HistoryIndex;
use crate::hash::sha256_bytes;
use crate::transparency::{Digest, merkle_root};

fn leaves(count: u8) -> Vec<Digest> {
    (0..count).map(|leaf| sha256_bytes(&[leaf])).collect()
}

fn index_of(leaves: &[Digest]) -> HistoryIndex {
    let mut index = HistoryIndex::default();
    for leaf in leaves {
        index.append(*leaf);
    }
    index
}

#[test]
fn the_index_root_is_the_merkle_root_of_its_leaves() {
    assert_eq!(HistoryIndex::default().root(), None);
    for count in 1..=33 {
        let leaves = leaves(count);
        let mut index = index_of(&leaves);
        assert_eq!(index.root(), Some(merkle_root(&leaves)), "{count} leaves");
        // A level holds a subtree where the count has a bit.
        let levels: Vec<bool> = index.frontier().iter().map(Option::is_some).collect();
        let bits: Vec<bool> = (0..levels.len())
            .map(|level| count >> level & 1 == 1)
            .collect();
        assert_eq!(levels, bits, "{count} leaves");
    }
}

#[test]
fn an_index_resumed_from_its_frontier_goes_on_as_one_never_stopped() {
    let leaves = leaves(21);
    for stop in 0..leaves.len() {
        let (before, after) = leaves.split_at(stop);
        let mut resumed = HistoryIndex::of(index_of(before).frontier().to_vec());
        for leaf in after {
            resumed.append(*leaf);
        }
        let mut whole = index_of(&leaves);
        assert_eq!(resumed.frontier(), whole.frontier());
        assert_eq!(resumed.root(), whole.root());
    }
}

#[test]
fn the_index_names_each_node_it_makes_once() {
    // Two leaves alike under two more alike: the two nodes over them are one.
    let leaf = sha256_bytes(b"leaf");
    let mut index = index_of(&[leaf, leaf, leaf, leaf]);
    assert_eq!(index.nodes().len(), 2);
    let root = index.root().unwrap();
    // The root of a full tree is the node its last append made.
    assert_eq!(index.nodes().len(), 2);
    assert_eq!(index.nodes().last().unwrap().hash, root);
    // Three leaves: the root joins the pair with the third.
    let mut index = index_of(&leaves(3));
    assert_eq!(index.nodes().len(), 1);
    let root = index.root().unwrap();
    let nodes = index.nodes();
    assert_eq!(nodes.len(), 2);
    assert_eq!((nodes[1].hash, nodes[1].left), (root, nodes[0].hash));
}
