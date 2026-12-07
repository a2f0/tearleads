//! `CoreService`: diagnostics and canonical hashing.

use tearleads_proto::v1::{
    CanonicalEnvelopeHashRequest, CanonicalEnvelopeHashResponse, CoreServiceHandler, PingRequest,
    PingResponse, Sha256Request, Sha256Response,
};

use crate::canonical::canonical_envelope_hash;
use crate::hash::sha256_bytes;
use crate::{CORE_VERSION, CoreError, encode_lower_hex};

pub(super) struct CoreHandler;

impl CoreServiceHandler for CoreHandler {
    type Error = CoreError;

    fn ping(&self, request: PingRequest) -> Result<PingResponse, Self::Error> {
        Ok(PingResponse {
            message: request.message,
            core_version: CORE_VERSION.to_owned(),
        })
    }

    fn sha256(&self, request: Sha256Request) -> Result<Sha256Response, Self::Error> {
        let digest = sha256_bytes(&request.data);
        Ok(Sha256Response {
            hex: encode_lower_hex(&digest),
            digest: digest.to_vec(),
        })
    }

    fn canonical_envelope_hash(
        &self,
        request: CanonicalEnvelopeHashRequest,
    ) -> Result<CanonicalEnvelopeHashResponse, Self::Error> {
        let digest = canonical_envelope_hash(&request.domain, request.version, &request.payload)?;
        Ok(CanonicalEnvelopeHashResponse {
            hex: encode_lower_hex(&digest),
            digest: digest.to_vec(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::handlers::testing::rpc_call;

    #[test]
    fn dispatch_bytes_handles_ping_round_trip() {
        let resp: PingResponse = rpc_call(
            "tearleads.core.v1.CoreService/Ping",
            &PingRequest {
                message: "hello wasm".to_owned(),
            },
        )
        .unwrap();
        assert_eq!(resp.message, "hello wasm");
        assert_eq!(resp.core_version, CORE_VERSION);
    }
}
