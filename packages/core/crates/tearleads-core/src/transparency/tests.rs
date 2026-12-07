//! Vectors pinned from the TypeScript engine this module replaced, an
//! independent root oracle, and the generator and verifier checked against
//! each other. Refusals are in `refusal_tests`; the Lean model's vectors are
//! in `lean_vectors`.

use super::frame::{empty_tree_frame, node_frame};
use super::*;
use crate::encode_lower_hex;
use crate::hash::sha256_bytes;

/// Leaf `index` of the pinned vectors: SHA-256 of
/// `transparency-vector-leaf-<index>`.
pub(super) fn leaf(index: usize) -> Digest {
    sha256_bytes(format!("transparency-vector-leaf-{index}").as_bytes())
}

pub(super) fn leaves(count: usize) -> Vec<Digest> {
    (0..count).map(leaf).collect()
}

pub(super) fn unhex(hex: &str) -> Digest {
    digest_from_hex(hex).unwrap()
}

fn unhex_all(hexes: &[&str]) -> Vec<Digest> {
    hexes.iter().map(|hex| unhex(hex)).collect()
}

pub(super) fn checkpoint(tree_size: u64, root_hash: Digest) -> Checkpoint<'static> {
    Checkpoint {
        log_id: "keying-transparency-log",
        tree_size,
        root_hash,
    }
}

pub(super) fn size(count: usize) -> u64 {
    u64::try_from(count).unwrap()
}

// Everything below this line and above the tests was produced by the
// TypeScript engine (`transparencyTree.ts` over `computeKeyingDomainHash`)
// before it was deleted.

const LEAF_0: &str = "db46e075ced3feffc2a84da0c2336dcfc55aadec83da5cd9735b399dc22bd089";
const LEAF_1: &str = "b710113d52d218f16f07825a0490a8c88fbbbdfcfeb83b503f03db006b70bdc4";

const EMPTY_TREE_FRAME: &str =
    r#"{"domain":"tearleads.keying.transparency-empty-tree","payload":{"version":1}}"#;
const NODE_0_1_FRAME: &str = concat!(
    r#"{"domain":"tearleads.keying.transparency-node","payload":{"leftHash":""#,
    "db46e075ced3feffc2a84da0c2336dcfc55aadec83da5cd9735b399dc22bd089",
    r#"","rightHash":""#,
    "b710113d52d218f16f07825a0490a8c88fbbbdfcfeb83b503f03db006b70bdc4",
    r#"","version":1}}"#,
);

const EMPTY_TREE_HASH: &str = "726124de8f85dc8406ff9dab2c139d46e84480ec19a9be315acfe2096ac38861";
const NODE_0_1: &str = "1fd385696b9bad460f8684dc62d26d56b6faebcb363d7828389f64593c464099";
const NODE_1_0: &str = "bf42c1ce77e0e0d476b0915cb00b62dc3cacca67e86cc495a9dc3567506912f7";

/// `(size, root)`: the root over the first `size` vector leaves.
const ROOTS: &[(usize, &str)] = &[
    (
        0,
        "726124de8f85dc8406ff9dab2c139d46e84480ec19a9be315acfe2096ac38861",
    ),
    (
        1,
        "db46e075ced3feffc2a84da0c2336dcfc55aadec83da5cd9735b399dc22bd089",
    ),
    (
        2,
        "1fd385696b9bad460f8684dc62d26d56b6faebcb363d7828389f64593c464099",
    ),
    (
        3,
        "f191517df7360dacc7046f6e228a759725d3226b0453fd542a24a35c107b68dd",
    ),
    (
        4,
        "00e8d9608550ab6e6f13b2cff13efd1143a9c7af0d22d412c37c4285b5c1e8b5",
    ),
    (
        5,
        "d6916ef5cfc1975809cba533e2942aa1615d1c1082ac30cb136adb5b2d5f7e15",
    ),
    (
        6,
        "74f83db3544d4804bdb8d811294694c5c3384750a3636e7e529eb519bfe60942",
    ),
    (
        7,
        "74d7c06702c2f5776153d176b422add2988b4c0937d81591f43e5e3795e6caa1",
    ),
    (
        8,
        "43b0116343aa98e5a306dfe9cf8caa580f5cda24f342ccdceecd1db2fb96300d",
    ),
    (
        9,
        "c96e375e3ac2f5f4f1cf110e364f9653572f8e7f3a439d542ba157a51b228359",
    ),
    (
        31,
        "4761c7a6b7381e0374c24f3010099c26c97aaa4a3673122b4e80c1d71b258f54",
    ),
    (
        32,
        "a3d8bfd64a4d3e3f5ba0d038e5856f4178f0fc803551042cb71fa2a4a0349923",
    ),
    (
        33,
        "ac7a55c5d55b50cd542ba80760c5b440e30952331de100ab6ac1a8129d48860d",
    ),
    (
        64,
        "71dffed796b35918c8e190e7798cebb1a36b79ba281080ea4c82d98048bc291b",
    ),
    (
        100,
        "91f7fd7b3b72e6bad8409cd8aae0a463d8ddabf6cc3764713cfcd6f007fd97f0",
    ),
];

/// `(size, leaf index, audit path)`.
const INCLUSION_PROOFS: &[(usize, u64, &[&str])] = &[
    (1, 0, &[]),
    (
        7,
        5,
        &[
            "6015a395b32ebd1333800f435ec5d4f9e2cb66761300ffde9a0c2adb626ab03f",
            "6a2fcf6092a30cb08a7408650392723df362dbecff608d78c4816ca51665d16a",
            "00e8d9608550ab6e6f13b2cff13efd1143a9c7af0d22d412c37c4285b5c1e8b5",
        ],
    ),
    (
        100,
        63,
        &[
            "64405146897b1580ca1555c184256c2df04749a5c97a8b01917868c516c793d3",
            "2e04803d4c53cc843523742ee7a433c97aab39891ffb9813fe44a81a9f2cdda7",
            "2fc0f658437da10cd3671153fd1f35c504a0cee64aa83f4944c3bb326656bdc5",
            "0b847d310123378bab78fdd4bc902a80c02bbcb5b048941ef425e175834a770d",
            "7d7fe3a2b174cf0980d604fd31df21704890d976ba4757a00932de3e5c73f15c",
            "a3d8bfd64a4d3e3f5ba0d038e5856f4178f0fc803551042cb71fa2a4a0349923",
            "e82cd686913c4d429207fae906f600a9a08c8f452c3fbc76dbe2eda646fe87ce",
        ],
    ),
    (
        100,
        99,
        &[
            "9318de4d95488ab98823f25d0a84e6a3e59499382177d0e1a709820a9d8af043",
            "dd3c3c70b0661f8ae02508425bd69e5b612726c7e97a4413d0b5d94f3ad95127",
            "56db3801008ee96125a8a2b9924e0bf4a3e21dbef84e5906460f1400005abefb",
            "71dffed796b35918c8e190e7798cebb1a36b79ba281080ea4c82d98048bc291b",
        ],
    ),
];

/// `(previous size, size, proof nodes)`.
const CONSISTENCY_PROOFS: &[(u64, usize, &[&str])] = &[
    (0, 5, &[]),
    (
        5,
        6,
        &[
            "6015a395b32ebd1333800f435ec5d4f9e2cb66761300ffde9a0c2adb626ab03f",
            "a747573e6f0f5545b65f3475360769ce310fdcfeb4e9f248f827409991b3679f",
            "00e8d9608550ab6e6f13b2cff13efd1143a9c7af0d22d412c37c4285b5c1e8b5",
        ],
    ),
    (
        3,
        7,
        &[
            "0acf5ecef509c59d63455e8af4426c9cc7ddeff2bb96626bbe55a52fc7cc701b",
            "d876be1b39939f6568861be674d8b46bd58488c03db988bfb68dfd8ebbf3698a",
            "1fd385696b9bad460f8684dc62d26d56b6faebcb363d7828389f64593c464099",
            "8abb0abf3e772e5314a839d697f338d95c2df725ebedc5411ae26813f79ca84d",
        ],
    ),
    (
        4,
        8,
        &["b587e96357b8194a993b251ee14c1781538608e26c47ce3b7a1689e2b715e56f"],
    ),
    (
        64,
        100,
        &["e82cd686913c4d429207fae906f600a9a08c8f452c3fbc76dbe2eda646fe87ce"],
    ),
    (
        99,
        100,
        &[
            "9318de4d95488ab98823f25d0a84e6a3e59499382177d0e1a709820a9d8af043",
            "582a5544a687be0c6a92f6b5e0ac6e5441d1208dc1e32f461b7dcc14e2129d69",
            "dd3c3c70b0661f8ae02508425bd69e5b612726c7e97a4413d0b5d94f3ad95127",
            "56db3801008ee96125a8a2b9924e0bf4a3e21dbef84e5906460f1400005abefb",
            "71dffed796b35918c8e190e7798cebb1a36b79ba281080ea4c82d98048bc291b",
        ],
    ),
    (100, 100, &[]),
];

/// `(value, largest power of two below it)`, through the largest integer
/// JavaScript holds exactly.
const SPLIT_POINTS: &[(u64, u64)] = &[
    (0, 1),
    (1, 1),
    (2, 1),
    (3, 2),
    (4, 2),
    (5, 4),
    (8, 4),
    (9, 8),
    (2_147_483_648, 1_073_741_824),
    (2_147_483_649, 2_147_483_648),
    (4_503_599_627_370_496, 2_251_799_813_685_248),
    (9_007_199_254_740_991, 4_503_599_627_370_496),
];

#[test]
fn the_vector_leaves_are_the_ones_the_typescript_engine_hashed() {
    assert_eq!(encode_lower_hex(&leaf(0)), LEAF_0);
    assert_eq!(encode_lower_hex(&leaf(1)), LEAF_1);
}

#[test]
fn the_frames_are_the_canonical_json_the_typescript_engine_hashed() {
    assert_eq!(empty_tree_frame(), EMPTY_TREE_FRAME.as_bytes());
    assert_eq!(node_frame(&leaf(0), &leaf(1)), NODE_0_1_FRAME.as_bytes());
    assert_eq!(empty_tree_hash(), sha256_bytes(empty_tree_frame()));
    assert_eq!(
        node_hash(&leaf(0), &leaf(1)),
        sha256_bytes(&node_frame(&leaf(0), &leaf(1)))
    );
}

#[test]
fn the_empty_tree_and_node_hashes_match_the_typescript_engine() {
    assert_eq!(encode_lower_hex(&empty_tree_hash()), EMPTY_TREE_HASH);
    assert_eq!(encode_lower_hex(&node_hash(&leaf(0), &leaf(1))), NODE_0_1);
    // The node hash commits to which child is which.
    assert_eq!(encode_lower_hex(&node_hash(&leaf(1), &leaf(0))), NODE_1_0);
}

#[test]
fn roots_match_the_typescript_engine() {
    for &(count, root) in ROOTS {
        assert_eq!(
            encode_lower_hex(&merkle_root(&leaves(count))),
            root,
            "root over {count} leaves"
        );
    }
}

#[test]
fn inclusion_proofs_match_the_typescript_engine_and_verify() {
    for &(count, leaf_index, path) in INCLUSION_PROOFS {
        let tree = leaves(count);
        let audit_path = create_inclusion_proof(&tree, leaf_index).unwrap();
        assert_eq!(audit_path, unhex_all(path), "leaf {leaf_index} of {count}");
        let proof = InclusionProof {
            tree_size: size(count),
            leaf_index,
            audit_path: &audit_path,
        };
        let leaf_hash = tree[usize::try_from(leaf_index).unwrap()];
        let head = checkpoint(size(count), merkle_root(&tree));
        assert_eq!(verify_inclusion(&leaf_hash, &head, &proof), Ok(()));
    }
}

#[test]
fn consistency_proofs_match_the_typescript_engine_and_verify() {
    for &(previous, count, nodes) in CONSISTENCY_PROOFS {
        let tree = leaves(count);
        let node_hashes = create_consistency_proof(&tree, previous).unwrap();
        assert_eq!(node_hashes, unhex_all(nodes), "{previous} to {count}");
        let proof = ConsistencyProof {
            previous_tree_size: previous,
            tree_size: size(count),
            node_hashes: &node_hashes,
        };
        let earlier = &tree[..usize::try_from(previous).unwrap()];
        assert_eq!(
            verify_consistency(
                &checkpoint(previous, merkle_root(earlier)),
                &checkpoint(size(count), merkle_root(&tree)),
                &proof,
            ),
            Ok(())
        );
    }
}

#[test]
fn split_points_match_the_typescript_engine_and_cover_every_u64() {
    for &(value, split) in SPLIT_POINTS {
        assert_eq!(largest_power_of_two_less_than(value), split, "{value}");
    }
    // Past what the TypeScript engine could count: the top of the range must
    // neither overflow nor loop.
    let top = 1_u64 << 63;
    assert_eq!(largest_power_of_two_less_than(top), top / 2);
    assert_eq!(largest_power_of_two_less_than(top + 1), top);
    assert_eq!(largest_power_of_two_less_than(u64::MAX), top);
    for value in 2..=4096_u64 {
        let split = largest_power_of_two_less_than(value);
        assert!(split.is_power_of_two() && split < value && value <= split * 2);
    }
}

#[test]
fn a_digest_is_read_only_from_64_lowercase_hex_characters() {
    assert_eq!(digest_from_hex(LEAF_0), Some(leaf(0)));
    assert_eq!(digest_from_hex(&"0".repeat(64)), Some([0; DIGEST_LEN]));
    assert_eq!(digest_from_hex(&"f".repeat(64)), Some([0xff; DIGEST_LEN]));

    let upper = LEAF_0.to_uppercase();
    let one_upper = format!("{}F", &LEAF_0[..63]);
    let spaced = format!(" {}", &LEAF_0[..63]);
    let prefixed = format!("0x{}", &LEAF_0[..62]);
    let non_ascii = format!("{}é", &LEAF_0[..62]);
    for refused in [
        "",
        &LEAF_0[..62],
        &LEAF_0[..63],
        &format!("{LEAF_0}0"),
        &format!("{LEAF_0}00"),
        upper.as_str(),
        one_upper.as_str(),
        &format!("{}g", &LEAF_0[..63]),
        spaced.as_str(),
        prefixed.as_str(),
        non_ascii.as_str(),
    ] {
        assert_eq!(digest_from_hex(refused), None, "{refused:?}");
    }
    assert_eq!(non_ascii.len(), 64);
}

/// An independent RFC 6962 root: a binary-counter fold over complete
/// subtrees, with no slicing and no recursion, then a right-to-left merge of
/// what is left on the stack.
fn oracle_root(tree: &[Digest]) -> Digest {
    let mut stack: Vec<(Digest, u32)> = Vec::new();
    for leaf_hash in tree {
        let mut node = (*leaf_hash, 0);
        while let Some(&(top, height)) = stack.last().filter(|(_, height)| *height == node.1) {
            stack.pop();
            node = (node_hash(&top, &node.0), height + 1);
        }
        stack.push(node);
    }
    stack
        .iter()
        .rev()
        .map(|(hash, _)| *hash)
        .reduce(|root, hash| node_hash(&hash, &root))
        .unwrap_or_else(empty_tree_hash)
}

#[test]
fn roots_match_an_independent_binary_counter_oracle_through_size_200() {
    let tree = leaves(200);
    for count in 0..=tree.len() {
        assert_eq!(
            merkle_root(&tree[..count]),
            oracle_root(&tree[..count]),
            "{count}"
        );
    }
}

#[test]
fn every_generated_proof_through_size_64_verifies() {
    let tree = leaves(64);
    let roots: Vec<Digest> = (0..=tree.len())
        .map(|count| merkle_root(&tree[..count]))
        .collect();
    let mut inclusion_cases = 0;
    let mut consistency_cases = 0;
    for count in 0..=tree.len() {
        let head = checkpoint(size(count), roots[count]);
        for (leaf_index, leaf_hash) in tree[..count].iter().enumerate() {
            let audit_path = create_inclusion_proof(&tree[..count], size(leaf_index)).unwrap();
            assert!(audit_path.len() <= MAX_INCLUSION_PATH_LEN);
            let proof = InclusionProof {
                tree_size: size(count),
                leaf_index: size(leaf_index),
                audit_path: &audit_path,
            };
            assert_eq!(
                verify_inclusion(leaf_hash, &head, &proof),
                Ok(()),
                "leaf {leaf_index} of {count}"
            );
            inclusion_cases += 1;
        }
        for (previous, previous_root) in roots[..=count].iter().enumerate() {
            let node_hashes = create_consistency_proof(&tree[..count], size(previous)).unwrap();
            assert!(node_hashes.len() <= MAX_CONSISTENCY_PROOF_LEN);
            let proof = ConsistencyProof {
                previous_tree_size: size(previous),
                tree_size: size(count),
                node_hashes: &node_hashes,
            };
            assert_eq!(
                verify_consistency(&checkpoint(size(previous), *previous_root), &head, &proof),
                Ok(()),
                "{previous} to {count}"
            );
            consistency_cases += 1;
        }
    }
    assert_eq!(inclusion_cases, 64 * 65 / 2);
    assert_eq!(consistency_cases, 65 * 66 / 2);
}
