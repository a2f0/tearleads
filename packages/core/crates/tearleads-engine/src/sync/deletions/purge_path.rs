//! Compares the folder path of a purge proof with what this device has verified.
//!
//! The signer of a purge must be an admin through that path. A state on it that is
//! new to this device has to be reached by the signed history in the proof. One
//! that this device has verified a later state of cannot be put in order with the
//! purge, whose date its signer chose. So the later state decides, and the copy
//! stays unless both hold:
//!
//! - Every folder is still where the proof has it. Otherwise a server could hold a
//!   proof back, and delete with it what the user has restored since.
//! - The signer may still delete there. Otherwise somebody who has lost access
//!   could sign with an old date.

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::checkpoints::get_access_manifest_checkpoint;
use tearleads_core::canonical::{StringMap, StringSet};
use tearleads_core::keying::KeyingVerificationCode;

use crate::sync::SyncError;
use crate::sync::crawl::container_path_access::container_path_allows_admin;
use crate::sync::deletions::purge_standing::{PurgeGrounds, contradiction, identity_of};
use crate::sync::mutations::author::GroupPrincipalPolicyRef;
use crate::sync::mutations::author::derive_container_manifest_from_state;
use crate::sync::steps::policy::step_projection_checkpoints::{
    advance_container_path_checkpoints, collect_container_projection_links, collect_manifest_links,
};

/// How the path that a purge names stands to what this device has verified.
#[derive(Debug, Default)]
pub(in crate::sync) struct PathStanding {
    /// The heads that it names, root first, each with the hash of its state.
    pub(in crate::sync) named: Vec<Value>,
    /// Those of them that are the last ones this device has verified.
    pub(in crate::sync) verified: Vec<Value>,
    /// Those that this device has not verified.
    news: Vec<Value>,
    /// Indices of folders of which this device has verified a later state, root first.
    older: Vec<usize>,
}

/// Compares `path`, root first, with the checkpoints of its folders, requiring
/// every entry to belong to `expected_organization_id` and the root (`path[0]`)
/// to have a local checkpoint so a purge proof can never pin an unverified root.
///
/// # Errors
/// Returns [`SyncError::MissingPurgeProof`] if `path` is empty or its root is
/// unpinned. Returns [`SyncError::Keying`] if any folder belongs to another
/// organization or contradicts a checkpoint, or another [`SyncError`] if malformed.
pub(in crate::sync) fn compare_path<S: StoragePort + ?Sized>(
    storage: &mut S,
    path: &[Value],
    expected_organization_id: &str,
) -> Result<PathStanding, SyncError> {
    let mut standing = PathStanding::default();
    let mut root_is_known = false;
    for (index, bundle) in path.iter().enumerate() {
        let state = bundle
            .get("state")
            .ok_or_else(|| SyncError::protocol("purge path entry missing state"))?;
        let head = derive_container_manifest_from_state(state)?;
        if let Some(claimed) = bundle.get("manifestHash").filter(|v| !v.is_null()) {
            let claimed = claimed.as_str().ok_or_else(|| {
                SyncError::protocol("purge path entry manifestHash must be string")
            })?;
            if claimed != head.manifest_hash {
                return Err(contradiction(
                    KeyingVerificationCode::HashMismatch,
                    "a folder on the path has a manifestHash that disagrees with its state",
                ));
            }
        }
        let entry = crate::json_obj! { "manifestHash": head.manifest_hash, "state": head.state };
        let (id, organization_id, hash, epoch) = identity_of(&entry, "containerId")?;
        if organization_id != expected_organization_id {
            return Err(contradiction(
                KeyingVerificationCode::ObjectMismatch,
                "a folder on the path belongs to another organization",
            ));
        }
        let pin = get_access_manifest_checkpoint(storage, "container", organization_id, id)?;
        if index == 0 {
            root_is_known = pin.is_some();
        }
        match pin {
            Some(pin) if pin.epoch > epoch => standing.older.push(index),
            Some(pin) if pin.manifest_hash == hash => standing.verified.push(entry.clone()),
            Some(pin) if pin.epoch == epoch => {
                return Err(contradiction(
                    KeyingVerificationCode::Equivocation,
                    "this device has verified another state of a folder on its path",
                ));
            }
            _ => standing.news.push(entry.clone()),
        }
        standing.named.push(entry);
    }
    if root_is_known {
        Ok(standing)
    } else {
        Err(SyncError::MissingPurgeProof)
    }
}

impl PathStanding {
    /// Whether the path names a state that only the proof's history can show.
    pub(in crate::sync) const fn has_news(&self) -> bool {
        !self.news.is_empty()
    }

    /// Whether the path names a state older than a folder checkpoint here.
    pub(in crate::sync) const fn has_older(&self) -> bool {
        !self.older.is_empty()
    }

    /// The lowest folder of which this device has verified a later state.
    pub(in crate::sync) fn later_folder(&self) -> Option<&str> {
        container_id(self.named.get(*self.older.last()?)?)
    }

    /// The path with the states of `current`, the path of [`Self::later_folder`] as
    /// it is now, or `None` if a folder on it is not where the proof has it.
    pub(in crate::sync) fn brought_up_to(&self, current: &[Value]) -> Option<Vec<Value>> {
        let later = *self.older.last()?;
        let (passed, rest) = self.named.split_at_checked(later + 1)?;
        let is_same_place = passed
            .iter()
            .map(container_id)
            .eq(current.iter().map(container_id));
        is_same_place.then(|| [current, rest].concat())
    }

    /// Confirms every older folder head in the proof is an ancestor of
    /// `current_folder`'s verified head. Refuses forks as [`Equivocation`].
    pub(in crate::sync) fn check_older_ancestry(
        &self,
        current_folder: &Value,
    ) -> Result<(), SyncError> {
        if self.older.is_empty() {
            return Ok(());
        }
        let mut links = StringMap::new();
        collect_container_projection_links(current_folder, &mut links);
        let current_heads: StringMap<(&str, i64)> = path_of(current_folder)
            .iter()
            .filter_map(|entry| {
                let (cid, _, hash, epoch) = identity_of(entry, "containerId").ok()?;
                Some((cid.to_owned(), (hash, epoch)))
            })
            .collect();
        for &idx in &self.older {
            let Some(old) = self.named.get(idx) else {
                continue;
            };
            let (cid, _, old_hash, old_epoch) = identity_of(old, "containerId")?;
            let Some(&(head_hash, _)) = current_heads.get(cid) else {
                continue;
            };
            let mut cursor = Some(head_hash);
            let mut seen = StringSet::new();
            loop {
                let Some(mh) = cursor else {
                    return Err(contradiction(
                        KeyingVerificationCode::Equivocation,
                        "this device has verified another state of a folder on its path",
                    ));
                };
                if mh == old_hash {
                    break;
                }
                if !seen.insert_str(mh) {
                    return Err(contradiction(
                        KeyingVerificationCode::Equivocation,
                        "this device has verified another state of a folder on its path",
                    ));
                }
                let Some((prev, epoch)) = links.get(mh) else {
                    return Err(SyncError::MissingPurgeProof);
                };
                if *epoch <= old_epoch {
                    return Err(contradiction(
                        KeyingVerificationCode::Equivocation,
                        "this device has verified another state of a folder on its path",
                    ));
                }
                cursor = prev.as_deref();
            }
        }
        Ok(())
    }

    /// Whether the later states leave every folder in its place, and `signer`
    /// allowed to delete there. `current` is as for [`Self::brought_up_to`].
    pub(in crate::sync) fn still_allows(
        &self,
        current: &[Value],
        signer_user_id: &str,
        group_policies: &StringMap<GroupPrincipalPolicyRef>,
    ) -> Result<bool, SyncError> {
        let Some(path) = self.brought_up_to(current) else {
            return Ok(false);
        };
        container_path_allows_admin(&path, signer_user_id, group_policies)
    }
}

/// Slices `folder` (`{ path, containerKeks }`) so its `path` ends at
/// `target_folder_id` if present, keeping `containerKeks` for ancestry checks.
pub(in crate::sync) fn current_folder_for(folder: &Value, target_folder_id: &str) -> Value {
    let path = path_of(folder);
    let sliced = path
        .iter()
        .position(|entry| container_id(entry) == Some(target_folder_id))
        .and_then(|pos| path.get(..=pos))
        .unwrap_or(path);
    crate::json_obj! {
        "path": sliced,
        "containerKeks": folder.get("containerKeks").cloned().unwrap_or(Value::Null),
    }
}

/// Collects verified `containerManifestHistory` bundles carried on `folder`.
pub(in crate::sync) fn projection_folder_history(folder: &Value) -> Vec<&Value> {
    let mut out = Vec::new();
    if let Some(keks) = folder.get("containerKeks").and_then(Value::as_array) {
        for level in keks {
            if let Some(hist) = level
                .get("containerManifestHistory")
                .and_then(Value::as_array)
            {
                out.extend(hist.iter());
            }
        }
    }
    out
}

fn container_id(entry: &Value) -> Option<&str> {
    entry.pointer("/state/containerId")?.as_str()
}

/// The bundles of `{ path }`.
pub(in crate::sync) fn path_of(projection: &Value) -> &[Value] {
    let path = projection.get("path").and_then(Value::as_array);
    path.map_or(&[], Vec::as_slice)
}

/// Whether each head of `path` is the last one that this device has verified for its
/// folder.
pub(in crate::sync) fn path_is_verified<S: StoragePort + ?Sized>(
    storage: &mut S,
    path: &[Value],
) -> Result<bool, SyncError> {
    for entry in path {
        let (id, organization_id, hash, _) = identity_of(entry, "containerId")?;
        let pin = get_access_manifest_checkpoint(storage, "container", organization_id, id)?;
        if pin.is_none_or(|pin| pin.manifest_hash != hash) {
            return Ok(false);
        }
    }
    Ok(!path.is_empty())
}

/// Compares `path` once more, in the savepoint that commits the purge, with what
/// `grounds` show, and takes over the states that are new here.
///
/// # Errors
/// Returns [`SyncError::MissingPurgeProof`] if `grounds` do not show enough,
/// [`SyncError::Keying`] if the history does not lead to a new state, or another
/// [`SyncError`] if storage fails.
pub(in crate::sync) fn settle_path<S: StoragePort + ?Sized>(
    storage: &mut S,
    path: &[Value],
    expected_organization_id: &str,
    grounds: &PurgeGrounds,
    now_iso: &str,
) -> Result<(), SyncError> {
    let standing = compare_path(storage, path, expected_organization_id)?;
    if standing.has_older() {
        let Some(current_folder) = grounds.current_path.as_ref() else {
            return Err(SyncError::MissingPurgeProof);
        };
        standing.check_older_ancestry(current_folder)?;
        let current = path_of(current_folder);
        if standing.brought_up_to(current).is_none() || !path_is_verified(storage, current)? {
            return Err(SyncError::MissingPurgeProof);
        }
    }
    if standing.has_news() {
        let history = grounds
            .history
            .as_ref()
            .ok_or(SyncError::MissingPurgeProof)?;
        let folders = history.get("documentContainerManifestHistory");
        let mut links = StringMap::new();
        collect_manifest_links(path_of(history), &mut links);
        let folders = folders.and_then(Value::as_array);
        collect_manifest_links(folders.map_or(&[], Vec::as_slice), &mut links);
        // The folders as they were at the deletion, which the server can be far beyond.
        let is_newest = false;
        advance_container_path_checkpoints(
            storage,
            &standing.news,
            &links,
            None,
            is_newest,
            now_iso,
        )?;
    }
    Ok(())
}
