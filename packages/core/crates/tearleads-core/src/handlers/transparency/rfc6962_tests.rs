//! Encoded RPC tests for RFC 6962 binary tree hashing and proofs through
//! `TransparencyService`.

use tearleads_proto::v1 as proto;
use tearleads_proto::v1::{
    CreateConsistencyProofRequest, CreateConsistencyProofResponse, CreateInclusionProofRequest,
    CreateInclusionProofResponse, MerkleNodeHashRequest, MerkleNodeHashResponse, MerkleRootRequest,
    MerkleRootResponse, TransparencyCheckpoint, TransparencyRefusalCode,
    VerifyConsistencyProofRequest, VerifyConsistencyProofResponse, VerifyInclusionProofRequest,
    VerifyInclusionProofResponse, create_consistency_proof_response,
    create_inclusion_proof_response, verify_consistency_proof_response,
    verify_inclusion_proof_response,
};

use super::*;
use crate::handlers::testing::{assert_malformed, rpc_call};

const SERVICE: &str = "tearleads.core.v1.TransparencyService";
const RFC_SCHEME: i32 = proto::TransparencyHashScheme::Rfc6962Binary as i32;
const CANONICAL_SCHEME: i32 = proto::TransparencyHashScheme::CanonicalJson as i32;

fn rfc6962_leaves() -> [[u8; 32]; 5] {
    [b"a", b"b", b"c", b"d", b"e"].map(|raw| transparency::rfc6962_leaf_hash(raw))
}

fn rfc6962_head(leaves: &[[u8; 32]]) -> TransparencyCheckpoint {
    TransparencyCheckpoint {
        log_id: "transparency.tearleads.com/v1/prod".to_owned(),
        tree_size: u64::try_from(leaves.len()).unwrap(),
        root_hash: transparency::rfc6962_merkle_root(leaves).to_vec(),
    }
}

#[test]
fn rfc6962_leaf_node_and_root_rpcs_match_direct_primitives() {
    let frame = br#"{"domain":"tearleads.keying.transparency-leaf","payload":{"v":1}}"#;
    let leaf_resp: proto::Rfc6962LeafHashResponse = rpc_call(
        &format!("{SERVICE}/Rfc6962LeafHash"),
        &proto::Rfc6962LeafHashRequest {
            leaf_bytes: frame.to_vec(),
        },
    )
    .unwrap();
    assert_eq!(leaf_resp.leaf_hash, transparency::rfc6962_leaf_hash(frame));

    let leaves = rfc6962_leaves();
    let root_resp: MerkleRootResponse = rpc_call(
        &format!("{SERVICE}/MerkleRoot"),
        &MerkleRootRequest {
            leaf_hashes: leaves.as_flattened().to_vec(),
            scheme: RFC_SCHEME,
        },
    )
    .unwrap();
    assert_eq!(
        root_resp.root_hash,
        transparency::rfc6962_merkle_root(&leaves)
    );

    let node_resp: MerkleNodeHashResponse = rpc_call(
        &format!("{SERVICE}/MerkleNodeHash"),
        &MerkleNodeHashRequest {
            left_hash: leaves[0].to_vec(),
            right_hash: leaves[1].to_vec(),
            scheme: RFC_SCHEME,
        },
    )
    .unwrap();
    assert_eq!(
        node_resp.node_hash,
        transparency::rfc6962_node_hash(&leaves[0], &leaves[1])
    );

    let bad = rpc_call::<_, MerkleRootResponse>(
        &format!("{SERVICE}/MerkleRoot"),
        &MerkleRootRequest {
            leaf_hashes: Vec::new(),
            scheme: 99,
        },
    )
    .unwrap_err();
    assert_malformed(&bad, "unknown transparency hash scheme 99");
}

#[test]
fn rfc6962_inclusion_and_consistency_proof_rpcs_verify_and_reject_scheme_mixing() {
    let leaves = rfc6962_leaves();
    let head = rfc6962_head(&leaves);
    let prev_head = rfc6962_head(&leaves[..3]);

    let inc_resp: CreateInclusionProofResponse = rpc_call(
        &format!("{SERVICE}/CreateInclusionProof"),
        &CreateInclusionProofRequest {
            leaf_hashes: leaves.as_flattened().to_vec(),
            leaf_index: 3,
            scheme: RFC_SCHEME,
        },
    )
    .unwrap();
    let create_inclusion_proof_response::Outcome::AuditPath(audit_path) = inc_resp.outcome.unwrap()
    else {
        panic!("expected audit path");
    };
    for (scheme, accept) in [(RFC_SCHEME, true), (CANONICAL_SCHEME, false)] {
        let resp: VerifyInclusionProofResponse = rpc_call(
            &format!("{SERVICE}/VerifyInclusionProof"),
            &VerifyInclusionProofRequest {
                leaf_hash: leaves[3].to_vec(),
                checkpoint: Some(head.clone()),
                proof: Some(proto::TransparencyInclusionProof {
                    tree_size: 5,
                    leaf_index: 3,
                    audit_path: audit_path.clone(),
                }),
                scheme,
            },
        )
        .unwrap();
        if accept {
            assert!(matches!(
                resp.outcome,
                Some(verify_inclusion_proof_response::Outcome::Accepted(_))
            ));
        } else {
            assert!(matches!(
                resp.outcome,
                Some(verify_inclusion_proof_response::Outcome::Refusal(r))
                    if r.code == i32::from(TransparencyRefusalCode::HashMismatch)
            ));
        }
    }

    let cons_resp: CreateConsistencyProofResponse = rpc_call(
        &format!("{SERVICE}/CreateConsistencyProof"),
        &CreateConsistencyProofRequest {
            leaf_hashes: leaves.as_flattened().to_vec(),
            previous_tree_size: 3,
            scheme: RFC_SCHEME,
        },
    )
    .unwrap();
    let create_consistency_proof_response::Outcome::NodeHashes(node_hashes) =
        cons_resp.outcome.unwrap()
    else {
        panic!("expected consistency node hashes");
    };
    for (scheme, accept) in [(RFC_SCHEME, true), (CANONICAL_SCHEME, false)] {
        let resp: VerifyConsistencyProofResponse = rpc_call(
            &format!("{SERVICE}/VerifyConsistencyProof"),
            &VerifyConsistencyProofRequest {
                previous_checkpoint: Some(prev_head.clone()),
                checkpoint: Some(head.clone()),
                proof: Some(proto::TransparencyConsistencyProof {
                    previous_tree_size: 3,
                    tree_size: 5,
                    node_hashes: node_hashes.clone(),
                }),
                scheme,
            },
        )
        .unwrap();
        if accept {
            assert!(matches!(
                resp.outcome,
                Some(verify_consistency_proof_response::Outcome::Accepted(_))
            ));
        } else {
            assert!(matches!(
                resp.outcome,
                Some(verify_consistency_proof_response::Outcome::Refusal(r))
                    if r.code == i32::from(TransparencyRefusalCode::HashMismatch)
            ));
        }
    }
}
