//! Incremental resume planning and page-1 wire overlap helpers for
//! [`super::policy_history_step::PolicyHistoryReadStep`].

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::checkpoints::PrincipalPolicyPin;
use tearleads_core::keying::principal::history_index_leaf;
use tearleads_core::keying::principal::policy::{
    PolicyChainEntryInput, normalize_policy_chain_entry,
};
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode, read_artifact};
use tearleads_core::transparency::digest_from_hex;

use super::policy_history_resume::{
    ResumeHistoryOutcome, ResumeHistoryRequest, ResumedVerifiedHistory, try_resume_verified_history,
};
use super::policy_history_step::{PolicyHistoryRead, PolicyHistorySource};
use super::policy_history_walk::{
    HistoryWalkState, VerifiedPageSlice, extract_state_hash, validate_principal_kind,
};
use super::wire::push_query_param;
use crate::sync::{SyncError, artifact_from_json, is_sha256_hex, validate_path_segment};

/// Validates `read` and returns the head hash it already names.
pub(super) fn validate_requested_head(
    read: &PolicyHistoryRead,
) -> Result<Option<String>, SyncError> {
    validate_principal_kind(&read.principal_type)?;
    validate_path_segment(&read.principal_id, "principalId")?;
    match &read.source {
        PolicyHistorySource::Principal {
            pinned_state_hash, ..
        } => {
            if pinned_state_hash
                .as_deref()
                .is_some_and(|hash| !is_sha256_hex(hash))
            {
                return Err(SyncError::protocol("pinned stateHash must be 64-hex"));
            }
            Ok(pinned_state_hash.clone())
        }
        PolicyHistorySource::Projection { grant } => {
            if grant.is_empty() || grant.len() > 4096 {
                return Err(SyncError::protocol(
                    "projection history grant must be 1..=4096 bytes",
                ));
            }
            Ok(None)
        }
    }
}

/// Builds the GET request URL for one history page.
pub(super) fn build_history_page_path(
    read: &PolicyHistoryRead,
    active_pin: Option<&str>,
    after_version: u64,
) -> String {
    let after_version = after_version.to_string();
    match &read.source {
        PolicyHistorySource::Principal { .. } => {
            let mut path = format!(
                "/principals/{}/{}/policy",
                read.principal_type, read.principal_id
            );
            if let Some(pin) = active_pin {
                push_query_param(&mut path, "stateHash", pin);
                push_query_param(&mut path, "afterVersion", &after_version);
            }
            path
        }
        PolicyHistorySource::Projection { grant } => {
            let mut path = "/principals/history".to_owned();
            push_query_param(&mut path, "grant", grant);
            push_query_param(&mut path, "afterVersion", &after_version);
            path
        }
    }
}

/// Pins `active_pin` to `current_state.stateHash` or refuses a mismatch.
pub(super) fn assert_or_pin_page_state_hash(
    active_pin: &mut Option<String>,
    current_state: &Value,
) -> Result<(), SyncError> {
    let page_hash = extract_state_hash(current_state)?;
    match active_pin.as_deref() {
        Some(expected) if expected != page_hash => {
            Err(SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::HashMismatch,
                format!(
                    "principal history currentState.stateHash mismatch: expected {expected}, got {page_hash}"
                ),
            )))
        }
        Some(_) => Ok(()),
        None => {
            *active_pin = Some(page_hash);
            Ok(())
        }
    }
}

/// Initial walk configuration chosen before issuing the first HTTP request.
pub(super) struct PlannedWalkStart {
    pub(super) state: HistoryWalkState,
    pub(super) after_version: u64,
    pub(super) resumed_from_version: u64,
    pub(super) unpinned_resume: Option<Box<ResumedVerifiedHistory>>,
}

/// Plans whether a read can resume from a verified local format-v2 prefix,
/// must fail immediately with rollback, or starts fresh at version 0.
pub(super) fn plan_walk_start<S: StoragePort + ?Sized>(
    storage: &mut S,
    read: &PolicyHistoryRead,
    checkpoint: &PrincipalPolicyPin,
) -> Result<PlannedWalkStart, SyncError> {
    let outcome = try_resume_verified_history(
        storage,
        &ResumeHistoryRequest {
            organization_id: &read.organization_id,
            principal_type: &read.principal_type,
            principal_id: &read.principal_id,
            checkpoint,
            external_authority: read.external_authority.as_ref(),
            check_external_authority: true,
            expected_references: &read.expected_references,
        },
    )?;
    let fresh = |replaces: bool| {
        let mut state = HistoryWalkState::new();
        state.replaces_rejected_prefix = replaces;
        PlannedWalkStart {
            state,
            after_version: 0,
            resumed_from_version: 0,
            unpinned_resume: None,
        }
    };
    let ResumeHistoryOutcome::Valid(resumed) = outcome else {
        return Ok(fresh(matches!(outcome, ResumeHistoryOutcome::Rejected)));
    };
    match &read.source {
        PolicyHistorySource::Principal {
            pinned_state_hash: Some(pin),
            ..
        } => {
            if resumed.head.state_hash == *pin {
                if resumed.head.version >= 2 {
                    let target_len = usize::try_from(resumed.head.version - 1).unwrap_or(0);
                    if let Some(prev) = resumed.truncate_to(target_len) {
                        let ver = prev.head.version;
                        return Ok(PlannedWalkStart {
                            state: HistoryWalkState::resumed_from(prev),
                            after_version: ver,
                            resumed_from_version: ver,
                            unpinned_resume: None,
                        });
                    }
                }
                return Ok(fresh(false));
            }
            if let Some(found_ver) = resumed.version_of_state_hash(pin) {
                if let PrincipalPolicyPin::Pinned {
                    version: cp_ver, ..
                } = checkpoint
                    && u64::try_from(*cp_ver).is_ok_and(|cp| found_ver < cp)
                {
                    return Err(SyncError::Keying(KeyingRefusal::verification(
                        KeyingVerificationCode::Rollback,
                        "Requested principal history predates the local checkpoint",
                    )));
                }
                return Ok(fresh(false));
            }
            let ver = resumed.head.version;
            Ok(PlannedWalkStart {
                state: HistoryWalkState::resumed_from(*resumed),
                after_version: ver,
                resumed_from_version: ver,
                unpinned_resume: None,
            })
        }
        PolicyHistorySource::Projection { .. } => {
            let ver = resumed.head.version;
            Ok(PlannedWalkStart {
                state: HistoryWalkState::resumed_from(*resumed),
                after_version: ver,
                resumed_from_version: ver,
                unpinned_resume: None,
            })
        }
        PolicyHistorySource::Principal {
            pinned_state_hash: None,
            ..
        } => Ok(PlannedWalkStart {
            state: HistoryWalkState::new(),
            after_version: 0,
            resumed_from_version: 0,
            unpinned_resume: Some(resumed),
        }),
    }
}

/// Outcome of applying local-prefix overlap checks to page 1.
pub(super) enum PageOneResumeAction {
    /// Proceed with `SignerWarmup` and `walk_and_verify_page` on `page`.
    VerifyPage,
    /// Head is unchanged and matches the verified prefix; finish immediately.
    FinishUnchanged,
    /// Multi-page unpinned history matched through `after_version`; fetch next page.
    RequestNextPage,
}

/// Applies local-prefix overlap skipping to page 1 for unpaginated responses
/// (legacy mocks omitting `historyPage`) or unpinned newest reads.
pub(super) fn apply_page_one_resume(
    state: &mut HistoryWalkState,
    after_version: &mut u64,
    resumed_from_version: &mut u64,
    unpinned_resume: &mut Option<Box<ResumedVerifiedHistory>>,
    body: &Value,
    page: &mut VerifiedPageSlice,
) -> PageOneResumeAction {
    if *after_version > 0
        && state.pages_fetched == 0
        && body.get("historyPage").is_none_or(Value::is_null)
    {
        let k = state.leaf_entries.len();
        if page.entries.len() == k
            && wire_prefix_matches_slice(&state.leaf_entries, &page.entries, k)
        {
            state.pages_fetched = 1;
            return PageOneResumeAction::FinishUnchanged;
        }
        if page.entries.len() > k
            && wire_prefix_matches_slice(&state.leaf_entries, &page.entries, k)
        {
            page.entries = page.entries.split_off(k);
        } else {
            let replaces = state.replaces_rejected_prefix;
            *state = HistoryWalkState::new();
            state.replaces_rejected_prefix = replaces;
            *after_version = 0;
            *resumed_from_version = 0;
        }
    }
    if *after_version == 0
        && state.pages_fetched == 0
        && let Some(resumed) = unpinned_resume.take()
    {
        let k = resumed.leaf_entries.len();
        let k_u64 = resumed.head.version;
        if page.next_after_version.is_none()
            && page.entries.len() == k
            && wire_prefix_matches_slice(&resumed.leaf_entries, &page.entries, k)
        {
            *state = HistoryWalkState::resumed_from(*resumed);
            state.pages_fetched = 1;
            return PageOneResumeAction::FinishUnchanged;
        }
        if page.next_after_version.is_none()
            && page.entries.len() > k
            && wire_prefix_matches_slice(&resumed.leaf_entries, &page.entries, k)
        {
            *state = HistoryWalkState::resumed_from(*resumed);
            *after_version = k_u64;
            page.entries = page.entries.split_off(k);
        } else if let Some(next) = page.next_after_version
            && next <= k_u64
            && wire_prefix_matches_slice(&resumed.leaf_entries, &page.entries, page.entries.len())
        {
            let head_ver = page
                .current_state
                .get("version")
                .and_then(Value::as_u64)
                .unwrap_or(0);
            let head_hash = page.current_state.get("stateHash").and_then(Value::as_str);
            if head_ver == k_u64 && head_hash == Some(resumed.head.state_hash.as_str()) {
                *state = HistoryWalkState::resumed_from(*resumed);
                state.pages_fetched = 1;
                return PageOneResumeAction::FinishUnchanged;
            }
            if head_ver > k_u64 {
                *state = HistoryWalkState::resumed_from(*resumed);
                state.pages_fetched = 1;
                *after_version = k_u64;
                *resumed_from_version = k_u64;
                return PageOneResumeAction::RequestNextPage;
            }
        }
    }
    PageOneResumeAction::VerifyPage
}

/// Verifies that `wire_entries[..check_len]` cryptographically matches
/// `stored_entries[..check_len]` (matching leaf hash and normalized state/
/// projection/grant roots, tolerating unsigned `createdAt` differences).
#[must_use]
pub(crate) fn wire_prefix_matches_slice(
    stored_entries: &[(String, Value)],
    wire_entries: &[Value],
    check_len: usize,
) -> bool {
    if check_len == 0 || check_len > stored_entries.len() || check_len > wire_entries.len() {
        return false;
    }
    for idx in 0..check_len {
        let Some((stored_leaf_hex, stored_entry)) = stored_entries.get(idx) else {
            return false;
        };
        let Some(wire_entry) = wire_entries.get(idx) else {
            return false;
        };
        if !wire_entry_matches_stored(wire_entry, stored_leaf_hex, stored_entry) {
            return false;
        }
    }
    true
}

fn wire_entry_matches_stored(
    wire_entry: &Value,
    stored_leaf_hex: &str,
    stored_entry: &Value,
) -> bool {
    let Some(expected_leaf) = digest_from_hex(stored_leaf_hex) else {
        return false;
    };
    let Some(expected_state_hash) = stored_entry
        .pointer("/state/stateHash")
        .and_then(Value::as_str)
    else {
        return false;
    };
    let Ok(entry_art) = artifact_from_json(wire_entry) else {
        return false;
    };
    read_artifact(Some(&entry_art), "wireEntry", |entry_js| {
        let input = PolicyChainEntryInput::of(entry_js)?;
        let normalized = normalize_policy_chain_entry(input)?;
        let leaf = history_index_leaf(input.state)?;
        Ok::<bool, KeyingRefusal>(
            leaf == expected_leaf && normalized.state_hash == expected_state_hash,
        )
    })
    .ok()
    .and_then(Result::ok)
    .unwrap_or(false)
}
