//! Zero-HTTP local-first verified policy history page snapshot reader.
//!
//! Reads whatever verified history entries, cryptographically bound directory
//! payloads, and held group histories are already persisted in local SQLite for
//! a pinned organization or group head. Works completely offline and fails
//! closed on any false group policy or corrupted directory binding.

use serde_json::Value;
use tearleads_client::ports::StoragePort;

use super::policy_history_page::PageWindow;
use super::policy_history_page_cache::{load_local_verified_summary, resolve_local_page_groups};
use super::policy_history_page_held::load_cached_directory_prefix;
use crate::sync::SyncError;

/// Principal scope of a local policy history page snapshot.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LocalPolicyHistoryPrincipalType {
    /// Organization policy history page (includes `groupChanges`).
    Organization,
    /// Group policy history page.
    Group,
}

impl LocalPolicyHistoryPrincipalType {
    const fn as_str(self) -> &'static str {
        match self {
            Self::Organization => "organization",
            Self::Group => "group",
        }
    }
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
/// `before_version` falls outside the verified history).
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
    let Some(summary) = load_local_verified_summary(
        storage,
        organization_id,
        principal_type.as_str(),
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
    let (page, is_complete) = match principal_type {
        LocalPolicyHistoryPrincipalType::Group => (window.encode()?, true),
        LocalPolicyHistoryPrincipalType::Organization => {
            let cached = load_cached_directory_prefix(storage, organization_id, &window)?;
            if cached.is_complete {
                let directories = window.directories_from_bound(&cached.bound)?;
                let (groups, complete) =
                    resolve_local_page_groups(storage, organization_id, directories)?;
                (window.encode_organization(Some(&groups))?, complete)
            } else {
                (window.encode_organization(None)?, false)
            }
        }
    };
    Ok(Some(LocalPolicyHistorySnapshot { page, is_complete }))
}
