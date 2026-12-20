//! The folders that a change to a group has to rewrite, some of which may be gone.
//!
//! Deleting a folder is not a signed event, and the signed policy of a group keeps
//! the grant of a deleted folder for good. A change to the group has to leave such a
//! folder out, or nobody could be removed from the group any more.
//!
//! That a folder was deleted is only the server's word. This takes it for the one
//! answer that says so, and not if the server contradicts itself. A folder that was
//! left out keeps the old key of the group: should it come back, it gets a new one
//! before this device seals anything for it (`sync::folder_group_keys`).

use std::collections::BTreeSet;

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_client::repos::containers::list_synced_containers_below;
use tearleads_client::repos::local_sync_notices::record_folders_left_out;
use tearleads_client::repos::principal_policy::get_current_principal_policy_bundle;
use tearleads_core::canonical::StringMap;

use crate::sync::SyncError;
use crate::sync::http::SyncHttpClient;
use crate::sync::mutations::GroupPrincipalPolicyRef;
use crate::sync::mutations::stale_levels::report_older_group_keys;
use crate::sync::projections::query_container_writer_projections;
use crate::sync::projections_wire::{
    DecodedContainerProjectionItem, HeldProjectionCitations, ProjectionBatchFailure,
};

/// The API answers this for a folder that does not exist. It refuses one that the
/// caller has no access to with another status.
fn says_deleted(failure: &ProjectionBatchFailure) -> bool {
    failure.status == 404 && failure.code.as_deref() == Some("container_not_found")
}

/// Reads the folders `ids`. Nothing has verified the answers.
///
/// Leaves out a folder of `may_be_deleted` that the server says was deleted. Those
/// are folders that a verified policy of the group grants.
///
/// # Errors
/// Returns [`SyncError`] if any other folder cannot be read, or if the server serves
/// a folder that lies in one it says was deleted: only an empty folder is deleted.
pub fn query_folders_to_rewrite<S, H, K>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    held: &mut HeldProjectionCitations,
    ids: &[String],
    may_be_deleted: &BTreeSet<String>,
) -> Result<Vec<(String, Value)>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let batch = query_container_writer_projections(client, ids, false, held)?;
    let mut served = Vec::with_capacity(batch.results.len());
    let mut deleted = BTreeSet::new();
    for item in batch.results {
        match item {
            DecodedContainerProjectionItem::Projection {
                container_id,
                projection,
                ..
            } => served.push((container_id, projection)),
            DecodedContainerProjectionItem::Failure {
                container_id,
                failure,
            } => {
                if !says_deleted(&failure) || !may_be_deleted.contains(&container_id) {
                    return Err(failure.into());
                }
                let _ = deleted.insert(container_id);
            }
        }
    }
    if deleted.is_empty() {
        return Ok(served);
    }
    for (_, projection) in &served {
        assert_not_inside(projection, &deleted)?;
    }
    // This device may still list a folder in there that the server has moved, so it
    // asks where they are now. A folder that is not served proves nothing.
    let mut below = list_synced_containers_below(storage, &deleted)?;
    below.retain(|id| !ids.contains(id));
    if !below.is_empty() {
        let batch = query_container_writer_projections(client, &below, false, held)?;
        for item in &batch.results {
            if let DecodedContainerProjectionItem::Projection { projection, .. } = item {
                assert_not_inside(projection, &deleted)?;
            }
        }
    }
    Ok(served)
}

/// Nothing has verified `projection`. That does no harm: all it can do here is stop
/// the change.
fn assert_not_inside(projection: &Value, deleted: &BTreeSet<String>) -> Result<(), SyncError> {
    let path = projection.get("path").and_then(Value::as_array);
    for level in path.into_iter().flatten() {
        let id = level.pointer("/state/containerId").and_then(Value::as_str);
        if let Some(id) = id.filter(|id| deleted.contains(*id)) {
            return Err(SyncError::Protocol(format!(
                "the server says that folder {id} was deleted, but still has a folder in it"
            )));
        }
    }
    Ok(())
}

/// Records a security incident for every folder of `served` that is back with a key from
/// before an earlier key change, which left it out. The change under way gives it a new
/// key, and then it can be used again. A folder that keeps its key in this change got a
/// new one before.
///
/// `groups` holds every group as the change leaves it, and `rotated` names those that it
/// gives a new key.
pub fn report_returned_folders<'f, S: StoragePort + ?Sized>(
    storage: &mut S,
    served: impl IntoIterator<Item = &'f Value>,
    groups: &StringMap<GroupPrincipalPolicyRef>,
    rotated: &[&str],
    api_origin: &str,
    now_iso: &str,
) {
    let epoch_before = |(id, group): (&String, &GroupPrincipalPolicyRef)| {
        let added = u64::from(rotated.contains(&id.as_str()));
        (id.clone(), group.key_epoch.saturating_sub(added))
    };
    let known = groups.iter().map(epoch_before).collect();
    for folder in served {
        report_older_group_keys(storage, folder, &known, api_origin, now_iso);
    }
}

/// Records the folders that a commit left out of a group's key change, so that the user
/// hears of them. `request` is what was sent, which a recovered commit has as well. A
/// change that keeps the group's key leaves nothing behind.
///
/// # Errors
/// Returns [`SyncError`] if the folders cannot be stored.
pub fn record_folders_without_new_key<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    request: &Value,
    now_iso: &str,
) -> Result<(), SyncError> {
    let policies = ["memberPolicy", "groupPolicy"].map(|name| request.get(name));
    for policy in policies.into_iter().flatten() {
        let key_epoch = policy.pointer("/state/keyEpoch").and_then(Value::as_u64);
        let before = key_epoch_before(storage, policy);
        if before.is_none() || before == key_epoch {
            continue;
        }
        let rewritten = ids_in(policy, "containerMutations", "/event/objectId");
        let granted = ids_in(policy, "grants", "/containerId");
        let mut left_out: Vec<&str> = granted.into_iter().collect();
        left_out.retain(|id| !rewritten.contains(id));
        record_folders_left_out(storage, organization_id, &left_out, now_iso)?;
    }
    Ok(())
}

/// The epoch of the key that the group of `policy` had before it. The cache may already
/// have `policy` itself.
fn key_epoch_before<S: StoragePort + ?Sized>(storage: &mut S, policy: &Value) -> Option<u64> {
    let version = |state: &Value| state.get("version").and_then(Value::as_u64);
    let state = policy.get("state")?;
    let before = version(state)?.checked_sub(1)?;
    let group_id = state.get("principalId")?.as_str()?;
    let held = get_current_principal_policy_bundle(storage, "group", group_id).ok()??;
    let mut state: Value = serde_json::from_str(&held.current_state_json).ok()?;
    if version(&state)? != before {
        let earlier: Vec<Value> = serde_json::from_str(&held.previous_states_json).ok()?;
        let mut earlier = earlier
            .into_iter()
            .filter_map(|mut it| it.get_mut("state").map(Value::take));
        state = earlier.find(|it| version(it) == Some(before))?;
    }
    state.get("keyEpoch")?.as_u64()
}

fn ids_in<'a>(policy: &'a Value, list: &str, id: &str) -> BTreeSet<&'a str> {
    let entries = policy.get(list).and_then(Value::as_array);
    let ids = entries.into_iter().flatten().map(|entry| entry.pointer(id));
    ids.filter_map(|id| id?.as_str()).collect()
}
