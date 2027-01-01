//! `TransparencyService` through the full encoded RPC path.

use tearleads_proto::v1::{ErrorCode, TransparencyConsistencyProof, TransparencyInclusionProof};

use tearleads_proto::v1::{
    CreateConsistencyProofRequest, CreateConsistencyProofResponse, CreateInclusionProofRequest,
    CreateInclusionProofResponse, MerkleNodeHashRequest, MerkleNodeHashResponse, MerkleRootRequest,
    MerkleRootResponse, TransparencyAcceptance, TransparencyCheckpoint, TransparencyRefusal,
    TransparencyRefusalCode, VerifyConsistencyProofRequest, VerifyConsistencyProofResponse,
    VerifyInclusionProofRequest, VerifyInclusionProofResponse, create_consistency_proof_response,
    create_inclusion_proof_response, verify_consistency_proof_response,
    verify_inclusion_proof_response,
};

use super::*;
use crate::handlers::testing::rpc_call;
use crate::hash::sha256_bytes;

const SERVICE: &str = "tearleads.core.v1.TransparencyService";

fn leaves(count: usize) -> Vec<Digest> {
    (0..count)
        .map(|index| sha256_bytes(format!("handler-leaf-{index}").as_bytes()))
        .collect()
}

fn packed(digests: &[Digest]) -> Vec<u8> {
    digests.as_flattened().to_vec()
}

fn wire_checkpoint(tree_size: u64, root_hash: &[u8]) -> TransparencyCheckpoint {
    TransparencyCheckpoint {
        log_id: "handler-log".to_owned(),
        tree_size,
        root_hash: root_hash.to_vec(),
    }
}

/// The refusal in an inclusion verdict, or `None` when it accepted.
fn inclusion_refusal(response: VerifyInclusionProofResponse) -> Option<TransparencyRefusal> {
    match response.outcome.unwrap() {
        verify_inclusion_proof_response::Outcome::Accepted(TransparencyAcceptance {}) => None,
        verify_inclusion_proof_response::Outcome::Refusal(refusal) => Some(refusal),
    }
}

/// The refusal in a consistency verdict, or `None` when it accepted.
fn consistency_refusal(response: VerifyConsistencyProofResponse) -> Option<TransparencyRefusal> {
    match response.outcome.unwrap() {
        verify_consistency_proof_response::Outcome::Accepted(TransparencyAcceptance {}) => None,
        verify_consistency_proof_response::Outcome::Refusal(refusal) => Some(refusal),
    }
}

fn refused(refusal: Option<TransparencyRefusal>) -> (TransparencyRefusalCode, String) {
    let refusal = refusal.unwrap();
    (refusal.code(), refusal.message)
}

fn invalid_argument<Resp: std::fmt::Debug>(
    result: Result<Resp, tearleads_proto::v1::ErrorResponse>,
    message: &str,
) {
    let err = result.unwrap_err();
    assert_eq!(err.code, i32::from(ErrorCode::InvalidArgument));
    assert!(err.message.contains(message), "{}", err.message);
}

fn inclusion_request(tree: &[Digest], leaf_index: u64) -> VerifyInclusionProofRequest {
    let tree_size = u64::try_from(tree.len()).unwrap();
    let path = transparency::create_inclusion_proof(tree, leaf_index).unwrap();
    VerifyInclusionProofRequest {
        leaf_hash: tree[usize::try_from(leaf_index).unwrap()].to_vec(),
        checkpoint: Some(wire_checkpoint(tree_size, &transparency::merkle_root(tree))),
        proof: Some(TransparencyInclusionProof {
            tree_size,
            leaf_index,
            audit_path: packed(&path),
        }),
        scheme: 0,
    }
}

fn consistency_request(tree: &[Digest], previous: usize) -> VerifyConsistencyProofRequest {
    let tree_size = u64::try_from(tree.len()).unwrap();
    let previous_tree_size = u64::try_from(previous).unwrap();
    let nodes = transparency::create_consistency_proof(tree, previous_tree_size).unwrap();
    VerifyConsistencyProofRequest {
        previous_checkpoint: Some(wire_checkpoint(
            previous_tree_size,
            &transparency::merkle_root(&tree[..previous]),
        )),
        checkpoint: Some(wire_checkpoint(tree_size, &transparency::merkle_root(tree))),
        proof: Some(TransparencyConsistencyProof {
            previous_tree_size,
            tree_size,
            node_hashes: packed(&nodes),
        }),
        scheme: 0,
    }
}

#[test]
fn roots_and_node_hashes_round_trip_packed_digests() {
    let tree = leaves(5);
    let root: MerkleRootResponse = rpc_call(
        &format!("{SERVICE}/MerkleRoot"),
        &MerkleRootRequest {
            leaf_hashes: packed(&tree),
            scheme: 0,
        },
    )
    .unwrap();
    assert_eq!(root.root_hash, transparency::merkle_root(&tree));

    let empty: MerkleRootResponse = rpc_call(
        &format!("{SERVICE}/MerkleRoot"),
        &MerkleRootRequest {
            leaf_hashes: Vec::new(),
            scheme: 0,
        },
    )
    .unwrap();
    assert_eq!(empty.root_hash, transparency::empty_tree_hash());

    let node: MerkleNodeHashResponse = rpc_call(
        &format!("{SERVICE}/MerkleNodeHash"),
        &MerkleNodeHashRequest {
            left_hash: tree[0].to_vec(),
            right_hash: tree[1].to_vec(),
            scheme: 0,
        },
    )
    .unwrap();
    assert_eq!(node.node_hash, transparency::node_hash(&tree[0], &tree[1]));
    assert_eq!(node.node_hash, transparency::merkle_root(&tree[..2]));
}

#[test]
fn proof_generation_answers_with_a_proof_or_a_refusal() {
    let tree = leaves(7);
    let inclusion = |leaf_index| {
        rpc_call::<_, CreateInclusionProofResponse>(
            &format!("{SERVICE}/CreateInclusionProof"),
            &CreateInclusionProofRequest {
                leaf_hashes: packed(&tree),
                leaf_index,
                scheme: 0,
            },
        )
        .unwrap()
        .outcome
        .unwrap()
    };
    assert_eq!(
        inclusion(5),
        create_inclusion_proof_response::Outcome::AuditPath(packed(
            &transparency::create_inclusion_proof(&tree, 5).unwrap()
        ))
    );
    let create_inclusion_proof_response::Outcome::Refusal(refusal) = inclusion(7) else {
        panic!("expected a refusal");
    };
    assert_eq!(
        refused(Some(refusal)),
        (
            TransparencyRefusalCode::InvalidShape,
            "transparency inclusion proof leafIndex is out of bounds".to_owned()
        )
    );

    let consistency = |previous_tree_size| {
        rpc_call::<_, CreateConsistencyProofResponse>(
            &format!("{SERVICE}/CreateConsistencyProof"),
            &CreateConsistencyProofRequest {
                leaf_hashes: packed(&tree),
                previous_tree_size,
                scheme: 0,
            },
        )
        .unwrap()
        .outcome
        .unwrap()
    };
    assert_eq!(
        consistency(3),
        create_consistency_proof_response::Outcome::NodeHashes(packed(
            &transparency::create_consistency_proof(&tree, 3).unwrap()
        ))
    );
    // A proof with no nodes is still a proof, not an absent outcome.
    assert_eq!(
        consistency(7),
        create_consistency_proof_response::Outcome::NodeHashes(Vec::new())
    );
    let create_consistency_proof_response::Outcome::Refusal(refusal) = consistency(8) else {
        panic!("expected a refusal");
    };
    assert_eq!(
        refused(Some(refusal)),
        (
            TransparencyRefusalCode::InvalidShape,
            "transparency consistency proof previousTreeSize is out of bounds".to_owned()
        )
    );
}

#[test]
fn verification_answers_with_an_acceptance_or_a_refusal() {
    let tree = leaves(7);
    let honest = inclusion_request(&tree, 5);
    let accepted: VerifyInclusionProofResponse =
        rpc_call(&format!("{SERVICE}/VerifyInclusionProof"), &honest).unwrap();
    assert_eq!(inclusion_refusal(accepted), None);

    let foreign = VerifyInclusionProofRequest {
        leaf_hash: tree[4].to_vec(),
        ..honest
    };
    let refusal: VerifyInclusionProofResponse =
        rpc_call(&format!("{SERVICE}/VerifyInclusionProof"), &foreign).unwrap();
    assert_eq!(
        refused(inclusion_refusal(refusal)),
        (
            TransparencyRefusalCode::HashMismatch,
            "transparency inclusion proof root does not match tree head".to_owned()
        )
    );

    let honest = consistency_request(&tree, 3);
    let accepted: VerifyConsistencyProofResponse =
        rpc_call(&format!("{SERVICE}/VerifyConsistencyProof"), &honest).unwrap();
    assert_eq!(consistency_refusal(accepted), None);

    let other_log = VerifyConsistencyProofRequest {
        previous_checkpoint: Some(TransparencyCheckpoint {
            log_id: "another-log".to_owned(),
            ..honest.previous_checkpoint.clone().unwrap()
        }),
        ..honest
    };
    let refusal: VerifyConsistencyProofResponse =
        rpc_call(&format!("{SERVICE}/VerifyConsistencyProof"), &other_log).unwrap();
    assert_eq!(
        refused(consistency_refusal(refusal)),
        (
            TransparencyRefusalCode::ObjectMismatch,
            "transparency consistency proof log id does not match".to_owned()
        )
    );
}

#[test]
fn every_refusal_code_crosses_as_its_own_wire_value() {
    let codes = [
        (
            RefusalCode::Equivocation,
            TransparencyRefusalCode::Equivocation,
        ),
        (
            RefusalCode::HashMismatch,
            TransparencyRefusalCode::HashMismatch,
        ),
        (
            RefusalCode::InvalidShape,
            TransparencyRefusalCode::InvalidShape,
        ),
        (
            RefusalCode::MissingDependency,
            TransparencyRefusalCode::MissingDependency,
        ),
        (
            RefusalCode::ObjectMismatch,
            TransparencyRefusalCode::ObjectMismatch,
        ),
        (RefusalCode::Rollback, TransparencyRefusalCode::Rollback),
    ];
    for (code, wire) in codes {
        let crossed = refusal(Refusal::new(code, "why"));
        assert_eq!(crossed.code(), wire);
        assert_eq!(crossed.message, "why");
        // The wire name is the keying verification code, upper-cased.
        assert_eq!(
            wire.as_str_name(),
            format!("TRANSPARENCY_REFUSAL_CODE_{}", code.as_str().to_uppercase())
        );
    }
}

#[test]
fn malformed_digests_and_missing_messages_are_invalid_arguments() {
    let tree = leaves(7);
    invalid_argument(
        rpc_call::<_, MerkleRootResponse>(
            &format!("{SERVICE}/MerkleRoot"),
            &MerkleRootRequest {
                leaf_hashes: vec![0; 33],
                scheme: 0,
            },
        ),
        "leaf_hashes must be a whole number of 32-byte digests",
    );
    invalid_argument(
        rpc_call::<_, MerkleNodeHashResponse>(
            &format!("{SERVICE}/MerkleNodeHash"),
            &MerkleNodeHashRequest {
                left_hash: vec![0; 32],
                right_hash: vec![0; 31],
                scheme: 0,
            },
        ),
        "right_hash must be a 32-byte digest",
    );
    invalid_argument(
        rpc_call::<_, CreateInclusionProofResponse>(
            &format!("{SERVICE}/CreateInclusionProof"),
            &CreateInclusionProofRequest {
                leaf_hashes: vec![0; 31],
                leaf_index: 0,
                scheme: 0,
            },
        ),
        "leaf_hashes must be a whole number of 32-byte digests",
    );

    let honest = inclusion_request(&tree, 5);
    for (request, message) in [
        (
            VerifyInclusionProofRequest {
                leaf_hash: Vec::new(),
                ..honest.clone()
            },
            "leaf_hash must be a 32-byte digest",
        ),
        (
            VerifyInclusionProofRequest {
                checkpoint: None,
                ..honest.clone()
            },
            "checkpoint is required",
        ),
        (
            VerifyInclusionProofRequest {
                checkpoint: Some(wire_checkpoint(7, &[0; 64])),
                ..honest.clone()
            },
            "checkpoint.root_hash must be a 32-byte digest",
        ),
        (
            VerifyInclusionProofRequest {
                proof: None,
                ..honest.clone()
            },
            "proof is required",
        ),
    ] {
        invalid_argument(
            rpc_call::<_, VerifyInclusionProofResponse>(
                &format!("{SERVICE}/VerifyInclusionProof"),
                &request,
            ),
            message,
        );
    }

    let honest = consistency_request(&tree, 3);
    invalid_argument(
        rpc_call::<_, VerifyConsistencyProofResponse>(
            &format!("{SERVICE}/VerifyConsistencyProof"),
            &VerifyConsistencyProofRequest {
                previous_checkpoint: None,
                ..honest
            },
        ),
        "previous_checkpoint is required",
    );
}

#[test]
fn a_proof_crosses_with_at_most_one_node_past_the_longest() {
    let tree = leaves(7);
    let with_path = |nodes: usize| {
        let honest = inclusion_request(&tree, 5);
        let proof = TransparencyInclusionProof {
            audit_path: vec![0; nodes * 32],
            ..honest.proof.clone().unwrap()
        };
        rpc_call::<_, VerifyInclusionProofResponse>(
            &format!("{SERVICE}/VerifyInclusionProof"),
            &VerifyInclusionProofRequest {
                proof: Some(proof),
                ..honest
            },
        )
    };
    assert_eq!(
        refused(inclusion_refusal(
            with_path(MAX_INCLUSION_PATH_LEN + 1).unwrap()
        ))
        .0,
        TransparencyRefusalCode::InvalidShape
    );
    invalid_argument(
        with_path(MAX_INCLUSION_PATH_LEN + 2),
        "proof.audit_path must hold at most 65 digests",
    );

    let with_nodes = |nodes: usize| {
        let honest = consistency_request(&tree, 3);
        let proof = TransparencyConsistencyProof {
            node_hashes: vec![0; nodes * 32],
            ..honest.proof.clone().unwrap()
        };
        rpc_call::<_, VerifyConsistencyProofResponse>(
            &format!("{SERVICE}/VerifyConsistencyProof"),
            &VerifyConsistencyProofRequest {
                proof: Some(proof),
                ..honest
            },
        )
    };
    assert_eq!(
        refused(consistency_refusal(
            with_nodes(MAX_CONSISTENCY_PROOF_LEN + 1).unwrap()
        ))
        .0,
        TransparencyRefusalCode::InvalidShape
    );
    invalid_argument(
        with_nodes(MAX_CONSISTENCY_PROOF_LEN + 2),
        "proof.node_hashes must hold at most 66 digests",
    );
}
