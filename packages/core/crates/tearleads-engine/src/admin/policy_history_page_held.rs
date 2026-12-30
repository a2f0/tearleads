//! Group versions that a page of an organization's history compares, and those of
//! them that this device already holds.

use std::collections::{BTreeMap, VecDeque};

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::RepoError;
use tearleads_client::repos::principal_history::{
    OrganizationPolicyDirectoryRow, read_organization_policy_directories_range,
    write_organization_policy_directories,
};
use tearleads_client::repos::principal_policy::get_current_principal_policy_bundle;
use tearleads_core::canonical::{StringMap, StringSet, collect_btree_map};
use tearleads_core::keying::principal::principal_state_payload_ciphertext_hash;

use super::policy_history::VerifiedPrincipalHistorySummary;
use super::policy_history_bundle::try_load_cached_principal_history;
use super::policy_history_catch_up::{contains_head, false_group_policy, newer_checkpoint};
use super::policy_history_directory::{directory_in, founder_of, is_false_policy};
use super::policy_history_org::{
    OrganizationDirectoryPayloadEvidence, OrganizationGroupHeadDiff,
    PolicyHistorySource as HistoryGrant, VerifiedOrganizationDirectoryPayload,
    bind_organization_directory_payload, parse_organization_policy_history_page,
};
use super::policy_history_page::{EntriesByHash, PageDirectories, PageGroups, PageWindow};
use super::policy_history_page_cache::load_local_verified_summary;
use super::policy_history_page_step::{GroupRead, GroupReads};
use super::policy_history_proof::load_verified_principal_history_entry;
use super::policy_history_walk::parse_head_from_state;
use super::policy_types::PrincipalHeadRef;
use crate::sync::{SyncError, hex_lower};

/// Contiguous cryptographically bound organization directory payloads loaded
/// from local SQLite starting at `window.directory_version_range().0`.
pub(super) struct CachedDirectoryPrefix {
    /// Bound directory payloads in strictly ascending version order.
    pub(super) bound: Vec<VerifiedOrganizationDirectoryPayload>,
    /// `true` iff every version in the page window (including predecessor) is cached & bound.
    pub(super) is_complete: bool,
}

/// Heads whose states `changes` compare, by group.
pub(super) fn needed_group_heads_for_diffs(
    changes: &[OrganizationGroupHeadDiff],
) -> StringMap<Vec<PrincipalHeadRef>> {
    let mut needed: StringMap<Vec<PrincipalHeadRef>> = StringMap::new();
    let updated = |diff: &OrganizationGroupHeadDiff| {
        diff.updated
            .iter()
            .flat_map(|(previous, head)| [previous.clone(), head.clone()])
            .collect::<Vec<_>>()
    };
    for diff in changes {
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

/// Heads whose states the page compares, by group.
pub(super) fn needed_group_heads(
    directories: &PageDirectories,
) -> StringMap<Vec<PrincipalHeadRef>> {
    needed_group_heads_for_diffs(&directories.changes)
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

/// Persists bound, verified organization directory payloads into the local
/// `organization_policy_directories` cache inside a best-effort savepoint.
///
/// Propagates [`RepoError::SavepointRollbackFailed`] and storage-full errors
/// (`RepoError::aborts_outer_transaction`) because a failed rollback or
/// `SQLITE_FULL` auto-abort leaves the outer SQLite transaction dirty or dropped.
pub(crate) fn persist_verified_organization_directories<S: StoragePort + ?Sized>(
    storage: &mut S,
    verified: &[VerifiedOrganizationDirectoryPayload],
) -> Result<(), SyncError> {
    let rows: Vec<OrganizationPolicyDirectoryRow> = verified
        .iter()
        .filter_map(|item| {
            let version = i64::try_from(item.reference.version).ok()?;
            Some(OrganizationPolicyDirectoryRow {
                organization_id: item.reference.principal_id.clone(),
                version,
                state_hash: item.reference.state_hash.clone(),
                payload_ciphertext_hash: item.ciphertext_hash.clone(),
                ciphertext: item.ciphertext.clone(),
            })
        })
        .collect();
    if let Err(err) = write_organization_policy_directories(storage, &rows)
        && err.aborts_outer_transaction()
    {
        return Err(err.into());
    }
    Ok(())
}

/// Recomputes SHA-256 over a cached `organization_policy_directories` row's
/// `ciphertext` and binds it to the Merkle-verified signed `entry`.
pub(super) fn bind_cached_directory_row(
    organization_id: &str,
    reference: PrincipalHeadRef,
    ciphertext: &str,
    entry: &Value,
) -> Option<VerifiedOrganizationDirectoryPayload> {
    let ciphertext_hash = hex_lower(&principal_state_payload_ciphertext_hash(ciphertext));
    let descriptor = directory_in(ciphertext, organization_id).ok()?;
    let ev = OrganizationDirectoryPayloadEvidence {
        reference,
        ciphertext: ciphertext.to_owned(),
        ciphertext_hash,
        descriptor,
    };
    bind_organization_directory_payload(&ev, entry).ok()
}

fn directory_cache_key(version: u64, state_hash: &str) -> String {
    format!("{version}:{state_hash}")
}

/// Loads and cryptographically binds the longest contiguous cached directory
/// prefix starting at `window.directory_version_range().0`.
///
/// Recomputes SHA-256 over every cached row's `ciphertext` and binds it to the
/// Merkle-verified signed history entry in `window`. Stops immediately at the
/// first missing or tampered row so forged rows are never trusted or skipped.
pub(super) fn load_cached_directory_prefix<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    window: &PageWindow,
) -> Result<CachedDirectoryPrefix, SyncError> {
    let empty = CachedDirectoryPrefix {
        bound: Vec::new(),
        is_complete: false,
    };
    let (min_ver, max_ver) = window.directory_version_range();
    let (Ok(min_i64), Ok(max_i64)) = (i64::try_from(min_ver), i64::try_from(max_ver)) else {
        return Ok(empty);
    };
    let rows = match read_organization_policy_directories_range(
        storage,
        organization_id,
        min_i64,
        max_i64,
    ) {
        Ok(rows) => rows,
        Err(RepoError::CorruptRow(_)) => return Ok(empty),
        Err(err) => return Err(err.into()),
    };
    let mut by_key: StringMap<OrganizationPolicyDirectoryRow> = StringMap::new();
    for row in rows {
        if let Ok(ver) = u64::try_from(row.version) {
            let _ = by_key.insert(directory_cache_key(ver, &row.state_hash), row);
        }
    }
    let mut bound = Vec::new();
    let mut expected_count = 0_usize;
    let mut stopped = false;
    for entry in window.signed_entries() {
        expected_count += 1;
        if stopped {
            continue;
        }
        let Some(state) = entry.get("state") else {
            stopped = true;
            continue;
        };
        let Ok(reference) = parse_head_from_state(state) else {
            stopped = true;
            continue;
        };
        let Some(row) = by_key.get(&directory_cache_key(
            reference.version,
            &reference.state_hash,
        )) else {
            stopped = true;
            continue;
        };
        match bind_cached_directory_row(organization_id, reference, &row.ciphertext, entry) {
            Some(verified) => bound.push(verified),
            None => stopped = true,
        }
    }
    let is_complete = expected_count > 0 && bound.len() == expected_count;
    Ok(CachedDirectoryPrefix { bound, is_complete })
}

/// Loads the locally held `Admins` bundle and fails closed if it is a false
/// policy with respect to `admins_head` and `founder`.
pub(super) fn load_checked_held_admins<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    admins_head: &PrincipalHeadRef,
    founder: Option<&str>,
) -> Result<Option<VerifiedPrincipalHistorySummary>, SyncError> {
    let held_admins = held_history(storage, &admins_head.principal_id)?;
    if held_admins
        .as_ref()
        .is_some_and(|held| is_false_policy(held, admins_head, &admins_head.principal_id, founder))
    {
        return Err(false_group_policy(
            organization_id,
            &admins_head.principal_id,
        ));
    }
    Ok(held_admins)
}

/// Resolves all locally held entries for `needed` heads of `group_id`.
///
/// Fails closed with [`false_group_policy`] if the held bundle for `group_id`
/// violates any authority or fork rule against `needed`, `admin_group_id`, or
/// `founder`. Falls back to the Merkle-verified history index when no bundle
/// holds all needed entries.
pub(super) fn resolve_held_group_entries<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    group_id: &str,
    admin_group_id: &str,
    founder: Option<&str>,
    held_admins: Option<&VerifiedPrincipalHistorySummary>,
    needed: &[PrincipalHeadRef],
) -> Result<Option<EntriesByHash>, SyncError> {
    let held = if group_id == admin_group_id {
        held_admins.cloned()
    } else {
        held_history(storage, group_id)?
    };
    if let Some(held) = held {
        if needed
            .iter()
            .any(|head| is_false_policy(&held, head, admin_group_id, founder))
        {
            return Err(false_group_policy(organization_id, group_id));
        }
        if let Some(entries) = entries_of(held, needed) {
            return Ok(Some(entries));
        }
    }
    Ok(held_index_entries(storage, needed))
}

/// Trims `bound` to the longest prefix whose versions are strictly below
/// `window.before_version - 1` and whose cited group heads are all held
/// locally (failing closed if any held group bundle is false).
///
/// Works both when `bound` is partial and when every directory in `window` is
/// already cached (so a replay-from-start warmer keeps its `afterVersion`
/// delta path while fetching a newly changed group).
pub(super) fn longest_held_cached_directory_prefix<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    window: &PageWindow,
    bound: &[VerifiedOrganizationDirectoryPayload],
) -> Result<(Vec<VerifiedOrganizationDirectoryPayload>, Option<u64>), SyncError> {
    let max_after = window.before_version.saturating_sub(2);
    if max_after < 1 {
        return Ok((Vec::new(), None));
    }
    let candidates: Vec<&VerifiedOrganizationDirectoryPayload> = bound
        .iter()
        .take_while(|item| item.reference.version <= max_after)
        .collect();
    let Some(last) = candidates.last() else {
        return Ok((Vec::new(), None));
    };
    let admin_group_id = last.descriptor.admin_group_id.as_str();
    let founder = founder_of(storage, organization_id)?;
    let held_admins = if let Some(admins_head) = last
        .descriptor
        .group_heads
        .iter()
        .find(|h| h.principal_id == admin_group_id)
    {
        load_checked_held_admins(storage, organization_id, admins_head, founder.as_deref())?
    } else {
        held_history(storage, admin_group_id)?
    };
    let prefix_owned: Vec<VerifiedOrganizationDirectoryPayload> =
        candidates.into_iter().cloned().collect();
    let diffs = window.prefix_group_head_diffs(&prefix_owned);
    let offset = prefix_owned.len().saturating_sub(diffs.len());
    // Cache each group's held bundle across all version diffs in this window so
    // a group edited across many versions is read from SQLite at most once.
    let mut held_cache: StringMap<Option<VerifiedPrincipalHistorySummary>> = StringMap::new();
    let mut kept = offset;
    for (idx, diff) in diffs.iter().enumerate() {
        let mut all_held = true;
        for (group_id, needed) in needed_group_heads_for_diffs(std::slice::from_ref(diff)) {
            let held = if group_id == admin_group_id {
                held_admins.as_ref()
            } else {
                if !held_cache.contains_key(&group_id) {
                    let loaded = held_history(storage, &group_id)?;
                    let _ = held_cache.insert(group_id.clone(), loaded);
                }
                held_cache.get(&group_id).and_then(Option::as_ref)
            };
            let resolved = if let Some(held) = held {
                if needed
                    .iter()
                    .any(|head| is_false_policy(held, head, admin_group_id, founder.as_deref()))
                {
                    return Err(false_group_policy(organization_id, &group_id));
                }
                needed.iter().all(|head| {
                    held.entries.iter().any(|entry| {
                        entry.pointer("/state/stateHash").and_then(Value::as_str)
                            == Some(head.state_hash.as_str())
                    })
                }) || held_index_entries(storage, &needed).is_some()
            } else {
                held_index_entries(storage, &needed).is_some()
            };
            if !resolved {
                all_held = false;
                break;
            }
        }
        if !all_held {
            break;
        }
        kept = offset + idx + 1;
    }
    if kept == 0 {
        return Ok((Vec::new(), None));
    }
    let mut trimmed = prefix_owned;
    trimmed.truncate(kept);
    let after_version = trimmed.last().map(|item| item.reference.version);
    Ok((trimmed, after_version))
}

/// Parses & binds an organization directory response (merging any bound
/// `cached_prefix`), persists newly verified delta directories, resolves held
/// groups locally, and queues remaining group reads with `Admins` first.
pub(super) fn plan_directory_group_reads<S: StoragePort + ?Sized>(
    storage: &mut S,
    window: PageWindow,
    cached_prefix: &[VerifiedOrganizationDirectoryPayload],
    after_version: Option<u64>,
    body: &Value,
) -> Result<GroupReads, SyncError> {
    let page = parse_organization_policy_history_page(
        body,
        &window.head.principal_id,
        &window.head.state_hash,
        Some(window.before_version),
        after_version,
    )?;
    let (directories, newly_verified) =
        window.bind_directory_payloads_with_prefix(cached_prefix, &page.organization_payloads)?;
    persist_verified_organization_directories(storage, &newly_verified)?;
    let mut reads = GroupReads {
        window,
        groups: PageGroups {
            directories,
            states: BTreeMap::new(),
            pending: StringSet::new(),
            unavailable: StringSet::new(),
        },
        authority: None,
        queue: VecDeque::new(),
    };
    let admins = reads.groups.directories.admins.clone();
    let admin_group_id = admins.principal_id.clone();
    let founder = founder_of(storage, &page.organization_id)?;
    let held_admins =
        load_checked_held_admins(storage, &page.organization_id, &admins, founder.as_deref())?;
    for (group_id, needed) in needed_group_heads(&reads.groups.directories) {
        if let Some(entries) = resolve_held_group_entries(
            storage,
            &page.organization_id,
            &group_id,
            &admin_group_id,
            founder.as_deref(),
            held_admins.as_ref(),
            &needed,
        )? {
            reads.groups.states.extend(entries);
            continue;
        }
        reads.queue.push_back(GroupRead {
            source: grant_for(&page.group_sources, &group_id)?,
            needed,
        });
    }
    let is_admins = |read: &GroupRead| read.source.head.principal_id == admin_group_id;
    if let Some(index) = reads.queue.iter().position(is_admins) {
        if let Some(admins) = reads.queue.remove(index) {
            reads.queue.push_front(admins);
        }
    } else if !reads.queue.is_empty() {
        let source = grant_for(&page.group_sources, &admin_group_id)?;
        let newest = newer_checkpoint(storage, "group", &admin_group_id, source.head.version)?;
        let newest = newest.as_ref().unwrap_or(&source.head.state_hash);
        let resolved_admins = match held_admins {
            Some(held) => Some(held),
            None => load_local_verified_summary(
                storage,
                &page.organization_id,
                "group",
                &admin_group_id,
                newest,
                false,
            )?,
        };
        if resolved_admins
            .as_ref()
            .is_some_and(|held| is_false_policy(held, &admins, &admin_group_id, founder.as_deref()))
        {
            return Err(false_group_policy(&page.organization_id, &admin_group_id));
        }
        match resolved_admins {
            Some(held)
                if contains_head(&held, newest) && contains_head(&held, &admins.state_hash) =>
            {
                reads.authority = Some(held.external_authority());
            }
            _ => reads.queue.push_front(GroupRead {
                source,
                // The server lists `source`, and only the directory is signed.
                needed: vec![admins],
            }),
        }
    }
    Ok(reads)
}

fn grant_for(sources: &[HistoryGrant], group_id: &str) -> Result<HistoryGrant, SyncError> {
    sources
        .iter()
        .find(|source| source.head.principal_id == group_id)
        .cloned()
        .ok_or_else(|| SyncError::protocol("organization policy history is missing a group"))
}
