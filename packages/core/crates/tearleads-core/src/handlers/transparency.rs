//! `TransparencyService`: the keying transparency log's Merkle tree, proofs,
//! `root_identity_pop` statements, and C2SP checkpoints/cosignatures.
//!
//! Digests cross as raw bytes and lists of digests as their concatenation.
//! A request the engine refuses on its merits is answered with a
//! `TransparencyRefusal` or `KeyingRefusal`; only a malformed request is an RPC
//! error.

mod c2sp_pop;

use tearleads_proto::v1::{
    CreateConsistencyProofRequest, CreateConsistencyProofResponse, CreateInclusionProofRequest,
    CreateInclusionProofResponse, MerkleNodeHashRequest, MerkleNodeHashResponse, MerkleRootRequest,
    MerkleRootResponse, ParseC2spCosignatureLineRequest, ParseC2spCosignatureLineResponse,
    Rfc6962LeafHashRequest, Rfc6962LeafHashResponse, SignRootIdentityPopRequest,
    SignRootIdentityPopResponse, SignTransparencyCheckpointRequest,
    SignTransparencyCheckpointResponse, TransparencyAcceptance, TransparencyCheckpoint,
    TransparencyHashScheme, TransparencyRefusal, TransparencyRefusalCode,
    TransparencyServiceHandler, ValidateTransparencyTrustManifestRequest,
    ValidateTransparencyTrustManifestResponse, VerifyConsistencyProofRequest,
    VerifyConsistencyProofResponse, VerifyInclusionProofRequest, VerifyInclusionProofResponse,
    VerifyRootIdentityPopRequest, VerifyRootIdentityPopResponse,
    VerifyTransparencyCheckpointRequest, VerifyTransparencyCheckpointResponse,
    create_consistency_proof_response, create_inclusion_proof_response,
    verify_consistency_proof_response, verify_inclusion_proof_response,
};

use crate::CoreError;
use crate::transparency::{
    self, Checkpoint, ConsistencyProof, Digest, InclusionProof, MAX_CONSISTENCY_PROOF_LEN,
    MAX_INCLUSION_PATH_LEN, MerkleHashScheme, Refusal, RefusalCode,
};

pub(super) struct TransparencyHandler;

pub(super) fn invalid(message: String) -> CoreError {
    CoreError::InvalidArgument(message)
}

/// Reads one digest out of a `bytes` field.
pub(super) fn digest(bytes: &[u8], field: &str) -> Result<Digest, CoreError> {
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

fn hash_scheme(wire: i32) -> Result<MerkleHashScheme, CoreError> {
    match TransparencyHashScheme::try_from(wire) {
        Ok(TransparencyHashScheme::Unspecified | TransparencyHashScheme::CanonicalJson) => {
            Ok(MerkleHashScheme::CanonicalJson)
        }
        Ok(TransparencyHashScheme::Rfc6962Binary) => Ok(MerkleHashScheme::Rfc6962Binary),
        Err(_) => Err(invalid(format!("unknown transparency hash scheme {wire}"))),
    }
}

fn leaves_and_scheme(
    leaf_hashes: &[u8],
    scheme: i32,
) -> Result<(&[Digest], MerkleHashScheme), CoreError> {
    Ok((digests(leaf_hashes, "leaf_hashes")?, hash_scheme(scheme)?))
}

fn require_proof<T>(proof: Option<&T>) -> Result<&T, CoreError> {
    proof.ok_or_else(|| invalid("proof is required".to_owned()))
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

fn map_proof_outcome<T>(
    result: Result<Vec<Digest>, Refusal>,
    ok: impl FnOnce(Vec<u8>) -> T,
    err: impl FnOnce(TransparencyRefusal) -> T,
) -> T {
    match result {
        Ok(nodes) => ok(nodes.as_flattened().to_vec()),
        Err(refused) => err(refusal(refused)),
    }
}

fn map_verify_outcome<T>(
    result: Result<(), Refusal>,
    ok: impl FnOnce(TransparencyAcceptance) -> T,
    err: impl FnOnce(TransparencyRefusal) -> T,
) -> T {
    match result {
        Ok(()) => ok(TransparencyAcceptance {}),
        Err(refused) => err(refusal(refused)),
    }
}

impl TransparencyServiceHandler for TransparencyHandler {
    type Error = CoreError;

    fn merkle_root(&self, request: MerkleRootRequest) -> Result<MerkleRootResponse, Self::Error> {
        let (leaves, scheme) = leaves_and_scheme(&request.leaf_hashes, request.scheme)?;
        Ok(MerkleRootResponse {
            root_hash: transparency::merkle_root_with_scheme(leaves, scheme).to_vec(),
        })
    }

    fn merkle_node_hash(
        &self,
        request: MerkleNodeHashRequest,
    ) -> Result<MerkleNodeHashResponse, Self::Error> {
        let scheme = hash_scheme(request.scheme)?;
        let left = digest(&request.left_hash, "left_hash")?;
        let right = digest(&request.right_hash, "right_hash")?;
        Ok(MerkleNodeHashResponse {
            node_hash: scheme.node_hash(&left, &right).to_vec(),
        })
    }

    fn rfc6962_leaf_hash(
        &self,
        request: Rfc6962LeafHashRequest,
    ) -> Result<Rfc6962LeafHashResponse, Self::Error> {
        Ok(Rfc6962LeafHashResponse {
            leaf_hash: transparency::rfc6962_leaf_hash(&request.leaf_bytes).to_vec(),
        })
    }

    fn create_inclusion_proof(
        &self,
        request: CreateInclusionProofRequest,
    ) -> Result<CreateInclusionProofResponse, Self::Error> {
        use create_inclusion_proof_response::Outcome;
        let (leaves, scheme) = leaves_and_scheme(&request.leaf_hashes, request.scheme)?;
        let res =
            transparency::create_inclusion_proof_with_scheme(leaves, request.leaf_index, scheme);
        Ok(CreateInclusionProofResponse {
            outcome: Some(map_proof_outcome(res, Outcome::AuditPath, Outcome::Refusal)),
        })
    }

    fn create_consistency_proof(
        &self,
        request: CreateConsistencyProofRequest,
    ) -> Result<CreateConsistencyProofResponse, Self::Error> {
        use create_consistency_proof_response::Outcome;
        let (leaves, scheme) = leaves_and_scheme(&request.leaf_hashes, request.scheme)?;
        let res = transparency::create_consistency_proof_with_scheme(
            leaves,
            request.previous_tree_size,
            scheme,
        );
        Ok(CreateConsistencyProofResponse {
            outcome: Some(map_proof_outcome(
                res,
                Outcome::NodeHashes,
                Outcome::Refusal,
            )),
        })
    }

    fn verify_inclusion_proof(
        &self,
        request: VerifyInclusionProofRequest,
    ) -> Result<VerifyInclusionProofResponse, Self::Error> {
        use verify_inclusion_proof_response::Outcome;
        let scheme = hash_scheme(request.scheme)?;
        let leaf_hash = digest(&request.leaf_hash, "leaf_hash")?;
        let checkpoint = checkpoint(request.checkpoint.as_ref(), "checkpoint")?;
        let raw_proof = require_proof(request.proof.as_ref())?;
        let proof = InclusionProof {
            tree_size: raw_proof.tree_size,
            leaf_index: raw_proof.leaf_index,
            audit_path: proof_nodes(
                &raw_proof.audit_path,
                MAX_INCLUSION_PATH_LEN,
                "proof.audit_path",
            )?,
        };
        let res =
            transparency::verify_inclusion_with_scheme(&leaf_hash, &checkpoint, &proof, scheme);
        Ok(VerifyInclusionProofResponse {
            outcome: Some(map_verify_outcome(res, Outcome::Accepted, Outcome::Refusal)),
        })
    }

    fn verify_consistency_proof(
        &self,
        request: VerifyConsistencyProofRequest,
    ) -> Result<VerifyConsistencyProofResponse, Self::Error> {
        use verify_consistency_proof_response::Outcome;
        let scheme = hash_scheme(request.scheme)?;
        let previous = checkpoint(request.previous_checkpoint.as_ref(), "previous_checkpoint")?;
        let current = checkpoint(request.checkpoint.as_ref(), "checkpoint")?;
        let raw_proof = require_proof(request.proof.as_ref())?;
        let proof = ConsistencyProof {
            previous_tree_size: raw_proof.previous_tree_size,
            tree_size: raw_proof.tree_size,
            node_hashes: proof_nodes(
                &raw_proof.node_hashes,
                MAX_CONSISTENCY_PROOF_LEN,
                "proof.node_hashes",
            )?,
        };
        let res = transparency::verify_consistency_with_scheme(&previous, &current, &proof, scheme);
        Ok(VerifyConsistencyProofResponse {
            outcome: Some(map_verify_outcome(res, Outcome::Accepted, Outcome::Refusal)),
        })
    }

    fn sign_root_identity_pop(
        &self,
        request: SignRootIdentityPopRequest,
    ) -> Result<SignRootIdentityPopResponse, Self::Error> {
        Ok(c2sp_pop::handle_sign_root_identity_pop(&request))
    }

    fn verify_root_identity_pop(
        &self,
        request: VerifyRootIdentityPopRequest,
    ) -> Result<VerifyRootIdentityPopResponse, Self::Error> {
        Ok(c2sp_pop::handle_verify_root_identity_pop(&request))
    }

    fn sign_transparency_checkpoint(
        &self,
        request: SignTransparencyCheckpointRequest,
    ) -> Result<SignTransparencyCheckpointResponse, Self::Error> {
        c2sp_pop::handle_sign_transparency_checkpoint(&request)
    }

    fn verify_transparency_checkpoint(
        &self,
        request: VerifyTransparencyCheckpointRequest,
    ) -> Result<VerifyTransparencyCheckpointResponse, Self::Error> {
        c2sp_pop::handle_verify_transparency_checkpoint(&request)
    }

    fn parse_c2sp_cosignature_line(
        &self,
        request: ParseC2spCosignatureLineRequest,
    ) -> Result<ParseC2spCosignatureLineResponse, Self::Error> {
        c2sp_pop::handle_parse_c2sp_cosignature_line(&request)
    }

    fn validate_transparency_trust_manifest(
        &self,
        request: ValidateTransparencyTrustManifestRequest,
    ) -> Result<ValidateTransparencyTrustManifestResponse, Self::Error> {
        c2sp_pop::handle_validate_transparency_trust_manifest(&request)
    }
}

#[cfg(test)]
mod c2sp_pop_tests;
#[cfg(test)]
mod rfc6962_tests;
#[cfg(test)]
mod tests;
