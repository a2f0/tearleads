//! Pure, Sans-I/O protocol and cryptography core for Tearleads.
//!
//! This crate intentionally has no WebAssembly, JavaScript, filesystem, or
//! network dependencies. All callers communicate via explicit data types or
//! length-delimited Protobuf request/response envelopes.

/// FIPS 203 ML-KEM-1024 and FIPS 204 ML-DSA-87 post-quantum primitives.
pub mod pqc;

use sha2::{Digest, Sha256};
use tearleads_proto::Message;
use tearleads_proto::v1::{
    CanonicalEnvelopeHashRequest, CanonicalEnvelopeHashResponse, CoreRequest, CoreResponse,
    ErrorCode, ErrorResponse, MlDsa87KeygenRequest, MlDsa87KeygenResponse, MlDsa87SignRequest,
    MlDsa87SignResponse, MlDsa87VerifyBatchRequest, MlDsa87VerifyBatchResponse,
    MlDsa87VerifyRequest, MlDsa87VerifyResponse, MlKem1024DecapsulateRequest,
    MlKem1024DecapsulateResponse, MlKem1024EncapsulateRequest, MlKem1024EncapsulateResponse,
    MlKem1024KeygenRequest, MlKem1024KeygenResponse, MlKem1024ValidatePublicKeyRequest,
    MlKem1024ValidatePublicKeyResponse, PingRequest, PingResponse, Sha256Request, Sha256Response,
    core_request, core_response,
};
use thiserror::Error;

/// Semantic version of this core crate.
pub const CORE_VERSION: &str = env!("CARGO_PKG_VERSION");

/// Domain errors produced by core operations.
#[derive(Debug, Error, PartialEq, Eq)]
pub enum CoreError {
    /// Failed to decode a Protobuf request envelope.
    #[error("failed to decode request: {0}")]
    Decode(String),
    /// A request was syntactically valid Protobuf but failed domain validation.
    #[error("invalid argument: {0}")]
    InvalidArgument(String),
}

impl CoreError {
    const fn code(&self) -> ErrorCode {
        match self {
            Self::Decode(_) => ErrorCode::DecodeError,
            Self::InvalidArgument(_) => ErrorCode::InvalidArgument,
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
/// Returns [`CoreError::InvalidArgument`] if `domain` is empty or exceeds `u32::MAX` bytes.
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

/// Dispatches a decoded [`CoreRequest`] and returns a [`CoreResponse`].
///
/// Domain errors are encoded into [`ErrorResponse`] so FFI callers always receive
/// structured, deterministic error responses instead of exceptions or panics.
#[must_use]
pub fn dispatch_request(request: CoreRequest) -> CoreResponse {
    match handle_request(request) {
        Ok(payload) => CoreResponse {
            payload: Some(payload),
        },
        Err(err) => error_response(&err),
    }
}

/// Decodes a Protobuf [`CoreRequest`] from `request_bytes`, executes it, and returns
/// the encoded Protobuf [`CoreResponse`].
#[must_use]
pub fn dispatch_bytes(request_bytes: &[u8]) -> Vec<u8> {
    let response = match CoreRequest::decode(request_bytes) {
        Ok(request) => dispatch_request(request),
        Err(err) => error_response(&CoreError::Decode(err.to_string())),
    };
    response.encode_to_vec()
}

fn handle_request(request: CoreRequest) -> Result<core_response::Payload, CoreError> {
    let Some(payload) = request.payload else {
        return Err(CoreError::InvalidArgument(
            "request payload must be set".to_owned(),
        ));
    };

    match payload {
        core_request::Payload::Ping(PingRequest { message }) => {
            Ok(core_response::Payload::Ping(PingResponse {
                message,
                core_version: CORE_VERSION.to_owned(),
            }))
        }
        core_request::Payload::Sha256(Sha256Request { data }) => {
            let digest = sha256_bytes(&data);
            Ok(core_response::Payload::Sha256(Sha256Response {
                hex: encode_lower_hex(&digest),
                digest: digest.to_vec(),
            }))
        }
        core_request::Payload::CanonicalEnvelopeHash(CanonicalEnvelopeHashRequest {
            domain,
            version,
            payload,
        }) => {
            let digest = canonical_envelope_hash(&domain, version, &payload)?;
            Ok(core_response::Payload::CanonicalEnvelopeHash(
                CanonicalEnvelopeHashResponse {
                    hex: encode_lower_hex(&digest),
                    digest: digest.to_vec(),
                },
            ))
        }
        core_request::Payload::MlDsa87Keygen(req) => handle_ml_dsa87_keygen(req),
        core_request::Payload::MlDsa87Sign(req) => handle_ml_dsa87_sign(req),
        core_request::Payload::MlDsa87Verify(req) => Ok(handle_ml_dsa87_verify(req)),
        core_request::Payload::MlDsa87VerifyBatch(req) => handle_ml_dsa87_verify_batch(req),
        core_request::Payload::MlKem1024Keygen(req) => handle_ml_kem1024_keygen(req),
        core_request::Payload::MlKem1024Encapsulate(req) => handle_ml_kem1024_encapsulate(req),
        core_request::Payload::MlKem1024Decapsulate(req) => handle_ml_kem1024_decapsulate(req),
        core_request::Payload::MlKem1024ValidatePublicKey(req) => {
            Ok(handle_ml_kem1024_validate_public_key(req))
        }
    }
}

fn handle_ml_dsa87_keygen(
    MlDsa87KeygenRequest { seed }: MlDsa87KeygenRequest,
) -> Result<core_response::Payload, CoreError> {
    let (public_key, secret_key) = pqc::ml_dsa87_keygen(&seed)?;
    Ok(core_response::Payload::MlDsa87Keygen(
        MlDsa87KeygenResponse {
            public_key,
            secret_key,
        },
    ))
}

fn handle_ml_dsa87_sign(
    MlDsa87SignRequest {
        message,
        secret_key,
        randomness,
        context,
        deterministic,
    }: MlDsa87SignRequest,
) -> Result<core_response::Payload, CoreError> {
    let signature =
        pqc::ml_dsa87_sign(&message, &secret_key, &randomness, &context, deterministic)?;
    Ok(core_response::Payload::MlDsa87Sign(MlDsa87SignResponse {
        signature,
    }))
}

fn handle_ml_dsa87_verify(
    MlDsa87VerifyRequest {
        signature,
        message,
        public_key,
        context,
    }: MlDsa87VerifyRequest,
) -> core_response::Payload {
    core_response::Payload::MlDsa87Verify(MlDsa87VerifyResponse {
        valid: pqc::ml_dsa87_verify(&signature, &message, &public_key, &context),
    })
}

fn handle_ml_dsa87_verify_batch(
    MlDsa87VerifyBatchRequest { items }: MlDsa87VerifyBatchRequest,
) -> Result<core_response::Payload, CoreError> {
    if items.is_empty() {
        return Err(CoreError::InvalidArgument(
            "ML-DSA-87 batch verification requires at least one item".to_owned(),
        ));
    }

    let mut results = Vec::with_capacity(items.len());
    let mut all_valid = true;
    for item in items {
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
    Ok(core_response::Payload::MlDsa87VerifyBatch(
        MlDsa87VerifyBatchResponse { all_valid, results },
    ))
}

fn handle_ml_kem1024_keygen(
    MlKem1024KeygenRequest { seed }: MlKem1024KeygenRequest,
) -> Result<core_response::Payload, CoreError> {
    let (public_key, secret_key) = pqc::ml_kem1024_keygen(&seed)?;
    Ok(core_response::Payload::MlKem1024Keygen(
        MlKem1024KeygenResponse {
            public_key,
            secret_key,
        },
    ))
}

fn handle_ml_kem1024_encapsulate(
    MlKem1024EncapsulateRequest { public_key, seed }: MlKem1024EncapsulateRequest,
) -> Result<core_response::Payload, CoreError> {
    let (ciphertext, shared_secret) = pqc::ml_kem1024_encapsulate(&public_key, &seed)?;
    Ok(core_response::Payload::MlKem1024Encapsulate(
        MlKem1024EncapsulateResponse {
            ciphertext,
            shared_secret,
        },
    ))
}

fn handle_ml_kem1024_decapsulate(
    MlKem1024DecapsulateRequest {
        ciphertext,
        secret_key,
    }: MlKem1024DecapsulateRequest,
) -> Result<core_response::Payload, CoreError> {
    let shared_secret = pqc::ml_kem1024_decapsulate(&ciphertext, &secret_key)?;
    Ok(core_response::Payload::MlKem1024Decapsulate(
        MlKem1024DecapsulateResponse { shared_secret },
    ))
}

fn handle_ml_kem1024_validate_public_key(
    MlKem1024ValidatePublicKeyRequest { public_key }: MlKem1024ValidatePublicKeyRequest,
) -> core_response::Payload {
    core_response::Payload::MlKem1024ValidatePublicKey(MlKem1024ValidatePublicKeyResponse {
        valid: pqc::ml_kem1024_is_valid_public_key(&public_key),
    })
}

fn error_response(err: &CoreError) -> CoreResponse {
    CoreResponse {
        payload: Some(core_response::Payload::Error(ErrorResponse {
            code: err.code().into(),
            message: err.to_string(),
        })),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
    fn canonical_envelope_hash_rejects_empty_domain() {
        let err = canonical_envelope_hash("", 1, b"hello").unwrap_err();
        assert_eq!(
            err,
            CoreError::InvalidArgument("canonical envelope domain must not be empty".to_owned())
        );
    }

    #[test]
    fn dispatch_bytes_handles_ping_round_trip() {
        let req = CoreRequest {
            payload: Some(core_request::Payload::Ping(PingRequest {
                message: "hello wasm".to_owned(),
            })),
        };
        let encoded_resp = dispatch_bytes(&req.encode_to_vec());
        let resp = CoreResponse::decode(encoded_resp.as_slice()).unwrap();
        assert_eq!(
            resp.payload,
            Some(core_response::Payload::Ping(PingResponse {
                message: "hello wasm".to_owned(),
                core_version: CORE_VERSION.to_owned(),
            }))
        );
    }

    #[test]
    fn dispatch_bytes_returns_structured_error_on_invalid_protobuf() {
        let encoded_resp = dispatch_bytes(&[0xff, 0xff, 0xff, 0xff, 0xff]);
        let resp = CoreResponse::decode(encoded_resp.as_slice()).unwrap();
        match resp.payload {
            Some(core_response::Payload::Error(err)) => {
                assert_eq!(err.code, i32::from(ErrorCode::DecodeError));
                assert!(err.message.contains("failed to decode request"));
            }
            other => panic!("expected decode error response, got {other:?}"),
        }
    }

    #[test]
    fn dispatch_bytes_returns_structured_error_on_missing_payload() {
        let encoded_resp = dispatch_bytes(&[]);
        let resp = CoreResponse::decode(encoded_resp.as_slice()).unwrap();
        match resp.payload {
            Some(core_response::Payload::Error(err)) => {
                assert_eq!(err.code, i32::from(ErrorCode::InvalidArgument));
                assert!(err.message.contains("request payload must be set"));
            }
            other => panic!("expected invalid argument response, got {other:?}"),
        }
    }

    #[test]
    fn dispatch_bytes_rejects_empty_ml_dsa87_verify_batch() {
        let req = CoreRequest {
            payload: Some(core_request::Payload::MlDsa87VerifyBatch(
                MlDsa87VerifyBatchRequest { items: Vec::new() },
            )),
        };
        let encoded_resp = dispatch_bytes(&req.encode_to_vec());
        let resp = CoreResponse::decode(encoded_resp.as_slice()).unwrap();
        match resp.payload {
            Some(core_response::Payload::Error(err)) => {
                assert_eq!(err.code, i32::from(ErrorCode::InvalidArgument));
                assert!(err.message.contains("at least one item"));
            }
            other => panic!("expected invalid argument response, got {other:?}"),
        }
    }
}
