//! Calls the RPCs of this crate in its tests, in the encoded form that hosts use.

use tearleads_proto::Message;
use tearleads_proto::v1::ErrorResponse;

use crate::dispatch_bytes;

/// The answer of `method`, which must not refuse.
#[track_caller]
pub(crate) fn call_rpc<Req: Message, Resp: Message + Default>(method: &str, request: &Req) -> Resp {
    tearleads_proto::call_rpc(dispatch_bytes, method, request)
        .unwrap()
        .unwrap()
}

/// The error of `method`, which must refuse.
#[track_caller]
pub(crate) fn call_rpc_err<Req: Message>(method: &str, request: &Req) -> ErrorResponse {
    tearleads_proto::call_rpc::<_, ()>(dispatch_bytes, method, request)
        .unwrap()
        .unwrap_err()
}
