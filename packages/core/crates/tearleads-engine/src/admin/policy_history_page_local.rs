//! Zero-HTTP local-first verified policy history page snapshot reader.
//!
//! Reads whatever verified history entries, cryptographically bound directory
//! payloads, and held group histories are already persisted in local SQLite for
//! a pinned organization or group head. Works completely offline and fails
//! closed on any false group policy or corrupted directory binding.

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::RepoError;
use tearleads_client::repos::checkpoints::{PrincipalPolicyPin, get_principal_policy_checkpoint};
use tearleads_client::repos::principal_history::read_organization_policy_directories_range;

use super::policy_history_catch_up::{contains_head, false_group_policy};
use super::policy_history_directory::{founder_of, held_directory, is_false_policy};
use super::policy_history_page::PageWindow;
use super::policy_history_page_cache::{
    load_local_resumed_summary, load_local_verified_summary, resolve_local_page_groups,
    truncate_summary_to_hash,
};
use super::policy_history_page_held::{
    bind_cached_directory_row, held_history, load_cached_directory_prefix,
};
use super::policy_history_walk::parse_head_from_state;
use super::policy_types::OrganizationAuthorityDescriptor;
use crate::sync::SyncError;

/// Principal scope of a local policy history page snapshot.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LocalPolicyHistoryPrincipalType {
    /// Organization policy history page (includes `groupChanges`).
    Organization,
    /// Group policy history page.
    Group,
}

/// Verified local-first policy history page snapshot.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalPolicyHistorySnapshot {
    /// Canonical encoded page JSON (same schema as `loadPolicyHistoryPage`).
    pub page: Value,
    /// `true` iff every directory and cited group detail on this page is
    /// already verified and held locally.
    pub is_complete: bool,
}

/// Reads a verified local-first snapshot of one policy history page from SQLite.
///
/// Performs zero HTTP. Returns `Ok(None)` if local SQLite does not yet hold the
/// Merkle-verified principal history covering `pinned_state_hash` (or if
/// `before_version` falls outside the verified history, or for a group when no
/// verified local organization directory vouches for that group). For
/// organization pages, any group whose needed states are not held locally is
/// reported as `"pending"` (`"unavailable"` is determined only when the server
/// withholds a deleted group's history during a remote read and is not
/// persisted locally).
///
/// # Errors
/// Returns [`SyncError`] on storage error or fail-closed false group policy detection.
pub fn read_local_policy_history_page<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    principal_type: LocalPolicyHistoryPrincipalType,
    principal_id: &str,
    pinned_state_hash: &str,
    before_version: Option<u64>,
) -> Result<Option<LocalPolicyHistorySnapshot>, SyncError> {
    match principal_type {
        LocalPolicyHistoryPrincipalType::Organization => read_local_organization_page(
            storage,
            organization_id,
            principal_id,
            pinned_state_hash,
            before_version,
        ),
        LocalPolicyHistoryPrincipalType::Group => read_local_group_page(
            storage,
            organization_id,
            principal_id,
            pinned_state_hash,
            before_version,
        ),
    }
}

fn read_local_organization_page<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    principal_id: &str,
    pinned_state_hash: &str,
    before_version: Option<u64>,
) -> Result<Option<LocalPolicyHistorySnapshot>, SyncError> {
    let Some(summary) = load_local_verified_summary(
        storage,
        organization_id,
        "organization",
        principal_id,
        pinned_state_hash,
        true,
    )?
    else {
        return Ok(None);
    };
    let Ok(window) = PageWindow::new(&summary, before_version) else {
        return Ok(None);
    };
    let cached = load_cached_directory_prefix(storage, organization_id, &window)?;
    let (page, is_complete) = if cached.is_complete {
        let directories = window.directories_from_bound(&cached.bound)?;
        let (groups, complete) = resolve_local_page_groups(storage, organization_id, directories)?;
        (window.encode_organization(Some(&groups))?, complete)
    } else {
        (window.encode_organization(None)?, false)
    };
    Ok(Some(LocalPolicyHistorySnapshot { page, is_complete }))
}

fn read_local_group_page<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    principal_id: &str,
    pinned_state_hash: &str,
    before_version: Option<u64>,
) -> Result<Option<LocalPolicyHistorySnapshot>, SyncError> {
    let Some((directory, founder)) =
        load_local_org_directory_and_founder(storage, organization_id)?
    else {
        return Ok(None);
    };
    let Some(named) = directory
        .group_heads
        .iter()
        .find(|head| head.principal_id == principal_id)
    else {
        return Ok(None);
    };
    let admins_id = directory.admin_group_id.as_str();
    let full_summary = if let Some(held) = held_history(storage, principal_id)? {
        held
    } else {
        let Some(resumed) =
            load_local_resumed_summary(storage, organization_id, "group", principal_id)?
        else {
            return Ok(None);
        };
        resumed
    };
    if is_false_policy(&full_summary, named, admins_id, founder.as_deref()) {
        return Err(false_group_policy(organization_id, principal_id));
    }
    // Local group history must contain the state vouched for by the
    // organization's verified directory before we present it as verified.
    if !contains_head(&full_summary, &named.state_hash) {
        return Ok(None);
    }
    let Some(summary) = truncate_summary_to_hash(full_summary, pinned_state_hash) else {
        return Ok(None);
    };
    let Ok(window) = PageWindow::new(&summary, before_version) else {
        return Ok(None);
    };
    Ok(Some(LocalPolicyHistorySnapshot {
        page: window.encode()?,
        is_complete: true,
    }))
}

/// Loads the organization's verified directory and founder user ID from local
/// SQLite, supporting both bundle-holding and projection-only devices.
fn load_local_org_directory_and_founder<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
) -> Result<Option<(OrganizationAuthorityDescriptor, Option<String>)>, SyncError> {
    if let Some(directory) = held_directory(storage, organization_id)? {
        let founder = founder_of(storage, organization_id)?;
        return Ok(Some((directory, founder)));
    }
    let Some(checkpoint) =
        get_principal_policy_checkpoint(storage, "organization", organization_id)?
    else {
        return Ok(None);
    };
    let PrincipalPolicyPin::Pinned {
        version,
        state_hash,
        ..
    } = checkpoint.pin
    else {
        return Ok(None);
    };
    if checkpoint.organization_id != organization_id {
        return Ok(None);
    }
    let Some(org_summary) = load_local_verified_summary(
        storage,
        organization_id,
        "organization",
        organization_id,
        &state_hash,
        false,
    )?
    else {
        return Ok(None);
    };
    let Some(head_entry) = org_summary.entries.last() else {
        return Ok(None);
    };
    let Some(state) = head_entry.get("state") else {
        return Ok(None);
    };
    let Ok(reference) = parse_head_from_state(state) else {
        return Ok(None);
    };
    let rows = match read_organization_policy_directories_range(
        storage,
        organization_id,
        version,
        version,
    ) {
        Ok(rows) => rows,
        Err(RepoError::CorruptRow(_)) => return Ok(None),
        Err(err) => return Err(err.into()),
    };
    let Some(row) = rows
        .into_iter()
        .find(|row| row.version == version && row.state_hash == state_hash)
    else {
        return Ok(None);
    };
    let Some(verified) =
        bind_cached_directory_row(organization_id, reference, &row.ciphertext, head_entry)
    else {
        return Ok(None);
    };
    let founder = org_summary
        .entries
        .first()
        .and_then(|entry| entry.pointer("/state/signerUserId"))
        .and_then(Value::as_str)
        .map(str::to_owned);
    Ok(Some((verified.descriptor, founder)))
}
