//! `OpenGroupName`: a group's name crosses to the page, the container key that
//! seals it does not.

use std::cell::Cell;

use tearleads_core::canonical::StringMap;
use tearleads_engine::admin::group_metadata::{is_builtin_group_metadata, open_group_name};
use tearleads_engine::admin::policy_history_directory::{GroupRole, organization_group_role};
use tearleads_engine::admin::policy_snapshot::load_cached_group_policy;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::executor::DefaultSyncLaneExecutor;
use tearleads_engine::sync::mutations::unwrap_container_kek_path_for_mutation;
use tearleads_proto::engine::v1::{OpenGroupNameRequest, OpenGroupNameResponse};

use crate::commands_enrolled_signer::add_enrolled_user_keys;
use crate::commands_remote_containers::merge_caller_keys;
use crate::commands_remote_org_group_keys::open_missing_group_keys;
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
    // Another attempt can bring the policy or the container's key, but the payload stays.
    let may_change = Cell::new(true);
    let open = || -> Result<String, SyncError> {
        let mut storage = HostStoragePort::new(ctx.host);
        let policy = load_cached_group_policy(&mut storage, group_id, state_hash)?;
        let expected_role = match organization_group_role(&mut storage, organization_id, group_id)?
        {
            Some(role) => role,
            None if is_builtin_group_metadata(&policy) => {
                return Err(SyncError::Protocol(format!(
                    "the cached organization policy of {organization_id} is missing or stale"
                )));
            }
            None => GroupRole::Custom,
        };
        may_change.set(false);
        open_group_name(
            &PureRustBulkCrypto,
            &policy,
            organization_id,
            expected_role,
            || {
                may_change.set(true);
                let Some(projection) = &projection else {
                    return Ok(StringMap::new());
                };
                let mut keys = merge_caller_keys(
                    &decode_caller_keys_proto(request.caller_keys.as_ref()),
                    installed,
                );
                if let Some(sync) = sync {
                    add_enrolled_user_keys(
                        &mut HostStoragePort::new(ctx.host),
                        sync.engine.config(),
                        &mut keys,
                    )?;
                }
                let _ = open_missing_group_keys(
                    &mut HostStoragePort::new(ctx.host),
                    organization_id,
                    projection,
                    &mut keys,
                );
                let opened = unwrap_container_kek_path_for_mutation(
                    &PureRustBulkCrypto,
                    projection,
                    &keys,
                    &StringMap::new(),
                )?;
                may_change.set(false);
                Ok(opened)
            },
        )
    };
    open()
        .map(|name| OpenGroupNameResponse { name })
        .map_err(|err| {
            let lacks_key = matches!(err, SyncError::ContainerKekTargetUnreachable { .. });
            let code = if may_change.get() || lacks_key {
                "crypto_error"
            } else {
                NAME_UNREADABLE
            };
            EngineProtoError::from_cmd_err((code, err.to_string()))
        })
}
