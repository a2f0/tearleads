//! `ContainerKeyingService`: access events and manifests, container access
//! manifests, and container key-encryption-key state.
//!
//! An untrusted artifact arrives as an `ArtifactJson` and is read with
//! [`read_artifact`]. A refusal is an answer, carried in the response; only a
//! request that is not well-formed is an RPC error.

use tearleads_proto::v1::{
    ContainerAccessStructuralHashRequest, ContainerAccessStructuralHashResponse,
    ContainerKeyingServiceHandler, container_access_structural_hash_response,
};

use crate::CoreError;
use crate::keying::{container, read_artifact};

pub(super) struct ContainerKeyingHandler;

impl ContainerKeyingServiceHandler for ContainerKeyingHandler {
    type Error = CoreError;

    fn container_access_structural_hash(
        &self,
        request: ContainerAccessStructuralHashRequest,
    ) -> Result<ContainerAccessStructuralHashResponse, Self::Error> {
        use container_access_structural_hash_response::Outcome;
        let answer = read_artifact(
            request.structural.as_ref(),
            "structural",
            container::container_access_structural_hash,
        )?;
        Ok(ContainerAccessStructuralHashResponse {
            outcome: Some(match answer {
                Ok(digest) => Outcome::Digest(digest.to_vec()),
                Err(refusal) => Outcome::Refusal(refusal.into()),
            }),
        })
    }
}

// Directory names take no underscore here, so the tests sit beside this file.
#[cfg(test)]
#[path = "keying_container_tests.rs"]
mod tests;
