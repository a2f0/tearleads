//! Zero-HTTP local verified policy summary & warmth helpers shared by
//! `policy_history_page_step`, `policy_history_page_local`, and the background
//! active-org policy warmer.

use std::collections::BTreeMap;

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::RepoError;
use tearleads_client::repos::checkpoints::{PrincipalPolicyPin, get_principal_policy_checkpoint};
use tearleads_core::canonical::StringSet;

use super::policy_history::parse::{VerifiedHistoryEntriesRef, parse_head_from_state};
use super::policy_history::{
    VerifiedPrincipalHistorySummary, authority_states_of, principal_history_scope_id,
};
use super::policy_history_bundle::try_load_cached_principal_history;
use super::policy_history_catch_up::contains_head;
use super::policy_history_directory::founder_of;
use super::policy_history_page::{PageDirectories, PageGroups, PageWindow};
use super::policy_history_page_held::{
    held_index_entries, load_cached_directory_prefix, load_checked_held_admins, needed_group_heads,
    resolve_held_group_entries,
};
use super::policy_history_persist::assert_no_checkpoint_rollback;
use super::policy_history_resume::{
    ResumeHistoryOutcome, ResumeHistoryRequest, try_resume_verified_history,
};
use super::policy_signer_identities::ProjectionView;
use crate::sync::SyncError;

/// Resolves all locally held group states for a complete bound `directories`
/// window, marking missing groups as `pending` and returning whether every
/// needed group (plus `Admins`) is held locally. Fails closed on false policy.
pub(super) fn resolve_local_page_groups<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    directories: PageDirectories,
) -> Result<(PageGroups, bool), SyncError> {
    let admins = directories.admins.clone();
    let admin_group_id = admins.principal_id.clone();
    let founder = founder_of(storage, organization_id)?;
    let held_admins =
        load_checked_held_admins(storage, organization_id, &admins, founder.as_deref())?;
    let admins_held = held_admins
        .as_ref()
        .is_some_and(|held| contains_head(held, &admins.state_hash))
        || held_index_entries(storage, std::slice::from_ref(&admins)).is_some();
    let mut states = BTreeMap::new();
    let mut pending = StringSet::new();
    for (group_id, needed) in needed_group_heads(&directories) {
        if let Some(entries) = resolve_held_group_entries(
            storage,
            organization_id,
            &group_id,
            &admin_group_id,
            founder.as_deref(),
            held_admins.as_ref(),
            &needed,
        )? {
            states.extend(entries);
            continue;
        }
        let _ = pending.insert(group_id);
    }
    let is_complete = admins_held && pending.is_empty();
    Ok((
        PageGroups {
            directories,
            states,
            pending,
            unavailable: StringSet::new(),
        },
        is_complete,
    ))
}

fn build_verified_summary(
    scope_id: String,
    head: super::policy_types::PrincipalHeadRef,
    entries: Vec<Value>,
) -> Option<VerifiedPrincipalHistorySummary> {
    let authority_states = authority_states_of(VerifiedHistoryEntriesRef::from_verified(&entries))?;
    let last_entry = entries.last();
    let member_user_ids = last_entry
        .and_then(|e| e.get("projection"))
        .map(|p| ProjectionView(p).member_user_ids())
        .unwrap_or_default();
    let encapsulation_public_key = last_entry
        .and_then(|e| e.pointer("/state/encapsulationPublicKey"))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let tree_size = head.version;
    Some(VerifiedPrincipalHistorySummary {
        scope_id,
        head,
        encapsulation_public_key,
        member_user_ids,
        current_bundle: None,
        entries,
        authority_states,
        index_root_hash: String::new(),
        tree_size,
        pages_fetched: 0,
    })
}

/// Truncates a verified summary to an earlier verified prefix ending at
/// `expected_state_hash`, or returns `None` if `expected_state_hash` is absent.
pub(super) fn truncate_summary_to_hash(
    summary: VerifiedPrincipalHistorySummary,
    expected_state_hash: &str,
) -> Option<VerifiedPrincipalHistorySummary> {
    if summary.head.state_hash == expected_state_hash {
        return Some(summary);
    }
    let pos = summary.entries.iter().position(|entry| {
        entry.pointer("/state/stateHash").and_then(Value::as_str) == Some(expected_state_hash)
    })?;
    let mut entries = summary.entries;
    entries.truncate(pos + 1);
    let head = parse_head_from_state(entries.last()?.get("state")?).ok()?;
    build_verified_summary(summary.scope_id, head, entries)
}

/// Loads the full untruncated locally verified prefix summary for a principal
/// from `principal_history_*`, performing zero HTTP.
pub(super) fn load_local_resumed_summary<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    principal_type: &str,
    principal_id: &str,
) -> Result<Option<VerifiedPrincipalHistorySummary>, SyncError> {
    let req = ResumeHistoryRequest {
        organization_id,
        principal_type,
        principal_id,
        checkpoint: &PrincipalPolicyPin::OwnerOnly,
        external_authority: None,
        check_external_authority: false,
        expected_references: &[],
    };
    let ResumeHistoryOutcome::Valid(resumed) = try_resume_verified_history(storage, &req)? else {
        return Ok(None);
    };
    let entries: Vec<Value> = resumed
        .leaf_entries
        .into_iter()
        .map(|(_, entry)| entry)
        .collect();
    Ok(build_verified_summary(
        principal_history_scope_id(principal_type, principal_id),
        resumed.head,
        entries,
    ))
}

/// Loads a locally verified principal history summary matching
/// `expected_state_hash` (either directly at the head, or as a verified prefix
/// when `allow_prefix_truncation` is `true` and local history has advanced past
/// `expected_state_hash`). Performs zero HTTP.
pub(super) fn load_local_verified_summary<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    principal_type: &str,
    principal_id: &str,
    expected_state_hash: &str,
    allow_prefix_truncation: bool,
) -> Result<Option<VerifiedPrincipalHistorySummary>, SyncError> {
    if let Some(summary) = try_load_cached_principal_history(
        storage,
        principal_type,
        principal_id,
        expected_state_hash,
    )? {
        return Ok(Some(summary));
    }
    let Some(full) =
        load_local_resumed_summary(storage, organization_id, principal_type, principal_id)?
    else {
        return Ok(None);
    };
    if full.head.state_hash == expected_state_hash {
        return Ok(Some(full));
    }
    if allow_prefix_truncation {
        return Ok(truncate_summary_to_hash(full, expected_state_hash));
    }
    Ok(None)
}

/// Loads a locally verified organization summary at `expected_state_hash` only
/// when the local checkpoint is already pinned for `organization_id` and not
/// ahead of `expected_state_hash` (so rollback/equivocation checks stay intact).
pub(super) fn load_pinned_local_org_summary<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    expected_state_hash: &str,
) -> Result<Option<VerifiedPrincipalHistorySummary>, SyncError> {
    let Some(row) = get_principal_policy_checkpoint(storage, "organization", organization_id)?
    else {
        return Ok(None);
    };
    if row.organization_id != organization_id
        || !matches!(row.pin, PrincipalPolicyPin::Pinned { .. })
    {
        return Ok(None);
    }
    let Some(summary) = load_local_verified_summary(
        storage,
        organization_id,
        "organization",
        organization_id,
        expected_state_hash,
        false,
    )?
    else {
        return Ok(None);
    };
    if assert_no_checkpoint_rollback(&summary.head, &row.pin).is_err() {
        return Ok(None);
    }
    Ok(Some(summary))
}

/// Returns `Ok(true)` iff local SQLite already holds the verified organization
/// history at `expected_org_state_hash`, every cryptographically bound
/// directory payload in the latest display window (up to 32 versions plus
/// predecessor), and every group head cited by that window. Performs zero HTTP.
///
/// # Errors
/// Returns [`SyncError::Repo`] on unexpected storage failure.
pub fn is_org_policy_window_warm<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    expected_org_state_hash: &str,
) -> Result<bool, SyncError> {
    let Some(summary) = load_local_verified_summary(
        storage,
        organization_id,
        "organization",
        organization_id,
        expected_org_state_hash,
        false,
    )?
    else {
        return Ok(false);
    };
    let Ok(window) = PageWindow::new(&summary, None) else {
        return Ok(false);
    };
    let cached = load_cached_directory_prefix(storage, organization_id, &window)?;
    if !cached.is_complete {
        return Ok(false);
    }
    let Ok(directories) = window.directories_from_bound(&cached.bound) else {
        return Ok(false);
    };
    match resolve_local_page_groups(storage, organization_id, directories) {
        Ok((_, is_complete)) => Ok(is_complete),
        Err(SyncError::Repo(RepoError::FalseGroupPolicy(_)) | SyncError::Keying(_)) => Ok(false),
        Err(err) => Err(err),
    }
}
