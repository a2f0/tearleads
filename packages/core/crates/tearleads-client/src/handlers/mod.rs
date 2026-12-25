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

use tearleads_proto::client::v1 as proto;
use tearleads_proto::{DecodeError, dispatch_unary_rpc, require_rpc_method};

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
    require_rpc_method(method, ClientError::InvalidArgument)?;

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

/// Routes only the browser/renderer page-helper subset of
/// `tearleads.client.v1.*`.
pub(crate) fn route_page_rpc(method: &str, payload: &[u8]) -> Result<Vec<u8>, ClientError> {
    use proto::{
        ClientBackupServiceHandler as _, ClientPersistenceServiceHandler as _,
        ClientSyncServiceHandler as _,
    };

    require_rpc_method(method, ClientError::InvalidArgument)?;

    match method {
        "tearleads.client.v1.ClientPersistenceService/ClassifyDatabaseErrorChain" => {
            dispatch_unary_rpc(
                payload,
                |req| persistence::ClientPersistenceHandler.classify_database_error_chain(req),
                ClientError::Decode,
            )
        }
        "tearleads.client.v1.ClientBackupService/ParseBackupFileHeader" => dispatch_unary_rpc(
            payload,
            |req| backup::ClientBackupHandler.parse_backup_file_header(req),
            ClientError::Decode,
        ),
        "tearleads.client.v1.ClientSyncService/ClassifySyncRefusal" => dispatch_unary_rpc(
            payload,
            |req| sync::ClientSyncHandler.classify_sync_refusal(req),
            ClientError::Decode,
        ),
        _ => Err(ClientError::Unimplemented(method.to_owned())),
    }
}
