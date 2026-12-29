//! Replays the Lean model's transparency vectors (#2192 Gate F3, #3771 Gate 2)
//! through this module's public functions over both hash schemes:
//!
//! 1. Tearleads canonical-JSON hashing (`principal_history_index_nodes`), and
//! 2. RFC 6962 / RFC 9162 binary hashing (the C2SP-compatible transparency log).
//!
//! `formal/lean/vectors/transparency.json` names every digest by the leaf
//! range `[lo, size]` it is the root of. This replay hashes the same ranges
//! with both hash schemes, must generate every honest proof the model
//! generates, and must reach every outcome the model records (`ok`, or the
//! refusal code) across all 3,735 vectors.

use std::collections::{BTreeSet, HashMap};

use serde_json::Value;

use crate::hash::sha256_bytes;
use crate::transparency::{
    Checkpoint, ConsistencyProof, Digest, InclusionProof, MerkleHashScheme, Refusal,
    create_consistency_proof_with_scheme, create_inclusion_proof_with_scheme,
    merkle_root_with_scheme, rfc6962_leaf_hash, verify_consistency_with_scheme,
    verify_inclusion_with_scheme,
};

const FIXTURE: &str = include_str!("../../../../../../formal/lean/vectors/transparency.json");
const LOG_ID: &str = "lean-vector-log";

const BOTH_SCHEMES: [MerkleHashScheme; 2] = [
    MerkleHashScheme::CanonicalJson,
    MerkleHashScheme::Rfc6962Binary,
];

/// The model's leaves made real under `scheme`, and the root of every range.
struct Ranges {
    scheme: MerkleHashScheme,
    leaves: Vec<Digest>,
    roots: HashMap<(usize, usize), Digest>,
}

impl Ranges {
    fn new(leaf_count: usize, scheme: MerkleHashScheme) -> Self {
        let leaves = (0..leaf_count)
            .map(|index| {
                let bytes = format!("lean-vector-leaf-{index}");
                match scheme {
                    MerkleHashScheme::CanonicalJson => sha256_bytes(bytes.as_bytes()),
                    MerkleHashScheme::Rfc6962Binary => rfc6962_leaf_hash(bytes.as_bytes()),
                }
            })
            .collect();
        Self {
            scheme,
            leaves,
            roots: HashMap::new(),
        }
    }

    /// The digest the fixture calls `[lo, size]`.
    fn root(&mut self, range: &Value) -> Digest {
        let lo = count(&range[0]);
        let size = count(&range[1]);
        let scheme = self.scheme;
        *self
            .roots
            .entry((lo, size))
            .or_insert_with(|| merkle_root_with_scheme(&self.leaves[lo..lo + size], scheme))
    }

    fn roots(&mut self, ranges: &Value) -> Vec<Digest> {
        ranges
            .as_array()
            .unwrap()
            .iter()
            .map(|range| self.root(range))
            .collect()
    }
}

fn fixture() -> Value {
    serde_json::from_str(FIXTURE).unwrap()
}

fn cases<'a>(fixture: &'a Value, kind: &str) -> &'a [Value] {
    fixture[kind].as_array().unwrap()
}

fn count(value: &Value) -> usize {
    usize::try_from(value.as_u64().unwrap()).unwrap()
}

fn label(case: &Value) -> &str {
    case["label"].as_str().unwrap()
}

fn expected(case: &Value) -> &str {
    case["expect"].as_str().unwrap()
}

fn outcome(result: Result<(), Refusal>) -> &'static str {
    result.map_or_else(|refusal| refusal.code.as_str(), |()| "ok")
}

fn honest(cases: &[Value]) -> usize {
    cases.iter().filter(|case| label(case) == "honest").count()
}

fn outcomes(cases: &[Value]) -> BTreeSet<&str> {
    cases.iter().map(expected).collect()
}

#[test]
fn the_lean_vectors_cover_every_bounded_size_pair_and_every_outcome() {
    let fixture = fixture();
    let size = count(&fixture["bounds"]["maxHonestSize"]);
    let consistency = cases(&fixture, "consistency");
    let inclusion = cases(&fixture, "inclusion");

    assert_eq!(size, 32);
    assert_eq!(honest(consistency), (size + 1) * (size + 2) / 2);
    assert_eq!(honest(inclusion), size * (size + 1) / 2);
    assert_eq!(
        outcomes(consistency),
        BTreeSet::from([
            "equivocation",
            "hash_mismatch",
            "invalid_shape",
            "missing_dependency",
            "ok",
            "rollback",
        ])
    );
    assert_eq!(
        outcomes(inclusion),
        BTreeSet::from(["hash_mismatch", "invalid_shape", "missing_dependency", "ok"])
    );
    assert_eq!(
        outcomes(cases(&fixture, "checkpointConsistency")),
        BTreeSet::from([
            "equivocation",
            "hash_mismatch",
            "invalid_shape",
            "object_mismatch",
            "ok",
            "rollback",
        ])
    );
    assert_eq!(
        outcomes(cases(&fixture, "checkpointInclusion")),
        BTreeSet::from(["hash_mismatch", "invalid_shape", "object_mismatch", "ok"])
    );
}

fn log_id(case: &Value, key: &str) -> String {
    format!("lean-vector-log-{}", case[key].as_u64().unwrap())
}

fn replay_cases_both_schemes(
    kind: &str,
    expected_count: usize,
    mut check: impl FnMut(&mut Ranges, &Value, &mut Vec<String>),
) {
    let fixture = fixture();
    let leaf_count = count(&fixture["bounds"]["leafCount"]);

    for scheme in BOTH_SCHEMES {
        let mut ranges = Ranges::new(leaf_count, scheme);
        let mut mismatches = Vec::new();
        let mut replayed = 0;

        for case in cases(&fixture, kind) {
            check(&mut ranges, case, &mut mismatches);
            replayed += 1;
        }

        assert_eq!(
            mismatches,
            Vec::<String>::new(),
            "mismatches under {scheme:?}"
        );
        assert_eq!(replayed, expected_count);
    }
}

fn check_outcome(name: &str, actual: &str, case: &Value, mismatches: &mut Vec<String>) {
    if actual != expected(case) {
        mismatches.push(format!("{name}: expected {}, got {actual}", expected(case)));
    }
}

#[test]
fn consistency_proofs_reach_the_lean_models_outcomes() {
    replay_cases_both_schemes("consistency", 1902, |ranges, case, mismatches| {
        let scheme = ranges.scheme;
        let previous_tree_size = case["previousTreeSize"].as_u64().unwrap();
        let tree_size = case["treeSize"].as_u64().unwrap();
        let name = format!(
            "[{scheme:?}] {} {previous_tree_size} to {tree_size}",
            label(case)
        );
        let node_hashes = ranges.roots(&case["nodes"]);

        if label(case) == "honest" {
            let tree = &ranges.leaves[..count(&case["treeSize"])];
            if create_consistency_proof_with_scheme(tree, previous_tree_size, scheme).as_ref()
                != Ok(&node_hashes)
            {
                mismatches.push(format!("{name}: generated proof differs from the model"));
            }
        }

        let actual = outcome(verify_consistency_with_scheme(
            &Checkpoint {
                log_id: LOG_ID,
                tree_size: previous_tree_size,
                root_hash: ranges.root(&case["previousRoot"]),
            },
            &Checkpoint {
                log_id: LOG_ID,
                tree_size,
                root_hash: ranges.root(&case["root"]),
            },
            &ConsistencyProof {
                previous_tree_size,
                tree_size,
                node_hashes: &node_hashes,
            },
            scheme,
        ));
        check_outcome(&name, actual, case, mismatches);
    });
}

#[test]
fn inclusion_proofs_reach_the_lean_models_outcomes() {
    replay_cases_both_schemes("inclusion", 1809, |ranges, case, mismatches| {
        let scheme = ranges.scheme;
        let leaf_index = case["leafIndex"].as_u64().unwrap();
        let tree_size = case["treeSize"].as_u64().unwrap();
        let name = format!(
            "[{scheme:?}] {} leaf {leaf_index} of {tree_size}",
            label(case)
        );
        let audit_path = ranges.roots(&case["auditPath"]);

        if label(case) == "honest" {
            let tree = &ranges.leaves[..count(&case["treeSize"])];
            if create_inclusion_proof_with_scheme(tree, leaf_index, scheme).as_ref()
                != Ok(&audit_path)
            {
                mismatches.push(format!("{name}: generated proof differs from the model"));
            }
        }

        let leaf_hash = ranges.leaves[count(&case["leaf"])];
        let actual = outcome(verify_inclusion_with_scheme(
            &leaf_hash,
            &Checkpoint {
                log_id: LOG_ID,
                tree_size,
                root_hash: ranges.root(&case["root"]),
            },
            &InclusionProof {
                tree_size,
                leaf_index,
                audit_path: &audit_path,
            },
            scheme,
        ));
        check_outcome(&name, actual, case, mismatches);
    });
}

#[test]
fn checkpoint_consistency_proofs_reach_the_lean_models_outcomes() {
    replay_cases_both_schemes("checkpointConsistency", 15, |ranges, case, mismatches| {
        let scheme = ranges.scheme;
        let previous_log_id = log_id(case, "previousLogId");
        let current_log_id = log_id(case, "currentLogId");
        let node_hashes = ranges.roots(&case["nodes"]);
        let actual = outcome(verify_consistency_with_scheme(
            &Checkpoint {
                log_id: &previous_log_id,
                tree_size: case["previousTreeSize"].as_u64().unwrap(),
                root_hash: ranges.root(&case["previousRoot"]),
            },
            &Checkpoint {
                log_id: &current_log_id,
                tree_size: case["currentTreeSize"].as_u64().unwrap(),
                root_hash: ranges.root(&case["currentRoot"]),
            },
            &ConsistencyProof {
                previous_tree_size: case["proofPreviousTreeSize"].as_u64().unwrap(),
                tree_size: case["proofTreeSize"].as_u64().unwrap(),
                node_hashes: &node_hashes,
            },
            scheme,
        ));
        check_outcome(label(case), actual, case, mismatches);
    });
}

#[test]
fn checkpoint_inclusion_proofs_reach_the_lean_models_outcomes() {
    replay_cases_both_schemes("checkpointInclusion", 9, |ranges, case, mismatches| {
        let scheme = ranges.scheme;
        let id = log_id(case, "logId");
        let audit_path = ranges.roots(&case["auditPath"]);
        let leaf_hash = ranges.leaves[count(&case["leaf"])];
        let actual = outcome(verify_inclusion_with_scheme(
            &leaf_hash,
            &Checkpoint {
                log_id: &id,
                tree_size: case["checkpointTreeSize"].as_u64().unwrap(),
                root_hash: ranges.root(&case["root"]),
            },
            &InclusionProof {
                tree_size: case["proofTreeSize"].as_u64().unwrap(),
                leaf_index: case["leafIndex"].as_u64().unwrap(),
                audit_path: &audit_path,
            },
            scheme,
        ));
        check_outcome(label(case), actual, case, mismatches);
    });
}
