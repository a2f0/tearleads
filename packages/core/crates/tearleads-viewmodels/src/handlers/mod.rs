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

use tearleads_proto::DecodeError;
use tearleads_proto::viewmodels::v1 as proto;

use crate::ViewModelError;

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
    if method.is_empty() {
        return Err(ViewModelError::InvalidArgument(
            "RPC method must not be empty".to_owned(),
        ));
    }

    route_viewmodel_services!(method, payload;
        dispatch_document_projector_service => documents::DocumentProjectorHandler,
        dispatch_runtime_view_model_service => runtime::RuntimeViewModelHandler,
        dispatch_slice_view_model_service => slices::SliceViewModelHandler,
        dispatch_view_model_service => viewmodel::ViewModelHandler,
    );

    Err(ViewModelError::Unimplemented(method.to_owned()))
}
