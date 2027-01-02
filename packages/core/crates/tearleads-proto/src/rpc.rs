//! The RPC envelope that every dispatcher of the core speaks: an encoded [`v1::RpcRequest`] in, and
//! an encoded [`v1::RpcResponse`] with a payload or an error out.

use crate::{Message, v1};

/// Rejects an empty Protobuf RPC method name with `on_empty`.
///
/// # Errors
/// Returns `on_empty` when `method` is empty.
pub fn require_rpc_method<E>(method: &str, on_empty: fn(String) -> E) -> Result<(), E> {
    if method.is_empty() {
        return Err(on_empty("RPC method must not be empty".to_owned()));
    }
    Ok(())
}

/// Decodes one Protobuf request payload, runs `handler`, and encodes its
/// response message.
///
/// # Errors
/// Returns the mapped decode error when `payload` is malformed, or the error
/// produced by `handler`.
pub fn dispatch_unary_rpc<Req, Resp, E, F>(
    payload: &[u8],
    handler: F,
    on_decode_error: fn(String) -> E,
) -> Result<Vec<u8>, E>
where
    Req: Message + Default,
    Resp: Message,
    F: FnOnce(Req) -> Result<Resp, E>,
{
    let request = Req::decode(payload).map_err(|err| on_decode_error(err.to_string()))?;
    Ok(handler(request)?.encode_to_vec())
}

/// Encodes a handler result into an [`v1::RpcResponse`].
#[must_use]
pub fn encode_rpc_result<E: ::core::fmt::Display>(
    result: Result<Vec<u8>, E>,
    code_of: fn(&E) -> v1::ErrorCode,
) -> v1::RpcResponse {
    match result {
        Ok(payload) => v1::RpcResponse {
            result: Some(v1::rpc_response::Result::Payload(payload)),
        },
        Err(err) => v1::RpcResponse {
            result: Some(v1::rpc_response::Result::Error(v1::ErrorResponse {
                code: code_of(&err).into(),
                message: err.to_string(),
            })),
        },
    }
}

/// Decodes the [`v1::RpcRequest`] in `request_bytes`, has `route` answer it, and encodes the
/// answer. Bytes that are not a request are answered with `DECODE_ERROR`.
#[must_use]
pub fn dispatch_encoded_rpc(
    request_bytes: &[u8],
    route: fn(&v1::RpcRequest) -> v1::RpcResponse,
) -> Vec<u8> {
    let response = match v1::RpcRequest::decode(request_bytes) {
        Ok(request) => route(&request),
        Err(err) => encode_rpc_result(Err(format!("failed to decode request: {err}")), |_| {
            v1::ErrorCode::DecodeError
        }),
    };
    response.encode_to_vec()
}

/// Encodes the [`v1::RpcRequest`] that calls `method` with `request`.
#[must_use]
pub fn encode_rpc_request<Req: Message>(method: &str, request: &Req) -> Vec<u8> {
    v1::RpcRequest {
        method: method.to_owned(),
        payload: request.encode_to_vec(),
    }
    .encode_to_vec()
}

/// Decodes an encoded [`v1::RpcResponse`] into what the service answered: its response message,
/// or the error that it refused with.
///
/// # Errors
/// Returns why `response` is not an answer with a `Resp`.
pub fn decode_rpc_response<Resp: Message + Default>(
    response: &[u8],
) -> Result<Result<Resp, v1::ErrorResponse>, String> {
    let response =
        v1::RpcResponse::decode(response).map_err(|err| format!("invalid RpcResponse: {err}"))?;
    match &response.result {
        Some(v1::rpc_response::Result::Payload(payload)) => Resp::decode(payload.as_slice())
            .map(Ok)
            .map_err(|err| format!("invalid payload: {err}")),
        Some(v1::rpc_response::Result::Error(err)) => Ok(Err(err.clone())),
        None => Err("empty RpcResponse".to_owned()),
    }
}

/// Calls `method` through `dispatch`, as a host does, and decodes the answer.
///
/// # Errors
/// Returns why the bytes from `dispatch` are not an answer with a `Resp`.
pub fn call_rpc<Req: Message, Resp: Message + Default>(
    dispatch: impl FnOnce(&[u8]) -> Vec<u8>,
    method: &str,
    request: &Req,
) -> Result<Result<Resp, v1::ErrorResponse>, String> {
    decode_rpc_response(&dispatch(&encode_rpc_request(method, request)))
}

#[cfg(test)]
#[path = "rpc_tests.rs"]
mod tests;
