//! `PrincipalKeyingService`: principal states, principal policies and their
//! history, and organization authorizations.
//!
//! An untrusted artifact arrives as an `ArtifactJson` and is read with
//! [`read_artifact`]. A refusal is an answer, carried in the response; only a
//! request that is not well-formed is an RPC error.

use tearleads_proto::v1::{
    PrincipalHistoryIndexLeafRequest, PrincipalHistoryIndexLeafResponse,
    PrincipalKeyingServiceHandler, principal_history_index_leaf_response,
};

use crate::CoreError;
use crate::keying::{principal, read_artifact};

pub(super) struct PrincipalKeyingHandler;

impl PrincipalKeyingServiceHandler for PrincipalKeyingHandler {
    type Error = CoreError;

    fn principal_history_index_leaf(
        &self,
        request: PrincipalHistoryIndexLeafRequest,
    ) -> Result<PrincipalHistoryIndexLeafResponse, Self::Error> {
        use principal_history_index_leaf_response::Outcome;
        let answer = read_artifact(
            request.state.as_ref(),
            "state",
            principal::history_index_leaf,
        )?;
        Ok(PrincipalHistoryIndexLeafResponse {
            outcome: Some(match answer {
                Ok(digest) => Outcome::Digest(digest.to_vec()),
                Err(refusal) => Outcome::Refusal(refusal.into()),
            }),
        })
    }
}

// Directory names take no underscore here, so the tests sit beside this file.
#[cfg(test)]
#[path = "keying_principal_tests.rs"]
mod tests;
