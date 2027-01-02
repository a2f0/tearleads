//! The RPC envelope the app speaks to its engine, and the names of the RPCs
//! the harness calls.

use tearleads_proto::Message;
use tearleads_runtime::{WasmEngineState, dispatch_engine_proto_with_state};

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
        let failed = |detail: String| SimError::Internal(format!("{method}: {detail}"));
        tearleads_proto::call_rpc(
            |bytes| dispatch_engine_proto_with_state(&self.host, &mut self.state, bytes),
            method,
            request,
        )
        .map_err(failed)?
        .map_err(|error| failed(error.message))
    }
}
