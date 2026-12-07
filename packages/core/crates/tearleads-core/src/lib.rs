//! Pure, Sans-I/O protocol and cryptography core for Tearleads.
//!
//! This crate intentionally has no WebAssembly, JavaScript, filesystem, or
//! network dependencies. All callers communicate via explicit data types or
//! generated Protobuf RPC service dispatchers over `RpcRequest`/`RpcResponse`.

/// FIPS 203 ML-KEM-1024 and FIPS 204 ML-DSA-87 post-quantum primitives.
pub mod pqc;

use sha2::{Digest, Sha256};
use tearleads_proto::Message;
use tearleads_proto::v1::{
    CanonicalEnvelopeHashRequest, CanonicalEnvelopeHashResponse, CoreServiceHandler, ErrorCode,
    ErrorResponse, MlDsa87KeygenRequest, MlDsa87KeygenResponse, MlDsa87SignRequest,
    MlDsa87SignResponse, MlDsa87VerifyBatchRequest, MlDsa87VerifyBatchResponse,
    MlDsa87VerifyRequest, MlDsa87VerifyResponse, MlKem1024DecapsulateRequest,
    MlKem1024DecapsulateResponse, MlKem1024EncapsulateRequest, MlKem1024EncapsulateResponse,
    MlKem1024KeygenRequest, MlKem1024KeygenResponse, MlKem1024ValidatePublicKeyRequest,
    MlKem1024ValidatePublicKeyResponse, PingRequest, PingResponse, PqcServiceHandler, RpcRequest,
    RpcResponse, Sha256Request, Sha256Response, dispatch_core_service, dispatch_pqc_service,
    rpc_response,
};
use thiserror::Error;

/// Semantic version of this core crate.
pub const CORE_VERSION: &str = env!("CARGO_PKG_VERSION");

/// Domain errors produced by core operations.
#[derive(Debug, Error, PartialEq, Eq)]
pub enum CoreError {
    /// Failed to decode a Protobuf request envelope or payload.
    #[error("failed to decode request: {0}")]
    Decode(String),
    /// A request was syntactically valid Protobuf but failed domain validation.
    #[error("invalid argument: {0}")]
    InvalidArgument(String),
    /// The requested RPC method does not match any registered service.
    #[error("unimplemented method: {0}")]
    Unimplemented(String),
}

impl CoreError {
    const fn code(&self) -> ErrorCode {
        match self {
            Self::Decode(_) => ErrorCode::DecodeError,
            Self::InvalidArgument(_) => ErrorCode::InvalidArgument,
            Self::Unimplemented(_) => ErrorCode::Unimplemented,
        }
    }
}

/// Computes the SHA-256 digest of `data`.
#[must_use]
pub fn sha256_bytes(data: &[u8]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(data);
    hasher.finalize().into()
}

/// Encodes `bytes` as lowercase hexadecimal without external dependencies.
#[must_use]
pub fn encode_lower_hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len().saturating_mul(2));
    for &byte in bytes {
        let hi = usize::from(byte >> 4);
        let lo = usize::from(byte & 0x0f);
        if let (Some(&hi_ch), Some(&lo_ch)) = (HEX.get(hi), HEX.get(lo)) {
            out.push(char::from(hi_ch));
            out.push(char::from(lo_ch));
        }
    }
    out
}

/// Computes a domain-separated, length-prefixed canonical SHA-256 envelope hash.
///
/// Framing: `u32_be(domain.len()) || domain_utf8 || u32_be(version) || u64_be(payload.len()) || payload`.
/// This guarantees canonical hashing independent of Protobuf wire encoding.
///
/// # Errors
///
/// Returns [`CoreError::InvalidArgument`] if `domain` is empty, `version` is 0,
/// or `domain` exceeds `u32::MAX` bytes.
pub fn canonical_envelope_hash(
    domain: &str,
    version: u32,
    payload: &[u8],
) -> Result<[u8; 32], CoreError> {
    if domain.is_empty() {
        return Err(CoreError::InvalidArgument(
            "canonical envelope domain must not be empty".to_owned(),
        ));
    }
    if version == 0 {
        return Err(CoreError::InvalidArgument(
            "canonical envelope version must be at least 1".to_owned(),
        ));
    }

    let domain_len = u32::try_from(domain.len()).map_err(|_| {
        CoreError::InvalidArgument("canonical envelope domain length exceeds u32::MAX".to_owned())
    })?;
    let payload_len = u64::try_from(payload.len()).map_err(|_| {
        CoreError::InvalidArgument("canonical envelope payload length exceeds u64::MAX".to_owned())
    })?;

    let mut hasher = Sha256::new();
    hasher.update(domain_len.to_be_bytes());
    hasher.update(domain.as_bytes());
    hasher.update(version.to_be_bytes());
    hasher.update(payload_len.to_be_bytes());
    hasher.update(payload);
    Ok(hasher.finalize().into())
}

struct CoreHandler;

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

struct PqcHandler;

impl PqcServiceHandler for PqcHandler {
    type Error = CoreError;

    fn ml_dsa87_keygen(
        &self,
        request: MlDsa87KeygenRequest,
    ) -> Result<MlDsa87KeygenResponse, Self::Error> {
        let (public_key, secret_key) = pqc::ml_dsa87_keygen(&request.seed)?;
        Ok(MlDsa87KeygenResponse {
            public_key,
            secret_key,
        })
    }

    fn ml_dsa87_sign(
        &self,
        request: MlDsa87SignRequest,
    ) -> Result<MlDsa87SignResponse, Self::Error> {
        let signature = pqc::ml_dsa87_sign(
            &request.message,
            &request.secret_key,
            &request.randomness,
            &request.context,
            request.deterministic,
        )?;
        Ok(MlDsa87SignResponse { signature })
    }

    fn ml_dsa87_verify(
        &self,
        request: MlDsa87VerifyRequest,
    ) -> Result<MlDsa87VerifyResponse, Self::Error> {
        Ok(MlDsa87VerifyResponse {
            valid: pqc::ml_dsa87_verify(
                &request.signature,
                &request.message,
                &request.public_key,
                &request.context,
            ),
        })
    }

    fn ml_dsa87_verify_batch(
        &self,
        request: MlDsa87VerifyBatchRequest,
    ) -> Result<MlDsa87VerifyBatchResponse, Self::Error> {
        if request.items.is_empty() {
            return Err(CoreError::InvalidArgument(
                "ML-DSA-87 batch verification requires at least one item".to_owned(),
            ));
        }

        let mut results = Vec::with_capacity(request.items.len());
        let mut all_valid = true;
        for item in request.items {
            let valid = pqc::ml_dsa87_verify(
                &item.signature,
                &item.message,
                &item.public_key,
                &item.context,
            );
            if !valid {
                all_valid = false;
            }
            results.push(valid);
        }
        Ok(MlDsa87VerifyBatchResponse { all_valid, results })
    }

    fn ml_kem1024_keygen(
        &self,
        request: MlKem1024KeygenRequest,
    ) -> Result<MlKem1024KeygenResponse, Self::Error> {
        let (public_key, secret_key) = pqc::ml_kem1024_keygen(&request.seed)?;
        Ok(MlKem1024KeygenResponse {
            public_key,
            secret_key,
        })
    }

    fn ml_kem1024_encapsulate(
        &self,
        request: MlKem1024EncapsulateRequest,
    ) -> Result<MlKem1024EncapsulateResponse, Self::Error> {
        let (ciphertext, shared_secret) =
            pqc::ml_kem1024_encapsulate(&request.public_key, &request.seed)?;
        Ok(MlKem1024EncapsulateResponse {
            ciphertext,
            shared_secret,
        })
    }

    fn ml_kem1024_decapsulate(
        &self,
        request: MlKem1024DecapsulateRequest,
    ) -> Result<MlKem1024DecapsulateResponse, Self::Error> {
        let shared_secret = pqc::ml_kem1024_decapsulate(&request.ciphertext, &request.secret_key)?;
        Ok(MlKem1024DecapsulateResponse { shared_secret })
    }

    fn ml_kem1024_validate_public_key(
        &self,
        request: MlKem1024ValidatePublicKeyRequest,
    ) -> Result<MlKem1024ValidatePublicKeyResponse, Self::Error> {
        Ok(MlKem1024ValidatePublicKeyResponse {
            valid: pqc::ml_kem1024_is_valid_public_key(&request.public_key),
        })
    }
}

/// Dispatches a decoded [`RpcRequest`] through the generated Protobuf service
/// routers and returns an [`RpcResponse`].
///
/// Domain and decode errors are encoded into [`ErrorResponse`] so FFI callers
/// always receive structured, deterministic error responses instead of panics.
#[must_use]
pub fn dispatch_request(request: &RpcRequest) -> RpcResponse {
    match route_rpc(&request.method, &request.payload) {
        Ok(payload) => RpcResponse {
            result: Some(rpc_response::Result::Payload(payload)),
        },
        Err(err) => error_response(&err),
    }
}

/// Decodes a Protobuf [`RpcRequest`] from `request_bytes`, executes it, and
/// returns the encoded Protobuf [`RpcResponse`].
#[must_use]
pub fn dispatch_bytes(request_bytes: &[u8]) -> Vec<u8> {
    let response = match RpcRequest::decode(request_bytes) {
        Ok(request) => dispatch_request(&request),
        Err(err) => error_response(&CoreError::Decode(err.to_string())),
    };
    response.encode_to_vec()
}

fn route_rpc(method: &str, payload: &[u8]) -> Result<Vec<u8>, CoreError> {
    if method.is_empty() {
        return Err(CoreError::InvalidArgument(
            "RPC method must not be empty".to_owned(),
        ));
    }

    let decode_err = |err: tearleads_proto::DecodeError| CoreError::Decode(err.to_string());

    if let Some(res) = dispatch_core_service(&CoreHandler, method, payload, decode_err) {
        return res;
    }
    if let Some(res) = dispatch_pqc_service(&PqcHandler, method, payload, decode_err) {
        return res;
    }

    Err(CoreError::Unimplemented(method.to_owned()))
}

fn error_response(err: &CoreError) -> RpcResponse {
    RpcResponse {
        result: Some(rpc_response::Result::Error(ErrorResponse {
            code: err.code().into(),
            message: err.to_string(),
        })),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rpc_call<Req: Message, Resp: Message + Default>(
        method: &str,
        request: &Req,
    ) -> Result<Resp, ErrorResponse> {
        let envelope = RpcRequest {
            method: method.to_owned(),
            payload: request.encode_to_vec(),
        };
        let encoded_resp = dispatch_bytes(&envelope.encode_to_vec());
        let resp = RpcResponse::decode(encoded_resp.as_slice()).unwrap();
        match &resp.result {
            Some(rpc_response::Result::Payload(bytes)) => {
                Ok(Resp::decode(bytes.as_slice()).unwrap())
            }
            Some(rpc_response::Result::Error(err)) => Err(err.clone()),
            None => panic!("expected RpcResponse result"),
        }
    }

    #[test]
    fn sha256_matches_nist_empty_vector() {
        let digest = sha256_bytes(b"");
        assert_eq!(
            encode_lower_hex(&digest),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
    }

    #[test]
    fn canonical_envelope_hash_separates_domains_and_versions() {
        let a = canonical_envelope_hash("tearleads.envelope", 1, b"hello").unwrap();
        assert_eq!(
            encode_lower_hex(&a),
            "1a795630a2278a362a7e9cce2ef47fa0888709c418bd0aa6380249382e1b1662"
        );
        let b = canonical_envelope_hash("tearleads.envelope", 2, b"hello").unwrap();
        let c = canonical_envelope_hash("tearleads.other", 1, b"hello").unwrap();
        assert_ne!(a, b);
        assert_ne!(a, c);
        assert_ne!(b, c);
    }

    #[test]
    fn canonical_envelope_hash_rejects_empty_domain_and_zero_version() {
        let err = canonical_envelope_hash("", 1, b"hello").unwrap_err();
        assert_eq!(
            err,
            CoreError::InvalidArgument("canonical envelope domain must not be empty".to_owned())
        );
        let err_ver = canonical_envelope_hash("tearleads.envelope", 0, b"hello").unwrap_err();
        assert_eq!(
            err_ver,
            CoreError::InvalidArgument("canonical envelope version must be at least 1".to_owned())
        );
    }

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

    #[test]
    fn dispatch_bytes_returns_structured_error_on_invalid_protobuf() {
        let encoded_resp = dispatch_bytes(&[0xff, 0xff, 0xff, 0xff, 0xff]);
        let resp = RpcResponse::decode(encoded_resp.as_slice()).unwrap();
        match &resp.result {
            Some(rpc_response::Result::Error(err)) => {
                assert_eq!(err.code, i32::from(ErrorCode::DecodeError));
                assert!(err.message.contains("failed to decode request"));
            }
            other => panic!("expected decode error response, got {other:?}"),
        }
    }

    #[test]
    fn dispatch_bytes_returns_structured_error_on_empty_or_unknown_method() {
        let encoded_empty = dispatch_bytes(&[]);
        let resp_empty = RpcResponse::decode(encoded_empty.as_slice()).unwrap();
        match &resp_empty.result {
            Some(rpc_response::Result::Error(err)) => {
                assert_eq!(err.code, i32::from(ErrorCode::InvalidArgument));
                assert!(err.message.contains("method must not be empty"));
            }
            other => panic!("expected invalid argument response, got {other:?}"),
        }

        let err = rpc_call::<PingRequest, PingResponse>(
            "tearleads.core.v1.UnknownService/Nope",
            &PingRequest {
                message: String::new(),
            },
        )
        .unwrap_err();
        assert_eq!(err.code, i32::from(ErrorCode::Unimplemented));
    }

    #[test]
    fn dispatch_bytes_returns_decode_error_for_malformed_method_payload() {
        let envelope = RpcRequest {
            method: "tearleads.core.v1.CoreService/Ping".to_owned(),
            payload: vec![0xff, 0xff, 0xff, 0xff, 0xff],
        };
        let encoded_resp = dispatch_bytes(&envelope.encode_to_vec());
        let resp = RpcResponse::decode(encoded_resp.as_slice()).unwrap();
        match &resp.result {
            Some(rpc_response::Result::Error(err)) => {
                assert_eq!(err.code, i32::from(ErrorCode::DecodeError));
                assert!(err.message.contains("failed to decode request"));
            }
            other => panic!("expected decode error response, got {other:?}"),
        }
    }

    #[test]
    fn dispatch_bytes_rejects_empty_ml_dsa87_verify_batch() {
        let err = rpc_call::<MlDsa87VerifyBatchRequest, MlDsa87VerifyBatchResponse>(
            "tearleads.core.v1.PqcService/MlDsa87VerifyBatch",
            &MlDsa87VerifyBatchRequest { items: Vec::new() },
        )
        .unwrap_err();
        assert_eq!(err.code, i32::from(ErrorCode::InvalidArgument));
        assert!(err.message.contains("at least one item"));
    }
}
