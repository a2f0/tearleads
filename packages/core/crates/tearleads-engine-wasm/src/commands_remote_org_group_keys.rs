//! Group policies and group secret keys, opened from the verified policy cache
//! for the live executor and for container mutations.

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_core::canonical::StringMap;
use tearleads_engine::admin::policy_history::VerifiedPrincipalHistorySummary;
use tearleads_engine::admin::policy_snapshot::{
    group_policy_ref, load_cached_group_policy, opened_group_keys,
};
use tearleads_engine::sync::crypto_kek_wrap::derive_principal_recipient_key_epoch_id;
use tearleads_engine::sync::executor::DefaultSyncLaneExecutor;
use tearleads_engine::sync::mutations::{CallerUnwrapKeys, GroupPrincipalPolicyRef};

use crate::commands_remote_containers::merge_caller_keys;
use crate::commands_remote_org_policy_persist::persist_committed_group_policy_bundles;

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

/// Caches the group policies a commit made current, and files them and the keys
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
    let cached = persist_committed_group_policy_bundles(
        storage,
        organization_id,
        request,
        response,
        now_iso,
    );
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

/// Opens the cached key of each group in `policies` that `keys` lacks.
pub(crate) fn open_missing_group_keys<S: StoragePort + ?Sized>(
    storage: &mut S,
    policies: &StringMap<GroupPrincipalPolicyRef>,
    keys: &mut CallerUnwrapKeys,
) {
    for (group_id, policy) in policies {
        let epoch_id = derive_principal_recipient_key_epoch_id(
            "group",
            group_id,
            policy.key_epoch,
            &policy.state_hash,
        );
        if keys.group_secret_keys_by_epoch_id.contains_key(&epoch_id) {
            continue;
        }
        // A group the caller cannot open is no obstacle: another grant may do.
        if let Ok(summary) = load_cached_group_policy(storage, group_id, &policy.state_hash) {
            for (epoch_id, secret) in opened_group_keys(&summary, keys) {
                let _ = keys.group_secret_keys_by_epoch_id.insert(epoch_id, secret);
            }
        }
    }
}
