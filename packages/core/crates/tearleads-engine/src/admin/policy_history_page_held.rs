//! Group versions that a page of an organization's history compares, and those of
//! them that this device already holds.

use std::collections::BTreeMap;

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::principal_policy::get_current_principal_policy_bundle;
use tearleads_core::canonical::{StringMap, collect_btree_map};

use super::policy_history::VerifiedPrincipalHistorySummary;
use super::policy_history_bundle::try_load_cached_principal_history;
use super::policy_history_org::OrganizationGroupHeadDiff;
use super::policy_history_page::{EntriesByHash, PageDirectories};
use super::policy_history_proof::load_verified_principal_history_entry;
use super::policy_types::PrincipalHeadRef;
use crate::sync::SyncError;

/// Heads whose states the page compares, by group.
pub(super) fn needed_group_heads(
    directories: &PageDirectories,
) -> StringMap<Vec<PrincipalHeadRef>> {
    let mut needed: StringMap<Vec<PrincipalHeadRef>> = StringMap::new();
    let updated = |diff: &OrganizationGroupHeadDiff| {
        diff.updated
            .iter()
            .flat_map(|(previous, head)| [previous.clone(), head.clone()])
            .collect::<Vec<_>>()
    };
    for diff in &directories.changes {
        for head in diff.added.iter().cloned().chain(updated(diff)) {
            if let Some(heads) = needed.get_or_insert_default(&head.principal_id)
                && !heads.contains(&head)
            {
                heads.push(head);
            }
        }
    }
    needed
}

/// The newest verified history of a group that this device holds whole.
pub(super) fn held_history<S: StoragePort + ?Sized>(
    storage: &mut S,
    group_id: &str,
) -> Result<Option<VerifiedPrincipalHistorySummary>, SyncError> {
    match get_current_principal_policy_bundle(storage, "group", group_id)? {
        Some(held) => {
            try_load_cached_principal_history(storage, "group", group_id, &held.state_hash)
        }
        None => Ok(None),
    }
}

/// Entries of `heads` from the verified-history index, if this device holds
/// them all. A history read through a grant leaves only its index, which may be
/// partial or damaged: whatever it cannot prove is read again.
pub(super) fn held_index_entries<S: StoragePort + ?Sized>(
    storage: &mut S,
    heads: &[PrincipalHeadRef],
) -> Option<EntriesByHash> {
    let mut found = BTreeMap::new();
    for head in heads {
        let Ok(entry) = load_verified_principal_history_entry(storage, head, None, None) else {
            return None;
        };
        let _ = found.insert(head.state_hash.clone(), entry);
    }
    Some(found)
}

/// Entries of `heads` in `summary`, or `None` if it lacks one.
pub(super) fn entries_of(
    summary: VerifiedPrincipalHistorySummary,
    heads: &[PrincipalHeadRef],
) -> Option<EntriesByHash> {
    let mut entries: EntriesByHash =
        collect_btree_map(summary.entries.into_iter().filter_map(|entry| {
            let hash = entry.pointer("/state/stateHash")?.as_str()?.to_owned();
            Some((hash, entry))
        }));
    let mut found = BTreeMap::new();
    for head in heads {
        let (hash, entry) = entries.remove_entry(&head.state_hash)?;
        let _ = found.insert(hash, entry);
    }
    Some(found)
}
