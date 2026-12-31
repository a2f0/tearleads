//! Group policies and group secret keys, opened from the verified policy cache
//! for the live executor and for container mutations.

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::group_names::{UnreadGroupName, save_group_name};
use tearleads_client::repos::principal_policy::get_current_principal_policy_bundle;
use tearleads_core::canonical::StringMap;
use tearleads_engine::admin::group_metadata::trimmed_group_name;
use tearleads_engine::admin::group_names::ContainerKeys;
use tearleads_engine::admin::policy_history::VerifiedPrincipalHistorySummary;
use tearleads_engine::admin::policy_history_directory::organization_names;
use tearleads_engine::admin::policy_mutations::PrincipalHeadRef;
use tearleads_engine::admin::policy_snapshot::{
    group_policy_ref, load_cached_group_policy, opened_group_keys,
};
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::coordinator::SyncEngineConfig;
use tearleads_engine::sync::executor::DefaultSyncLaneExecutor;
use tearleads_engine::sync::mutations::{
    CallerUnwrapKeys, GroupPrincipalPolicyRef, unwrap_container_kek_path_for_mutation,
};

use crate::auth::commands_enrolled_signer::add_enrolled_user_keys;
use crate::containers::commands_remote_containers::merge_caller_keys;
use crate::org::commands_remote_org_policy_persist::persist_committed_policy_bundles;
use crate::org::groups::commands_remote_org_groups_parse::{GroupCommitSpec, RequestedGroupChange};

/// Files a verified group policy, and the group's key if `keys` or the
/// executor's own keys open it, with `executor`.
pub(crate) fn warm_executor_group(
    executor: &mut DefaultSyncLaneExecutor,
    keys: Option<&CallerUnwrapKeys>,
    summary: &VerifiedPrincipalHistorySummary,
) {
    let opened = opened_group_keys(summary, keys.unwrap_or_else(|| executor.caller_keys()));
    executor.merge_group_policy(group_policy_ref(summary));
    for (epoch_id, secret) in opened {
        let _ = executor
            .caller_keys_mut()
            .group_secret_keys_by_epoch_id
            .insert(epoch_id, secret);
    }
}

/// Caches the policies a commit made current, and files its groups and the keys
/// they open with `executor`.
pub(crate) fn adopt_committed_groups<S: StoragePort + ?Sized>(
    storage: &mut S,
    executor: Option<&mut DefaultSyncLaneExecutor>,
    keys: &CallerUnwrapKeys,
    organization_id: &str,
    request: &Value,
    response: &Value,
    now_iso: &str,
) {
    let cached =
        persist_committed_policy_bundles(storage, organization_id, request, response, now_iso);
    let Some(executor) = executor else {
        return;
    };
    let keys = merge_caller_keys(keys, Some(executor.caller_keys()));
    for (group_id, state_hash) in cached {
        if let Ok(summary) = load_cached_group_policy(storage, &group_id, &state_hash) {
            warm_executor_group(executor, Some(&keys), &summary);
        }
    }
}

/// Stores the name of the group that `spec` made, so that nobody has to read it back. If it
/// is not stored, the group is still made, and sync reads its name.
pub(crate) fn keep_new_group_name<S: StoragePort + ?Sized>(
    storage: &mut S,
    spec: &GroupCommitSpec,
    group_head: Option<&PrincipalHeadRef>,
) {
    if let (RequestedGroupChange::Create { name }, Some(head)) = (&spec.change, group_head) {
        let group = UnreadGroupName {
            group_id: spec.group_id.clone(),
            state_hash: head.state_hash.clone(),
        };
        let name = trimmed_group_name(name);
        let _ = save_group_name(storage, &spec.scope.organization_id, &group, Some(name));
    }
}

/// Opens the container that `projection` ends at with `keys`, those of this install's
/// enrolled device, and those of the groups whose policies are stored.
pub(crate) fn open_container_keys<S: StoragePort + ?Sized>(
    storage: &mut S,
    config: Option<&SyncEngineConfig>,
    organization_id: &str,
    projection: &Value,
    mut keys: CallerUnwrapKeys,
) -> Result<ContainerKeys, SyncError> {
    if let Some(config) = config {
        add_enrolled_user_keys(storage, config, &mut keys)?;
    }
    let _ = open_missing_group_keys(storage, organization_id, projection, &mut keys);
    unwrap_container_kek_path_for_mutation(
        &PureRustBulkCrypto,
        tearleads_engine::sync::mutations::ContainerProjectionWire::from_wire(projection),
        &keys,
        &StringMap::new(),
    )
}

/// Opens the key of each group that `projection` wraps a container key for and
/// `keys` lacks, from the policy that this device has stored, and returns those
/// policies. Sync does the same, but not before its first round after a start.
///
/// Earlier versions stored policies that nobody in the organization had signed, so
/// one counts only if the organization's own newest policy names that very state.
pub(crate) fn open_missing_group_keys<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    projection: &Value,
    keys: &mut CallerUnwrapKeys,
) -> StringMap<GroupPrincipalPolicyRef> {
    let mut policies = StringMap::new();
    let levels = projection.get("containerKeks").and_then(Value::as_array);
    let wraps = levels
        .into_iter()
        .flatten()
        .filter_map(|level| level.get("wraps")?.as_array())
        .flatten();
    let missing: tearleads_core::canonical::StringSet = wraps
        .filter_map(|wrap| {
            let text = |field: &str| wrap.get(field).and_then(Value::as_str);
            let epoch_id = text("recipientKeyEpochId")?;
            let is_missing = text("recipientKind") == Some("group")
                && !keys.group_secret_keys_by_epoch_id.contains_key(epoch_id);
            text("recipientId").filter(|_| is_missing)
        })
        .collect();
    for group_id in missing {
        // A group the caller cannot open is no obstacle: another grant may do.
        let held = get_current_principal_policy_bundle(storage, "group", &group_id);
        if let Ok(Some(held)) = held
            && let Ok(summary) = load_cached_group_policy(storage, &group_id, &held.state_hash)
            && let Ok(true) = organization_names(storage, organization_id, &summary.head)
        {
            for (epoch_id, secret) in opened_group_keys(&summary, keys) {
                let _ = keys.group_secret_keys_by_epoch_id.insert(epoch_id, secret);
            }
            let _ = policies.insert(group_id, group_policy_ref(&summary));
        }
    }
    policies
}
