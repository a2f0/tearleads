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
use crate::sync::crawl::container_path_access::{
    VerifiedContainerPathSlice, container_path_allows_admin,
};
use crate::sync::deletions::purge_parse::VerifiedCurrentFolder;
use crate::sync::deletions::purge_standing::{PurgeGrounds, contradiction};
use crate::sync::deletions::purge_types::VerifiedContainerPath;
use crate::sync::deletions::purge_wire::CanonicalContainerHead;
use crate::sync::ids::{ContainerId, OrganizationId};
use crate::sync::mutations::author::GroupPrincipalPolicyRef;
use crate::sync::steps::policy::step_projection_checkpoints::{
    ContainerPathSliceWire, advance_container_path_checkpoints,
};

/// How the path that a purge names stands to what this device has verified.
#[derive(Debug, Default)]
pub(in crate::sync) struct PathStanding {
    /// The heads that it names, root first, each with the derived hash of its state.
    pub(in crate::sync) named: Vec<CanonicalContainerHead>,
    /// Those of them that are the last ones this device has verified.
    pub(in crate::sync) verified: Vec<CanonicalContainerHead>,
    /// Those that this device has not verified.
    news: Vec<CanonicalContainerHead>,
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
    path: &[CanonicalContainerHead],
    expected_organization_id: OrganizationId<'_>,
) -> Result<PathStanding, SyncError> {
    let mut standing = PathStanding::default();
    let mut root_is_known = false;
    for (index, head) in path.iter().enumerate() {
        if head.organization_id() != expected_organization_id {
            return Err(contradiction(
                KeyingVerificationCode::ObjectMismatch,
                "a folder on the path belongs to another organization",
            ));
        }
        let pin = get_access_manifest_checkpoint(
            storage,
            "container",
            head.organization_id.as_str(),
            head.container_id.as_str(),
        )?;
        if index == 0 {
            root_is_known = pin.is_some();
        }
        match pin {
            Some(pin) if pin.epoch > head.epoch => standing.older.push(index),
            Some(pin) if pin.manifest_hash == head.manifest_hash => {
                standing.verified.push(head.clone());
            }
            Some(pin) if pin.epoch == head.epoch => {
                return Err(contradiction(
                    KeyingVerificationCode::Equivocation,
                    "this device has verified another state of a folder on its path",
                ));
            }
            _ => standing.news.push(head.clone()),
        }
        standing.named.push(head.clone());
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
    pub(in crate::sync) fn later_folder(&self) -> Option<ContainerId<'_>> {
        self.named
            .get(*self.older.last()?)
            .map(CanonicalContainerHead::container_id)
    }

    /// The path with the states of `current`, the path of [`Self::later_folder`] as
    /// it is now, or `None` if a folder on it is not where the proof has it.
    pub(in crate::sync) fn brought_up_to(
        &self,
        current: &[CanonicalContainerHead],
    ) -> Option<Vec<CanonicalContainerHead>> {
        let later = *self.older.last()?;
        let (passed, rest) = self.named.split_at_checked(later + 1)?;
        let is_same_place = passed
            .iter()
            .map(CanonicalContainerHead::container_id)
            .eq(current.iter().map(CanonicalContainerHead::container_id));
        is_same_place.then(|| [current, rest].concat())
    }

    /// Confirms every older folder head in the proof is an ancestor of
    /// `current_folder`'s verified head. Refuses forks as [`Equivocation`].
    pub(in crate::sync) fn check_older_ancestry(
        &self,
        current_folder: &VerifiedCurrentFolder,
    ) -> Result<(), SyncError> {
        if self.older.is_empty() {
            return Ok(());
        }
        let current_heads: StringMap<(&str, i64)> = current_folder
            .heads
            .iter()
            .map(|head| {
                (
                    head.container_id.clone(),
                    (head.manifest_hash.as_str(), head.epoch),
                )
            })
            .collect();
        for &idx in &self.older {
            let Some(old) = self.named.get(idx) else {
                continue;
            };
            let Some(&(head_hash, _)) = current_heads.get(&old.container_id) else {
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
                if mh == old.manifest_hash {
                    break;
                }
                if !seen.insert_str(mh) {
                    return Err(contradiction(
                        KeyingVerificationCode::Equivocation,
                        "this device has verified another state of a folder on its path",
                    ));
                }
                let Some((prev, epoch)) = current_folder.history_links.get(mh) else {
                    return Err(SyncError::MissingPurgeProof);
                };
                if *epoch <= old.epoch {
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
        current: &VerifiedCurrentFolder,
        signer_user_id: &str,
        group_policies: &StringMap<GroupPrincipalPolicyRef>,
    ) -> Result<bool, SyncError> {
        let Some(path) = self.brought_up_to(&current.heads) else {
            return Ok(false);
        };
        let entries: Vec<Value> = path
            .into_iter()
            .map(CanonicalContainerHead::into_entry)
            .collect();
        container_path_allows_admin(
            VerifiedContainerPathSlice::from_verified(&entries),
            signer_user_id,
            group_policies,
        )
    }
}

/// Whether each head of `path` is the last one that this device has verified for its
/// folder.
pub(in crate::sync) fn path_is_verified<S: StoragePort + ?Sized>(
    storage: &mut S,
    path: &[CanonicalContainerHead],
) -> Result<bool, SyncError> {
    for head in path {
        let pin = get_access_manifest_checkpoint(
            storage,
            "container",
            head.organization_id.as_str(),
            head.container_id.as_str(),
        )?;
        if pin.is_none_or(|pin| pin.manifest_hash != head.manifest_hash) {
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
    path: &VerifiedContainerPath,
    expected_organization_id: OrganizationId<'_>,
    grounds: &PurgeGrounds,
    now_iso: &str,
) -> Result<(), SyncError> {
    let heads = path.to_canonical_heads()?;
    let standing = compare_path(storage, &heads, expected_organization_id)?;
    if standing.has_older() {
        let Some(current_folder) = grounds.current_path.as_ref() else {
            return Err(SyncError::MissingPurgeProof);
        };
        standing.check_older_ancestry(current_folder)?;
        if standing.brought_up_to(&current_folder.heads).is_none()
            || !path_is_verified(storage, &current_folder.heads)?
        {
            return Err(SyncError::MissingPurgeProof);
        }
    }
    if standing.has_news() {
        let history = grounds
            .history
            .as_ref()
            .ok_or(SyncError::MissingPurgeProof)?;
        let links = history.container_manifest_links();
        let news: Vec<Value> = standing
            .news
            .into_iter()
            .map(CanonicalContainerHead::into_entry)
            .collect();
        // The folders as they were at the deletion, which the server can be far beyond.
        let is_newest = false;
        advance_container_path_checkpoints(
            storage,
            ContainerPathSliceWire::from_wire(&news),
            &links,
            None,
            is_newest,
            now_iso,
        )?;
    }
    Ok(())
}
