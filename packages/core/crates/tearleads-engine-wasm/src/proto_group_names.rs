//! `OpenGroupName`: a group's name crosses to the page, the container key that
//! seals it does not.

use tearleads_core::canonical::StringMap;
use tearleads_engine::admin::group_metadata::{
    GroupNameFailure, is_builtin_group_metadata, open_group_name,
};
use tearleads_engine::admin::policy_history_directory::{GroupRole, organization_group_role};
use tearleads_engine::admin::policy_snapshot::load_cached_group_policy;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::executor::DefaultSyncLaneExecutor;
use tearleads_proto::engine::v1::{OpenGroupNameRequest, OpenGroupNameResponse};

use crate::commands_remote_containers::merge_caller_keys;
use crate::commands_remote_org_group_keys::open_container_keys;
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::proto_dispatch::{EngineDispatchCtx, EngineProtoError, require_non_empty};
use crate::proto_remote_containers::decode_opt_json_object;
use crate::proto_sync_creds::decode_caller_keys_proto;

/// The container opened, but the name in it did not. Trying again with the same
/// policy changes nothing. After any other error it may.
const NAME_UNREADABLE: &str = "group_name_unreadable";

pub(crate) fn handle_open_group_name<H: EngineHostCallbacks>(
    ctx: &EngineDispatchCtx<'_, H>,
    request: &OpenGroupNameRequest,
) -> Result<OpenGroupNameResponse, EngineProtoError> {
    let organization_id = require_non_empty(&request.organization_id, "organizationId")?;
    let group_id = require_non_empty(&request.group_id, "groupId")?;
    let state_hash = require_non_empty(&request.state_hash, "stateHash")?;
    let projection = decode_opt_json_object(request.projection_json.as_deref(), "projectionJson")?;
    let sync = ctx.state.sync.as_ref();
    let installed = sync
        .and_then(|sync| sync.executor.as_ref())
        .map(DefaultSyncLaneExecutor::caller_keys);
    let read_policy = || {
        let mut storage = HostStoragePort::new(ctx.host);
        let policy = load_cached_group_policy(&mut storage, group_id, state_hash)?;
        match organization_group_role(&mut storage, organization_id, group_id)? {
            Some(role) => Ok((policy, role)),
            None if is_builtin_group_metadata(&policy) => Err(SyncError::Protocol(format!(
                "the cached organization policy of {organization_id} is missing or stale"
            ))),
            None => Ok((policy, GroupRole::Custom)),
        }
    };
    let open = || -> Result<String, GroupNameFailure> {
        let (policy, expected_role) = read_policy().map_err(GroupNameFailure::Missing)?;
        open_group_name(
            &PureRustBulkCrypto,
            &policy,
            organization_id,
            expected_role,
            |_| {
                let Some(projection) = &projection else {
                    return Ok(StringMap::new());
                };
                let given = decode_caller_keys_proto(request.caller_keys.as_ref());
                open_container_keys(
                    &mut HostStoragePort::new(ctx.host),
                    sync.map(|sync| sync.engine.config()),
                    organization_id,
                    projection,
                    merge_caller_keys(&given, installed),
                )
            },
        )
    };
    open()
        .map(|name| OpenGroupNameResponse { name })
        .map_err(|failure| {
            let (code, err) = match failure {
                GroupNameFailure::Unreadable(err) => (NAME_UNREADABLE, err),
                GroupNameFailure::Missing(err) => ("crypto_error", err),
            };
            EngineProtoError::from_cmd_err((code, err.to_string()))
        })
}
