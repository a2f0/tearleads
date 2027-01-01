//! RPC handlers: one file per Protobuf service, plus the method router and
//! what the keying handlers share: how a `request` is held to its bounds and
//! how an `answer` is written.
//!
//! Adding a service takes one `mod` line and one line in the `route_services!`
//! table below. Keep both lists alphabetical so parallel changes stay apart.

mod answer;
mod canonical;
mod core;
mod envelope;
mod hash;
mod identity;
mod keying_container;
mod keying_document;
mod keying_principal;
mod keying_user_device;
mod pqc;
mod request;
mod transparency;

use tearleads_proto::{DecodeError, dispatch_unary_rpc, require_rpc_method, v1 as proto};

use crate::CoreError;

/// Tries each `generated dispatcher => handler` pair in order and returns the
/// first service's result for `method`.
macro_rules! route_services {
    ($method:ident, $payload:ident; $($dispatch:ident => $handler:expr,)+) => {
        $(
            let on_decode_error = |err: DecodeError| CoreError::Decode(err.to_string());
            if let Some(result) = proto::$dispatch(&$handler, $method, $payload, on_decode_error) {
                return result;
            }
        )+
    };
}

/// Routes one RPC to the service that owns `method` and returns the encoded
/// response message.
pub(crate) fn route_rpc(method: &str, payload: &[u8]) -> Result<Vec<u8>, CoreError> {
    require_rpc_method(method, CoreError::InvalidArgument)?;

    route_services!(method, payload;
        dispatch_canonical_service => canonical::CanonicalHandler,
        dispatch_container_keying_service => keying_container::ContainerKeyingHandler,
        dispatch_core_service => core::CoreHandler,
        dispatch_document_keying_service => keying_document::DocumentKeyingHandler,
        dispatch_envelope_service => envelope::EnvelopeHandler,
        dispatch_hash_service => hash::HashHandler,
        dispatch_identity_service => identity::IdentityHandler,
        dispatch_pqc_service => pqc::PqcHandler,
        dispatch_principal_keying_service => keying_principal::PrincipalKeyingHandler,
        dispatch_transparency_service => transparency::TransparencyHandler,
        dispatch_user_device_state_service => keying_user_device::UserDeviceStateHandler,
    );

    Err(CoreError::Unimplemented(method.to_owned()))
}

/// Routes only the browser/renderer page-helper subset of `tearleads.core.v1.*`.
///
/// Leaving PQC, envelope, canonical JSON/signer, HMAC, streaming SHA-256,
/// keying verification, transparency, and seed-phrase key-derivation handlers
/// unreferenced allows LTO and `wasm-opt` to strip them completely from the
/// slim page WASM bundle.
pub(crate) fn route_page_rpc(method: &str, payload: &[u8]) -> Result<Vec<u8>, CoreError> {
    use proto::{
        CoreServiceHandler as _, HashServiceHandler as _, IdentityServiceHandler as _,
        UserDeviceStateServiceHandler as _,
    };

    require_rpc_method(method, CoreError::InvalidArgument)?;

    macro_rules! page_match {
        ($($name:literal => $handler:expr, $op:ident);+ $(;)?) => {
            match method {
                $($name => dispatch_unary_rpc(payload, |req| ($handler).$op(req), CoreError::Decode),)+
                _ => Err(CoreError::Unimplemented(method.to_owned())),
            }
        };
    }

    page_match! {
        "tearleads.core.v1.CoreService/Ping" => core::CoreHandler, ping;
        "tearleads.core.v1.HashService/Sha256" => hash::HashHandler, sha256;
        "tearleads.core.v1.IdentityService/NormalizeSeedPhrase" => identity::IdentityHandler, normalize_seed_phrase;
        "tearleads.core.v1.IdentityService/ValidateSeedPhrase" => identity::IdentityHandler, validate_seed_phrase;
        "tearleads.core.v1.IdentityService/UserIdentityBundleFingerprint" => identity::IdentityHandler, user_identity_bundle_fingerprint;
        "tearleads.core.v1.UserDeviceStateService/ParseDevicePairingToken" => keying_user_device::UserDeviceStateHandler, parse_device_pairing_token;
    }
}

#[cfg(test)]
mod keying_digest_tests;
#[cfg(test)]
pub(crate) mod vector_fixtures;

/// Shared helpers for handler tests.
#[cfg(test)]
pub(crate) mod testing {
    use tearleads_proto::Message;
    use tearleads_proto::v1::{
        ArtifactJson, ErrorCode, ErrorResponse, JsValueKind, JsValueNote, KeyingErrorKind,
        KeyingRefusal, KeyingVerificationCode, RpcRequest, RpcResponse, rpc_response,
    };

    use crate::dispatch_bytes;

    /// An artifact whose JSON text says all of it.
    pub(crate) fn artifact(json: &str) -> ArtifactJson {
        ArtifactJson {
            json: json.to_owned(),
            notes: Vec::new(),
        }
    }

    /// An artifact with one value its JSON text holds a stand-in for.
    /// `utf16` is the code units of a string with a lone surrogate, and empty
    /// for a value of any other kind.
    pub(crate) fn noted_artifact(
        json: &str,
        path: &[&str],
        kind: JsValueKind,
        utf16: &[u16],
    ) -> ArtifactJson {
        ArtifactJson {
            json: json.to_owned(),
            notes: vec![JsValueNote {
                path: path.iter().map(|segment| (*segment).to_owned()).collect(),
                kind: kind.into(),
                utf16: utf16.iter().flat_map(|unit| unit.to_be_bytes()).collect(),
            }],
        }
    }

    /// Asserts `refusal` is the `KeyingVerificationError` of `code` and
    /// `message`.
    pub(crate) fn assert_verification_refusal(
        refusal: &KeyingRefusal,
        code: KeyingVerificationCode,
        message: &str,
    ) {
        assert_eq!(refusal.kind, i32::from(KeyingErrorKind::Verification));
        assert_eq!(refusal.code, i32::from(code));
        assert_eq!(refusal.policy_code, 0);
        assert_eq!(refusal.message, message);
    }

    /// Asserts a response's outcome is its refusal case, `$case`, and holds the
    /// `KeyingVerificationError` of `$code` and `$message`.
    macro_rules! assert_refused {
        ($outcome:expr, $case:path, $code:expr, $message:expr $(,)?) => {
            match $outcome {
                Some($case(refusal)) => $crate::handlers::testing::assert_verification_refusal(
                    &refusal, $code, $message,
                ),
                other => panic!("expected a refusal, got {other:?}"),
            }
        };
    }
    pub(crate) use assert_refused;

    /// Asserts `error` is the RPC error of a request that is not well-formed.
    pub(crate) fn assert_malformed(error: &ErrorResponse, message: &str) {
        assert_eq!(error.code, i32::from(ErrorCode::InvalidArgument));
        assert_eq!(error.message, format!("invalid argument: {message}"));
    }

    /// Asserts a method reads the artifact its request names `field` as one:
    /// it must be there, be canonical JSON, and have notes that fit it.
    /// `accepted` is the text of an artifact the method accepts.
    pub(crate) fn assert_reads_an_artifact<Answer: std::fmt::Debug>(
        call: impl Fn(Option<ArtifactJson>) -> Result<Answer, ErrorResponse>,
        field: &str,
        accepted: &str,
    ) {
        assert_malformed(&call(None).unwrap_err(), &format!("{field} is required"));
        let unread = call(Some(artifact("{"))).unwrap_err();
        let problem = format!("{field} is not canonical JSON");
        assert!(unread.message.contains(&problem));
        let misfit = noted_artifact(accepted, &["nowhere"], JsValueKind::Undefined, &[]);
        assert_malformed(
            &call(Some(misfit)).unwrap_err(),
            &format!("{field} has a note that does not fit its JSON text"),
        );
    }

    /// Sends `request` to `method` through the full encoded RPC path.
    pub(crate) fn rpc_call<Req: Message, Resp: Message + Default>(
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
}

#[cfg(test)]
mod tests {
    use tearleads_proto::Message as _;
    use tearleads_proto::v1::{
        ErrorCode, PingRequest, PingResponse, RpcRequest, RpcResponse, rpc_response,
    };

    use super::testing::rpc_call;
    use crate::dispatch_bytes;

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
}
