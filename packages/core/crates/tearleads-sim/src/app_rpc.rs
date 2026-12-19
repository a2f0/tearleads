//! The RPC envelope the app speaks to its engine, and the names of the RPCs
//! the harness calls.

use tearleads_engine_wasm::{WasmEngineState, dispatch_engine_proto_with_state};
use tearleads_proto::Message;
use tearleads_proto::v1::{RpcRequest, RpcResponse, rpc_response};

use crate::app_host::AppHost;
use crate::error::SimError;

/// Names the RPC `$rpc` of `Engine<$service>Service`.
macro_rules! rpc {
    ($service:ident, $rpc:ident) => {
        concat!(
            "tearleads.engine.v1.Engine",
            stringify!($service),
            "Service/",
            stringify!($rpc)
        )
    };
}
pub(crate) use rpc;

/// One engine instance: the app's worker while it is open.
pub(crate) struct AppEngine {
    pub(crate) host: AppHost,
    state: WasmEngineState,
}

impl AppEngine {
    pub(crate) fn new(host: AppHost) -> Self {
        Self {
            host,
            state: WasmEngineState::new(),
        }
    }

    /// Sends one request through the dispatcher that the WASM and native ABIs
    /// call, and decodes its answer.
    pub(crate) fn call<Req, Resp>(&mut self, method: &str, request: &Req) -> Result<Resp, SimError>
    where
        Req: Message,
        Resp: Message + Default,
    {
        let envelope = RpcRequest {
            method: method.to_owned(),
            payload: request.encode_to_vec(),
        }
        .encode_to_vec();
        let answer = dispatch_engine_proto_with_state(&self.host, &mut self.state, &envelope);
        let failed = |detail: String| SimError::Internal(format!("{method}: {detail}"));
        let mut answer =
            RpcResponse::decode(answer.as_slice()).map_err(|err| failed(err.to_string()))?;
        match answer.result.take() {
            Some(rpc_response::Result::Payload(payload)) => {
                Resp::decode(payload.as_slice()).map_err(|err| failed(err.to_string()))
            }
            Some(rpc_response::Result::Error(error)) => Err(failed(error.message)),
            None => Err(failed("empty response".to_owned())),
        }
    }
}
