//! Paged principal & projection policy history fetching and orchestration.

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_client::repos::checkpoints::pin_principal_policy_owner;
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};

use super::http::AdminHttpClient;
pub use super::policy_history_proof::load_verified_principal_history_entry;
use super::policy_history_walk::{
    FinalizeHistoryContext, HistoryWalkState, WalkPageContext, checkpoint_to_json,
    extract_state_hash, finalize_verified_history, parse_policy_page, validate_principal_kind,
    walk_and_verify_page,
};
use super::policy_types::PrincipalHeadRef;
use super::wire::push_query_param;
use crate::sync::principal_sync::PrincipalPolicySignerKey;
use crate::sync::{SyncError, is_sha256_hex, validate_path_segment};

const MAX_HISTORY_PAGES: usize = 512;

/// Canonical `principal_history_*` scope identifier (`"{principal_type}:{principal_id}"`).
#[must_use]
pub fn principal_history_scope_id(principal_type: &str, principal_id: &str) -> String {
    format!("{principal_type}:{principal_id}")
}

/// Request parameters for [`fetch_and_verify_principal_policy_history`].
#[derive(Debug, Clone, Copy)]
pub struct PrincipalHistoryFetchRequest<'a> {
    /// Owning organization identifier.
    pub organization_id: &'a str,
    /// `"organization"` or `"group"`.
    pub principal_type: &'a str,
    /// Principal UUID.
    pub principal_id: &'a str,
    /// Optional pinned head `stateHash` (when `None`, performs unpinned discovery on page 1).
    pub pinned_state_hash: Option<&'a str>,
    /// Trusted signer ML-DSA-87 public keys.
    pub signers: &'a [PrincipalPolicySignerKey],
    /// Optional external-authority anchor JSON.
    pub external_authority: Option<&'a Value>,
    /// Expected head references that must appear in the verified chain.
    pub expected_references: &'a [PrincipalHeadRef],
    /// Current ISO-8601 timestamp for checkpoint persistence.
    pub now_iso: &'a str,
    /// Current epoch milliseconds for stage `touched_at`.
    pub now_epoch_ms: i64,
    /// Optional unique stage ID.
    pub stage_id: Option<&'a str>,
}

/// Request parameters for [`fetch_and_verify_projection_policy_history`].
#[derive(Debug, Clone, Copy)]
pub struct ProjectionHistoryFetchRequest<'a> {
    /// Owning organization identifier.
    pub organization_id: &'a str,
    /// `"organization"` or `"group"`.
    pub principal_type: &'a str,
    /// Principal UUID.
    pub principal_id: &'a str,
    /// Opaque server `grant` query token (`GET /principals/history?grant=...`).
    pub grant: &'a str,
    /// Optional client-held signed `currentState` JSON matching `known_state_hash`.
    pub known_current_state: Option<&'a Value>,
    /// Trusted signer ML-DSA-87 public keys.
    pub signers: &'a [PrincipalPolicySignerKey],
    /// Optional external-authority anchor JSON.
    pub external_authority: Option<&'a Value>,
    /// Expected head references that must appear in the verified chain.
    pub expected_references: &'a [PrincipalHeadRef],
    /// Current ISO-8601 timestamp for checkpoint persistence.
    pub now_iso: &'a str,
    /// Current epoch milliseconds for stage `touched_at`.
    pub now_epoch_ms: i64,
}

/// Verified summary produced after paging, checking ML-DSA-87 signatures, and
/// persisting the Merkle history index for a principal.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedPrincipalHistorySummary {
    /// Principal scope identifier (`"{type}:{id}"`).
    pub scope_id: String,
    /// Verified final head reference.
    pub head: PrincipalHeadRef,
    /// Verified Merkle index root hash (64-hex lowercase).
    pub index_root_hash: String,
    /// Total verified entries (`== head.version`).
    pub tree_size: u64,
    /// Number of HTTP pages fetched.
    pub pages_fetched: usize,
}

/// Pages `GET /principals/{principal_type}/{principal_id}/policy`, verifies every
/// chain link & ML-DSA-87 signature, enforces `principal_policy_checkpoints`
/// anti-rollback/equivocation, and persists entries, Merkle nodes, stage, and prefix.
///
/// # Errors
/// Returns [`SyncError`] on invalid IDs, HTTP error, signature/chain/checkpoint refusal,
/// pagination loop/stall, or storage failure.
pub fn fetch_and_verify_principal_policy_history<S, H, K>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    req: &PrincipalHistoryFetchRequest<'_>,
) -> Result<VerifiedPrincipalHistorySummary, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    validate_principal_kind(req.principal_type)?;
    validate_path_segment(req.principal_id, "principalId")?;
    if let Some(hash) = req.pinned_state_hash
        && !is_sha256_hex(hash)
    {
        return Err(SyncError::Protocol(
            "pinned stateHash must be 64-hex".to_owned(),
        ));
    }
    let checkpoint = pin_principal_policy_owner(
        storage,
        req.principal_type,
        req.principal_id,
        req.organization_id,
    )?;
    let cp_json = checkpoint_to_json(&checkpoint.pin);
    let mut walk = HistoryWalkState::new();
    let mut after_version: u64 = 0;
    let mut active_pin = req.pinned_state_hash.map(str::to_owned);

    for _ in 0..MAX_HISTORY_PAGES {
        let mut path = format!(
            "/principals/{}/{}/policy",
            req.principal_type, req.principal_id
        );
        if let Some(pin) = active_pin.as_deref() {
            push_query_param(&mut path, "stateHash", pin);
            push_query_param(&mut path, "afterVersion", &after_version.to_string());
        }
        let body = client.get_json(&path, true)?;
        let slice = parse_policy_page(&body, after_version, None)?;
        assert_or_pin_page_state_hash(&mut active_pin, &slice.current_state)?;
        walk_and_verify_page(
            &mut walk,
            &slice.entries,
            &WalkPageContext {
                principal_type: req.principal_type,
                principal_id: req.principal_id,
                signers: req.signers,
                external_authority: req.external_authority,
                expected_references: req.expected_references,
                checkpoint_json: cp_json.as_ref(),
                more: slice.next_after_version.is_some(),
            },
        )?;
        match slice.next_after_version {
            Some(next) if next > after_version => after_version = next,
            Some(_) => {
                return Err(SyncError::Protocol(
                    "principal history cursor did not advance".to_owned(),
                ));
            }
            None => {
                return finalize_verified_history(
                    storage,
                    &mut walk,
                    &FinalizeHistoryContext {
                        organization_id: req.organization_id,
                        principal_type: req.principal_type,
                        principal_id: req.principal_id,
                        current_state: &slice.current_state,
                        existing_pin: &checkpoint.pin,
                        now_iso: req.now_iso,
                        now_epoch_ms: req.now_epoch_ms,
                        stage_id_opt: req.stage_id,
                    },
                );
            }
        }
    }
    Err(SyncError::Protocol(
        "principal policy history exceeded maximum page cap".to_owned(),
    ))
}

/// Pages `GET /principals/history?grant=...&afterVersion=...[&knownStateHash=...]`,
/// verifies every chain link & ML-DSA-87 signature, enforces local checkpoints, and
/// persists the Merkle history index.
///
/// # Errors
/// Returns [`SyncError`] on invalid grant/IDs, HTTP error, cryptographic refusal,
/// missing `currentState` when `known_current_state` is absent, or storage failure.
pub fn fetch_and_verify_projection_policy_history<S, H, K>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    req: &ProjectionHistoryFetchRequest<'_>,
) -> Result<VerifiedPrincipalHistorySummary, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    validate_principal_kind(req.principal_type)?;
    validate_path_segment(req.principal_id, "principalId")?;
    if req.grant.is_empty() || req.grant.len() > 4096 {
        return Err(SyncError::Protocol(
            "projection history grant must be 1..=4096 bytes".to_owned(),
        ));
    }
    let known_hash = req
        .known_current_state
        .map(extract_state_hash)
        .transpose()?;
    let checkpoint = pin_principal_policy_owner(
        storage,
        req.principal_type,
        req.principal_id,
        req.organization_id,
    )?;
    let cp_json = checkpoint_to_json(&checkpoint.pin);
    let mut walk = HistoryWalkState::new();
    let mut after_version: u64 = 0;
    let mut active_pin = known_hash.clone();

    for _ in 0..MAX_HISTORY_PAGES {
        let mut path = "/principals/history".to_owned();
        push_query_param(&mut path, "grant", req.grant);
        push_query_param(&mut path, "afterVersion", &after_version.to_string());
        if let Some(hash) = known_hash.as_deref() {
            push_query_param(&mut path, "knownStateHash", hash);
        }
        let body = client.get_json(&path, true)?;
        let slice = parse_policy_page(&body, after_version, req.known_current_state)?;
        assert_or_pin_page_state_hash(&mut active_pin, &slice.current_state)?;
        walk_and_verify_page(
            &mut walk,
            &slice.entries,
            &WalkPageContext {
                principal_type: req.principal_type,
                principal_id: req.principal_id,
                signers: req.signers,
                external_authority: req.external_authority,
                expected_references: req.expected_references,
                checkpoint_json: cp_json.as_ref(),
                more: slice.next_after_version.is_some(),
            },
        )?;
        match slice.next_after_version {
            Some(next) if next > after_version => after_version = next,
            Some(_) => {
                return Err(SyncError::Protocol(
                    "projection history cursor did not advance".to_owned(),
                ));
            }
            None => {
                return finalize_verified_history(
                    storage,
                    &mut walk,
                    &FinalizeHistoryContext {
                        organization_id: req.organization_id,
                        principal_type: req.principal_type,
                        principal_id: req.principal_id,
                        current_state: &slice.current_state,
                        existing_pin: &checkpoint.pin,
                        now_iso: req.now_iso,
                        now_epoch_ms: req.now_epoch_ms,
                        stage_id_opt: None,
                    },
                );
            }
        }
    }
    Err(SyncError::Protocol(
        "projection policy history exceeded maximum page cap".to_owned(),
    ))
}

fn assert_or_pin_page_state_hash(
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
