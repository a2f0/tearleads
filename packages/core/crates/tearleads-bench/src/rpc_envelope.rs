//! Encoding and checking of the `tearleads.core.v1` RPC envelope every
//! dispatcher in the workspace speaks: an `RpcRequest` in, an `RpcResponse`
//! carrying a payload or an error out.

use tearleads_proto::Message;
use tearleads_proto::v1::{RpcRequest, RpcResponse, rpc_response};

/// Protobuf wire tag for `RpcResponse.payload` (field 1, length-delimited = `(1 << 3) | 2`).
const RPC_RESPONSE_PAYLOAD_TAG: u8 = 0x0a;

/// Encodes one `RpcRequest` envelope calling `method` with `request`.
pub(crate) fn encode_envelope<Req: Message>(method: &str, request: &Req) -> Vec<u8> {
    RpcRequest {
        method: method.to_owned(),
        payload: request.encode_to_vec(),
    }
    .encode_to_vec()
}

/// Fails unless `response` is an encoded `RpcResponse` carrying a payload.
///
/// Checks one byte on the success path, so a timed operation can prove it did
/// not measure an error response without paying for a decode.
///
/// # Errors
/// Returns the decoded error response, or a decode failure.
pub(crate) fn expect_payload(response: &[u8]) -> Result<(), String> {
    if response.first() == Some(&RPC_RESPONSE_PAYLOAD_TAG) {
        return Ok(());
    }
    let decoded =
        RpcResponse::decode(response).map_err(|err| format!("invalid RpcResponse: {err}"))?;
    Err(format!("expected an RpcResponse payload, got {decoded:?}"))
}

/// Decodes the payload of an encoded `RpcResponse` as `Resp`.
///
/// # Errors
/// Returns the dispatcher's error response, or a decode failure.
pub(crate) fn decode_payload<Resp: Message + Default>(response: &[u8]) -> Result<Resp, String> {
    let mut envelope =
        RpcResponse::decode(response).map_err(|err| format!("invalid RpcResponse: {err}"))?;
    match envelope.result.take() {
        Some(rpc_response::Result::Payload(bytes)) => {
            Resp::decode(bytes.as_slice()).map_err(|err| format!("invalid payload: {err}"))
        }
        other => Err(format!("expected an RpcResponse payload, got {other:?}")),
    }
}
