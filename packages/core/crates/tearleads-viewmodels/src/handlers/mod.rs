//! RPC handlers and dispatcher for `tearleads.viewmodels.v1.*`.

mod documents;
mod documents_machines;
mod documents_projectors;
mod runtime;
mod runtime_connection;
mod slices;
mod slices_history;
mod slices_queues;
mod viewmodel;

use tearleads_proto::viewmodels::v1 as proto;
use tearleads_proto::{DecodeError, UnknownVariant, dispatch_unary_rpc, require_rpc_method};

use crate::ViewModelError;

fn invalid(msg: &str) -> ViewModelError {
    ViewModelError::InvalidArgument(msg.to_owned())
}

impl From<UnknownVariant> for ViewModelError {
    fn from(refusal: UnknownVariant) -> Self {
        invalid(refusal.0)
    }
}

macro_rules! route_viewmodel_services {
    ($method:ident, $payload:ident; $($dispatch:ident => $handler:expr,)+) => {
        $(
            let on_decode_error = |err: DecodeError| ViewModelError::Decode(err.to_string());
            if let Some(result) = proto::$dispatch(&$handler, $method, $payload, on_decode_error) {
                return result;
            }
        )+
    };
}

/// Routes one `tearleads.viewmodels.v1.*` RPC method.
pub(crate) fn route_rpc(method: &str, payload: &[u8]) -> Result<Vec<u8>, ViewModelError> {
    require_rpc_method(method, ViewModelError::InvalidArgument)?;

    route_viewmodel_services!(method, payload;
        dispatch_document_projector_service => documents::DocumentProjectorHandler::<false>,
        dispatch_runtime_view_model_service => runtime::RuntimeViewModelHandler,
        dispatch_slice_view_model_service => slices::SliceViewModelHandler,
        dispatch_view_model_service => viewmodel::ViewModelHandler,
    );

    Err(ViewModelError::Unimplemented(method.to_owned()))
}

/// Routes only the stateless browser/renderer page-helper subset of
/// `tearleads.viewmodels.v1.*`.
pub(crate) fn route_page_rpc(method: &str, payload: &[u8]) -> Result<Vec<u8>, ViewModelError> {
    use proto::RuntimeViewModelServiceHandler as _;

    require_rpc_method(method, ViewModelError::InvalidArgument)?;

    route_viewmodel_services!(method, payload;
        dispatch_document_projector_service => documents::DocumentProjectorHandler::<true>,
        dispatch_slice_view_model_service => slices::SliceViewModelHandler,
    );

    macro_rules! runtime_page_match {
        ($($name:literal => $op:ident);+ $(;)?) => {
            match method {
                $(
                    $name => dispatch_unary_rpc(
                        payload,
                        |req| runtime::RuntimeViewModelHandler.$op(req),
                        ViewModelError::Decode,
                    ),
                )+
                _ => Err(ViewModelError::Unimplemented(method.to_owned())),
            }
        };
    }

    runtime_page_match! {
        "tearleads.viewmodels.v1.RuntimeViewModelService/ResolveAppHostProfile" => resolve_app_host_profile;
        "tearleads.viewmodels.v1.RuntimeViewModelService/TransitionDeviceResetGate" => transition_device_reset_gate;
        "tearleads.viewmodels.v1.RuntimeViewModelService/TransitionRootBootstrap" => transition_root_bootstrap;
        "tearleads.viewmodels.v1.RuntimeViewModelService/TransitionSeedRunner" => transition_seed_runner;
        "tearleads.viewmodels.v1.RuntimeViewModelService/TransitionProvisionedPull" => transition_provisioned_pull;
        "tearleads.viewmodels.v1.RuntimeViewModelService/TransitionSystemBootstrap" => transition_system_bootstrap;
        "tearleads.viewmodels.v1.RuntimeViewModelService/TransitionAppRuntime" => transition_app_runtime;
    }
}
