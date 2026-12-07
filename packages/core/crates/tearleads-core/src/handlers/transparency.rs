//! `TransparencyService`: the keying transparency log's Merkle tree and proofs.
//!
//! Digests cross as raw bytes and lists of digests as their concatenation.
//! A request the engine refuses on its merits is answered with a
//! `TransparencyRefusal`; only a malformed request is an RPC error.

use tearleads_proto::v1::{
    CreateConsistencyProofRequest, CreateConsistencyProofResponse, CreateInclusionProofRequest,
    CreateInclusionProofResponse, MerkleNodeHashRequest, MerkleNodeHashResponse, MerkleRootRequest,
    MerkleRootResponse, TransparencyAcceptance, TransparencyCheckpoint, TransparencyRefusal,
    TransparencyRefusalCode, TransparencyServiceHandler, VerifyConsistencyProofRequest,
    VerifyConsistencyProofResponse, VerifyInclusionProofRequest, VerifyInclusionProofResponse,
    create_consistency_proof_response, create_inclusion_proof_response,
    verify_consistency_proof_response, verify_inclusion_proof_response,
};

use crate::CoreError;
use crate::transparency::{
    self, Checkpoint, ConsistencyProof, Digest, InclusionProof, MAX_CONSISTENCY_PROOF_LEN,
    MAX_INCLUSION_PATH_LEN, Refusal, RefusalCode,
};

pub(super) struct TransparencyHandler;

fn invalid(message: String) -> CoreError {
    CoreError::InvalidArgument(message)
}

/// Reads one digest out of a `bytes` field.
fn digest(bytes: &[u8], field: &str) -> Result<Digest, CoreError> {
    Digest::try_from(bytes).map_err(|_| invalid(format!("{field} must be a 32-byte digest")))
}

/// Reads a concatenation of digests out of a `bytes` field, without copying.
fn digests<'a>(bytes: &'a [u8], field: &str) -> Result<&'a [Digest], CoreError> {
    let (digests, rest) = bytes.as_chunks();
    if rest.is_empty() {
        Ok(digests)
    } else {
        Err(invalid(format!(
            "{field} must be a whole number of 32-byte digests"
        )))
    }
}

/// Reads the nodes of a proof. One node past the longest proof any tree has
/// is let through, so that a proof with extra nodes gets its refusal from the
/// engine; a caller never needs to send more than that.
fn proof_nodes<'a>(
    bytes: &'a [u8],
    longest: usize,
    field: &str,
) -> Result<&'a [Digest], CoreError> {
    let nodes = digests(bytes, field)?;
    if nodes.len() > longest.saturating_add(1) {
        return Err(invalid(format!(
            "{field} must hold at most {} digests",
            longest.saturating_add(1)
        )));
    }
    Ok(nodes)
}

fn checkpoint<'a>(
    message: Option<&'a TransparencyCheckpoint>,
    field: &str,
) -> Result<Checkpoint<'a>, CoreError> {
    let message = message.ok_or_else(|| invalid(format!("{field} is required")))?;
    Ok(Checkpoint {
        log_id: &message.log_id,
        tree_size: message.tree_size,
        root_hash: digest(&message.root_hash, &format!("{field}.root_hash"))?,
    })
}

fn refusal(refusal: Refusal) -> TransparencyRefusal {
    let code = match refusal.code {
        RefusalCode::Equivocation => TransparencyRefusalCode::Equivocation,
        RefusalCode::HashMismatch => TransparencyRefusalCode::HashMismatch,
        RefusalCode::InvalidShape => TransparencyRefusalCode::InvalidShape,
        RefusalCode::MissingDependency => TransparencyRefusalCode::MissingDependency,
        RefusalCode::ObjectMismatch => TransparencyRefusalCode::ObjectMismatch,
        RefusalCode::Rollback => TransparencyRefusalCode::Rollback,
    };
    TransparencyRefusal {
        code: code.into(),
        message: refusal.message.to_owned(),
    }
}

impl TransparencyServiceHandler for TransparencyHandler {
    type Error = CoreError;

    fn merkle_root(&self, request: MerkleRootRequest) -> Result<MerkleRootResponse, Self::Error> {
        let leaves = digests(&request.leaf_hashes, "leaf_hashes")?;
        Ok(MerkleRootResponse {
            root_hash: transparency::merkle_root(leaves).to_vec(),
        })
    }

    fn merkle_node_hash(
        &self,
        request: MerkleNodeHashRequest,
    ) -> Result<MerkleNodeHashResponse, Self::Error> {
        let left = digest(&request.left_hash, "left_hash")?;
        let right = digest(&request.right_hash, "right_hash")?;
        Ok(MerkleNodeHashResponse {
            node_hash: transparency::node_hash(&left, &right).to_vec(),
        })
    }

    fn create_inclusion_proof(
        &self,
        request: CreateInclusionProofRequest,
    ) -> Result<CreateInclusionProofResponse, Self::Error> {
        use create_inclusion_proof_response::Outcome;

        let leaves = digests(&request.leaf_hashes, "leaf_hashes")?;
        let outcome = match transparency::create_inclusion_proof(leaves, request.leaf_index) {
            Ok(path) => Outcome::AuditPath(path.as_flattened().to_vec()),
            Err(refused) => Outcome::Refusal(refusal(refused)),
        };
        Ok(CreateInclusionProofResponse {
            outcome: Some(outcome),
        })
    }

    fn create_consistency_proof(
        &self,
        request: CreateConsistencyProofRequest,
    ) -> Result<CreateConsistencyProofResponse, Self::Error> {
        use create_consistency_proof_response::Outcome;

        let leaves = digests(&request.leaf_hashes, "leaf_hashes")?;
        let outcome =
            match transparency::create_consistency_proof(leaves, request.previous_tree_size) {
                Ok(nodes) => Outcome::NodeHashes(nodes.as_flattened().to_vec()),
                Err(refused) => Outcome::Refusal(refusal(refused)),
            };
        Ok(CreateConsistencyProofResponse {
            outcome: Some(outcome),
        })
    }

    fn verify_inclusion_proof(
        &self,
        request: VerifyInclusionProofRequest,
    ) -> Result<VerifyInclusionProofResponse, Self::Error> {
        use verify_inclusion_proof_response::Outcome;

        let leaf_hash = digest(&request.leaf_hash, "leaf_hash")?;
        let checkpoint = checkpoint(request.checkpoint.as_ref(), "checkpoint")?;
        let proof = request
            .proof
            .as_ref()
            .ok_or_else(|| invalid("proof is required".to_owned()))?;
        let proof = InclusionProof {
            tree_size: proof.tree_size,
            leaf_index: proof.leaf_index,
            audit_path: proof_nodes(
                &proof.audit_path,
                MAX_INCLUSION_PATH_LEN,
                "proof.audit_path",
            )?,
        };

        let outcome = match transparency::verify_inclusion(&leaf_hash, &checkpoint, &proof) {
            Ok(()) => Outcome::Accepted(TransparencyAcceptance {}),
            Err(refused) => Outcome::Refusal(refusal(refused)),
        };
        Ok(VerifyInclusionProofResponse {
            outcome: Some(outcome),
        })
    }

    fn verify_consistency_proof(
        &self,
        request: VerifyConsistencyProofRequest,
    ) -> Result<VerifyConsistencyProofResponse, Self::Error> {
        use verify_consistency_proof_response::Outcome;

        let previous = checkpoint(request.previous_checkpoint.as_ref(), "previous_checkpoint")?;
        let current = checkpoint(request.checkpoint.as_ref(), "checkpoint")?;
        let proof = request
            .proof
            .as_ref()
            .ok_or_else(|| invalid("proof is required".to_owned()))?;
        let proof = ConsistencyProof {
            previous_tree_size: proof.previous_tree_size,
            tree_size: proof.tree_size,
            node_hashes: proof_nodes(
                &proof.node_hashes,
                MAX_CONSISTENCY_PROOF_LEN,
                "proof.node_hashes",
            )?,
        };

        let outcome = match transparency::verify_consistency(&previous, &current, &proof) {
            Ok(()) => Outcome::Accepted(TransparencyAcceptance {}),
            Err(refused) => Outcome::Refusal(refusal(refused)),
        };
        Ok(VerifyConsistencyProofResponse {
            outcome: Some(outcome),
        })
    }
}

#[cfg(test)]
mod tests;
