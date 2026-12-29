//! Property, tamper-soundness, and untrusted-input fuzz harnesses for the
//! keying transparency log Merkle tree (`tearleads_core::transparency`).

use tearleads_core::hash::sha256_bytes;
use tearleads_core::transparency::{
    C2spCheckpointNote, Checkpoint, ConsistencyProof, Digest, InclusionProof, MerkleHashScheme,
    RefusalCode, create_consistency_proof_with_scheme, create_inclusion_proof_with_scheme,
    merkle_root_with_scheme, parse_transparency_leaf_frame, verify_consistency_with_scheme,
    verify_inclusion_with_scheme,
};

const SCHEMES: [MerkleHashScheme; 2] = [
    MerkleHashScheme::CanonicalJson,
    MerkleHashScheme::Rfc6962Binary,
];

const LEAN_TRANSPARENCY_FIXTURE: &str =
    include_str!("../../../../../formal/lean/vectors/transparency.json");

#[test]
fn fuzz_merkle_inclusion_completeness_and_tamper_soundness() {
    bolero::check!()
        .with_type::<(Vec<Digest>, usize, usize, u8)>()
        .for_each(|(raw_leaves, raw_idx, raw_bit_pos, raw_mask)| {
            if raw_leaves.is_empty() {
                return;
            }
            let leaves = &raw_leaves[..raw_leaves.len().min(32)];
            let tree_size = u64::try_from(leaves.len()).unwrap();
            let leaf_index = *raw_idx % leaves.len();
            let leaf_index_u64 = u64::try_from(leaf_index).unwrap();
            let mask = if *raw_mask == 0 { 1 } else { *raw_mask };

            for scheme in SCHEMES {
                let root_hash = merkle_root_with_scheme(leaves, scheme);
                let checkpoint = Checkpoint {
                    log_id: "org:fuzz-log",
                    tree_size,
                    root_hash,
                };
                let audit_path = create_inclusion_proof_with_scheme(leaves, leaf_index_u64, scheme)
                    .expect("in-range leaf index must produce an inclusion proof");
                let proof = InclusionProof {
                    tree_size,
                    leaf_index: leaf_index_u64,
                    audit_path: &audit_path,
                };

                // Completeness: valid proof verifies.
                verify_inclusion_with_scheme(&leaves[leaf_index], &checkpoint, &proof, scheme)
                    .expect("honest inclusion proof must verify");

                // Soundness: flipping any byte in the leaf hash must fail.
                let mut bad_leaf = leaves[leaf_index];
                bad_leaf[*raw_bit_pos % 32] ^= mask;
                let err = verify_inclusion_with_scheme(&bad_leaf, &checkpoint, &proof, scheme)
                    .unwrap_err();
                assert_eq!(err.code, RefusalCode::HashMismatch);

                // Soundness: flipping any byte in the committed root must fail.
                let mut bad_checkpoint = checkpoint;
                bad_checkpoint.root_hash[*raw_bit_pos % 32] ^= mask;
                let err = verify_inclusion_with_scheme(
                    &leaves[leaf_index],
                    &bad_checkpoint,
                    &proof,
                    scheme,
                )
                .unwrap_err();
                assert_eq!(err.code, RefusalCode::HashMismatch);

                // Soundness: flipping any byte in any audit-path sibling must fail.
                if !audit_path.is_empty() {
                    let mut bad_path = audit_path.clone();
                    let path_len = bad_path.len();
                    let node_idx = *raw_bit_pos % path_len;
                    let byte_idx = (*raw_bit_pos / path_len) % 32;
                    bad_path[node_idx][byte_idx] ^= mask;
                    let bad_proof = InclusionProof {
                        tree_size,
                        leaf_index: leaf_index_u64,
                        audit_path: &bad_path,
                    };
                    let err = verify_inclusion_with_scheme(
                        &leaves[leaf_index],
                        &checkpoint,
                        &bad_proof,
                        scheme,
                    )
                    .unwrap_err();
                    assert_eq!(err.code, RefusalCode::HashMismatch);

                    // Soundness: truncating a non-empty audit path must fail.
                    let truncated = InclusionProof {
                        tree_size,
                        leaf_index: leaf_index_u64,
                        audit_path: &audit_path[..audit_path.len() - 1],
                    };
                    assert!(
                        verify_inclusion_with_scheme(
                            &leaves[leaf_index],
                            &checkpoint,
                            &truncated,
                            scheme
                        )
                        .is_err()
                    );
                }

                // Soundness: appending an extra trailing node must fail.
                let mut extended = audit_path;
                extended.push([0x5a; 32]);
                let extended_proof = InclusionProof {
                    tree_size,
                    leaf_index: leaf_index_u64,
                    audit_path: &extended,
                };
                assert!(
                    verify_inclusion_with_scheme(
                        &leaves[leaf_index],
                        &checkpoint,
                        &extended_proof,
                        scheme
                    )
                    .is_err()
                );
            }
        });
}

#[test]
fn fuzz_merkle_consistency_completeness_and_tamper_soundness() {
    bolero::check!()
        .with_type::<(Vec<Digest>, usize, usize, usize, u8)>()
        .for_each(|(raw_leaves, a, b, raw_bit_pos, raw_mask)| {
            let leaves = &raw_leaves[..raw_leaves.len().min(32)];
            let len = leaves.len();
            let s1 = *a % (len + 1);
            let s2 = *b % (len + 1);
            let (old_len, new_len) = if s1 <= s2 { (s1, s2) } else { (s2, s1) };
            let old_size = u64::try_from(old_len).unwrap();
            let new_size = u64::try_from(new_len).unwrap();
            let mask = if *raw_mask == 0 { 1 } else { *raw_mask };

            for scheme in SCHEMES {
                let old_cp = Checkpoint {
                    log_id: "org:fuzz-log",
                    tree_size: old_size,
                    root_hash: merkle_root_with_scheme(&leaves[..old_len], scheme),
                };
                let new_cp = Checkpoint {
                    log_id: "org:fuzz-log",
                    tree_size: new_size,
                    root_hash: merkle_root_with_scheme(&leaves[..new_len], scheme),
                };

                let node_hashes =
                    create_consistency_proof_with_scheme(&leaves[..new_len], old_size, scheme)
                        .expect("old_size <= new_size must produce a consistency proof");
                let proof = ConsistencyProof {
                    previous_tree_size: old_size,
                    tree_size: new_size,
                    node_hashes: &node_hashes,
                };

                // Completeness: honest prefix proof verifies.
                verify_consistency_with_scheme(&old_cp, &new_cp, &proof, scheme)
                    .expect("honest consistency proof must verify");

                // Rollback refusal when sizes are reversed.
                if old_size < new_size {
                    let rollback_proof = ConsistencyProof {
                        previous_tree_size: new_size,
                        tree_size: old_size,
                        node_hashes: &node_hashes,
                    };
                    let err =
                        verify_consistency_with_scheme(&new_cp, &old_cp, &rollback_proof, scheme)
                            .unwrap_err();
                    assert_eq!(err.code, RefusalCode::Rollback);
                }

                // Equivocation refusal on equal non-empty size with tampered root
                // (size 0 checks the fixed empty-tree hash first -> HashMismatch).
                let mut equivocating = old_cp;
                equivocating.root_hash[*raw_bit_pos % 32] ^= mask;
                let same_size_proof = ConsistencyProof {
                    previous_tree_size: old_size,
                    tree_size: old_size,
                    node_hashes: &[],
                };
                let err = verify_consistency_with_scheme(
                    &old_cp,
                    &equivocating,
                    &same_size_proof,
                    scheme,
                )
                .unwrap_err();
                let expected_code = if old_size == 0 {
                    RefusalCode::HashMismatch
                } else {
                    RefusalCode::Equivocation
                };
                assert_eq!(err.code, expected_code);

                // Tampered proof node must fail when proof is non-empty.
                if !node_hashes.is_empty() {
                    let mut bad_nodes = node_hashes;
                    let nodes_len = bad_nodes.len();
                    let node_idx = *raw_bit_pos % nodes_len;
                    let byte_idx = (*raw_bit_pos / nodes_len) % 32;
                    bad_nodes[node_idx][byte_idx] ^= mask;
                    let bad_proof = ConsistencyProof {
                        previous_tree_size: old_size,
                        tree_size: new_size,
                        node_hashes: &bad_nodes,
                    };
                    let err = verify_consistency_with_scheme(&old_cp, &new_cp, &bad_proof, scheme)
                        .unwrap_err();
                    assert_eq!(err.code, RefusalCode::HashMismatch);
                }
            }
        });
}

pub(crate) fn check_transparency_verifiers_untrusted(
    input: &(u64, u64, u64, Digest, Digest, Vec<Digest>, bool),
) {
    let (tree_size, other_size, leaf_index, root_a, root_b, nodes, same_log) = input;
    let capped_nodes = &nodes[..nodes.len().min(80)];
    let cp_a = Checkpoint {
        log_id: "log-a",
        tree_size: *tree_size,
        root_hash: *root_a,
    };
    let cp_b = Checkpoint {
        log_id: if *same_log { "log-a" } else { "log-b" },
        tree_size: *other_size,
        root_hash: *root_b,
    };
    let inc = InclusionProof {
        tree_size: *other_size,
        leaf_index: *leaf_index,
        audit_path: capped_nodes,
    };
    let con = ConsistencyProof {
        previous_tree_size: *tree_size,
        tree_size: *other_size,
        node_hashes: capped_nodes,
    };
    for scheme in SCHEMES {
        let _ = verify_inclusion_with_scheme(root_b, &cp_a, &inc, scheme);
        let res = verify_consistency_with_scheme(&cp_a, &cp_b, &con, scheme);
        if !same_log {
            assert_eq!(res.unwrap_err().code, RefusalCode::ObjectMismatch);
        }
    }
}

#[test]
fn fuzz_transparency_leaf_frame_and_c2sp_note_canonical_roundtrip() {
    bolero::check!().with_type::<Vec<u8>>().for_each(|bytes| {
        if let Ok(leaf) = parse_transparency_leaf_frame(bytes) {
            let reencoded = leaf
                .canonical_frame_bytes()
                .expect("parsed transparency leaf must re-serialize");
            assert_eq!(reencoded.as_slice(), bytes.as_slice());
        }
        if let Ok(text) = std::str::from_utf8(bytes)
            && let Ok(note) = C2spCheckpointNote::parse(text)
        {
            let reencoded = note
                .to_note_body()
                .expect("parsed C2SP checkpoint note must re-serialize");
            assert_eq!(reencoded, text);
        }
    });
}

#[test]
fn fuzz_transparency_verifiers_arbitrary_untrusted_inputs() {
    bolero::check!()
        .with_type::<(u64, u64, u64, Digest, Digest, Vec<Digest>, bool)>()
        .for_each(check_transparency_verifiers_untrusted);
}

#[test]
fn fuzz_lean_transparency_vectors_under_arbitrary_leaf_seeds() {
    let json: serde_json::Value = serde_json::from_str(LEAN_TRANSPARENCY_FIXTURE)
        .expect("Lean transparency vector JSON must parse");
    let consistency = json["consistency"].as_array().expect("consistency array");
    assert_ne!(consistency.len(), 0);

    bolero::check!()
        .with_type::<([u8; 16], usize)>()
        .for_each(|(seed, case_idx)| {
            let case = &consistency[*case_idx % consistency.len()];
            let leaf_count =
                usize::try_from(json["bounds"]["leafCount"].as_u64().unwrap()).unwrap();
            let leaves: Vec<Digest> = (0..leaf_count)
                .map(|i| {
                    let mut buf = Vec::with_capacity(24);
                    buf.extend_from_slice(seed);
                    buf.extend_from_slice(&u64::try_from(i).unwrap().to_be_bytes());
                    sha256_bytes(&buf)
                })
                .collect();

            for scheme in SCHEMES {
                let range_root = |range: &serde_json::Value| -> Digest {
                    let lo = usize::try_from(range[0].as_u64().unwrap()).unwrap();
                    let size = usize::try_from(range[1].as_u64().unwrap()).unwrap();
                    merkle_root_with_scheme(&leaves[lo..lo + size], scheme)
                };

                let prev_size = case["previousTreeSize"].as_u64().unwrap();
                let tree_size = case["treeSize"].as_u64().unwrap();
                let old_cp = Checkpoint {
                    log_id: "lean-fuzz",
                    tree_size: prev_size,
                    root_hash: range_root(&case["previousRoot"]),
                };
                let new_cp = Checkpoint {
                    log_id: "lean-fuzz",
                    tree_size,
                    root_hash: range_root(&case["root"]),
                };
                let nodes: Vec<Digest> = case["nodes"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(&range_root)
                    .collect();
                let proof = ConsistencyProof {
                    previous_tree_size: prev_size,
                    tree_size,
                    node_hashes: &nodes,
                };
                let actual = verify_consistency_with_scheme(&old_cp, &new_cp, &proof, scheme)
                    .map_or_else(|r| r.code.as_str(), |()| "ok");
                assert_eq!(actual, case["expect"].as_str().unwrap());
            }
        });
}
