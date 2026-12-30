//! The folders that a change to a group has to rewrite, some of which may be gone.
//!
//! The signed policy of a group still grants a folder after it was deleted. A change to the
//! group has to leave such a folder out, or nobody could be removed from the group any
//! more.
//!
//! The server has to show who deleted the folder. If it does not, the change stops:
//! otherwise it alone could keep a folder under the key that a removed member has. A
//! signature shows that an admin wanted the folder gone and not that it was empty, so
//! the change stops as well if the server still has a folder in it. A folder that was
//! left out keeps the old key of the group: should it come back, it gets a new one
//! before this device seals anything for it (`sync::folder_group_keys`).

use std::borrow::Cow;

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::containers::list_synced_containers_below;
use tearleads_client::repos::local_sync_notices::record_folders_left_out;
use tearleads_client::repos::principal_policy::get_current_principal_policy_bundle;
use tearleads_core::canonical::{StringMap, StringSet};
use zeroize::Zeroizing;

use crate::sync::SyncError;
use crate::sync::http::SyncHttpClient;
use crate::sync::mutations::ancestor_repair::{RepairPurpose, repair_held_projection};
use crate::sync::mutations::stale_levels::{StaleLevels, report_older_group_keys};
use crate::sync::mutations::{
    ContainerMutationContext, GroupPrincipalPolicyRef, ancestor_projection, is_forbidden_error,
    path_container_ids,
};
use crate::sync::projections::deletion::{FolderDeletions, missing_deletion_proof};
use crate::sync::projections::{query_container_writer_projections, query_containers_or_deletions};
use crate::sync::projections_wire::{DecodedContainerProjectionItem, HeldProjectionCitations};

/// What the server has of the folders that a change rewrites. Nothing has verified it.
#[derive(Debug, Default)]
pub struct FoldersRead {
    /// The folders that are there, each with its ID.
    pub served: Vec<(String, Value)>,
    /// The proofs that the others were deleted.
    pub deletions: FolderDeletions,
}

/// Reads the folders `ids`. Nothing has verified the answers.
///
/// Only a folder of `may_be_deleted` may be gone. Those are folders that a verified
/// policy of the group grants.
///
/// # Errors
/// Returns [`SyncError`] if any other folder cannot be read, if the server does not
/// show who deleted one, or if it serves a folder that lies in one it says was deleted:
/// only an empty folder is deleted.
pub fn query_folders_to_rewrite<S, H, K>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    held: &mut HeldProjectionCitations,
    ids: &[String],
    may_be_deleted: &StringSet,
) -> Result<FoldersRead, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    if ids.is_empty() {
        return Ok(FoldersRead::default());
    }
    let batch = query_containers_or_deletions(storage, client, ids, held)?;
    let mut served = Vec::with_capacity(batch.results.len());
    let (mut deleted, mut proofs) = (StringSet::new(), Vec::new());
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
                deletion,
            } => {
                if !failure.says_deleted() || !may_be_deleted.contains(&container_id) {
                    return Err(failure.into());
                }
                let proof = deletion.ok_or_else(|| missing_deletion_proof(&container_id))?;
                let _ = deleted.insert(container_id.clone());
                proofs.push((container_id, proof));
            }
        }
    }
    let deletions = FolderDeletions::new(proofs, batch.used_citations);
    if deleted.is_empty() {
        return Ok(FoldersRead { served, deletions });
    }
    for (_, projection) in &served {
        assert_not_inside(projection, &deleted)?;
    }
    // This device may still list a folder in there that the server has moved, so it
    // asks where they are now. A folder that is not served proves nothing.
    let mut below = list_synced_containers_below(storage, &deleted)?;
    below.retain(|id| !ids.contains(id));
    if !below.is_empty() {
        let batch = query_container_writer_projections(storage, client, &below, held)?;
        for item in &batch.results {
            if let DecodedContainerProjectionItem::Projection { projection, .. } = item {
                assert_not_inside(projection, &deleted)?;
            }
        }
    }
    Ok(FoldersRead { served, deletions })
}

/// Nothing has verified `projection`. That does no harm: all it can do here is stop
/// the change.
fn assert_not_inside(projection: &Value, deleted: &StringSet) -> Result<(), SyncError> {
    let path = projection.get("path").and_then(Value::as_array);
    for level in path.into_iter().flatten() {
        let id = level.pointer("/state/containerId").and_then(Value::as_str);
        if let Some(id) = id.filter(|id| deleted.contains(id)) {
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
        let mut left_out = ids_in(policy, "grants", "/containerId");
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

fn ids_in<'a>(policy: &'a Value, list: &str, id: &str) -> Vec<&'a str> {
    let entries = policy.get(list).and_then(Value::as_array);
    let ids = entries.into_iter().flatten().map(|entry| entry.pointer(id));
    ids.filter_map(|id| id?.as_str()).collect()
}

/// Renews the folder at `index` on `folder`'s path (and any outdated ancestors above it)
/// if it still cites an older key of any group in `before_ctx.group_policies`.
///
/// Returns `Ok(true)` if at least one folder got a new key (so callers should evict cached
/// projections on the path and re-read downstream folders), or `Ok(false)` if nothing
/// needed a new key or an ancestor strictly above the leaf was inaccessible without
/// changing anything. A missing second factor always propagates.
///
/// # Errors
/// Returns [`SyncError`] on HTTP, crypto, verification, or storage failure.
#[allow(clippy::too_many_arguments)]
pub fn renew_returned_ancestor<S, H, K, C, R>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held: &mut HeldProjectionCitations,
    folder: &Value,
    index: usize,
    before_ctx: &ContainerMutationContext<'_>,
    known_keks: &mut StringMap<Zeroizing<[u8; 32]>>,
) -> Result<bool, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let path = path_container_ids(folder);
    let (Some(id), Some(target)) = (path.get(index), ancestor_projection(folder, index)) else {
        return Ok(false);
    };
    if StaleLevels::of(storage, &target, before_ctx.group_policies)?
        .container_ids
        .is_empty()
    {
        return Ok(false);
    }
    let keks_before = known_keks.len();
    let repaired = (|| {
        let accepted = before_ctx
            .accept_held(storage, client, held, Cow::Owned(target))?
            .into_owned();
        repair_held_projection(
            storage,
            client,
            crypto,
            rng,
            held,
            id,
            accepted,
            RepairPurpose::RenewAncestor,
            before_ctx,
            known_keks,
        )
    })();
    match repaired {
        Err(ref err)
            if index + 1 < path.len()
                && (matches!(err, SyncError::ContainerKekRepairInaccessible { .. })
                    || is_forbidden_error(err)) =>
        {
            Ok(known_keks.len() > keks_before)
        }
        repaired => {
            let _ = repaired?;
            Ok(true)
        }
    }
}
