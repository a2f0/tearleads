//! Checks of the `tearleads.core.v1` RPC envelope that every
//! dispatcher in the workspace speaks: an `RpcRequest` in, an `RpcResponse`
//! carrying a payload or an error out.

use tearleads_proto::Message;
use tearleads_proto::v1::RpcResponse;

/// Protobuf wire tag for `RpcResponse.payload` (field 1, length-delimited = `(1 << 3) | 2`).
const RPC_RESPONSE_PAYLOAD_TAG: u8 = 0x0a;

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
    tearleads_proto::decode_rpc_response(response)?
        .map_err(|err| format!("expected an RpcResponse payload, got {err:?}"))
}
