//! RPC handlers and dispatcher for `tearleads.client.v1.*`.

mod backup;
mod engine;
mod persistence;
mod storage_session;
mod subsystems;
mod subsystems_containers;
mod subsystems_identity;
mod sync;
mod sync_codec;

use tearleads_proto::DecodeError;
use tearleads_proto::client::v1 as proto;

use crate::ClientError;

macro_rules! route_client_services {
    ($method:ident, $payload:ident; $($dispatch:ident => $handler:expr,)+) => {
        $(
            let on_decode_error = |err: DecodeError| ClientError::Decode(err.to_string());
            if let Some(result) = proto::$dispatch(&$handler, $method, $payload, on_decode_error) {
                return result;
            }
        )+
    };
}

/// Routes one `tearleads.client.v1.*` RPC method.
pub(crate) fn route_rpc(method: &str, payload: &[u8]) -> Result<Vec<u8>, ClientError> {
    if method.is_empty() {
        return Err(ClientError::InvalidArgument(
            "RPC method must not be empty".to_owned(),
        ));
    }

    route_client_services!(method, payload;
        dispatch_client_backup_service => backup::ClientBackupHandler,
        dispatch_client_engine_service => engine::ClientEngineHandler,
        dispatch_client_persistence_service => persistence::ClientPersistenceHandler,
        dispatch_client_storage_session_service => storage_session::ClientStorageSessionHandler,
        dispatch_client_subsystems_service => subsystems::ClientSubsystemsHandler,
        dispatch_client_sync_service => sync::ClientSyncHandler,
    );

    Err(ClientError::Unimplemented(method.to_owned()))
}
