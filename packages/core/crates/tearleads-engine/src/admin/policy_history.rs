//! Paged principal & projection policy history fetching and orchestration.

use std::collections::BTreeSet;

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_client::repos::checkpoints::pin_principal_policy_owner;
use tearleads_client::repos::identity_pins::get_trusted_user_identity_pin;
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_core::keying::device::progress::HeldSigningKey;
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};

use super::http::AdminHttpClient;
use super::policy_history_bundle::try_load_cached_principal_history;
use super::policy_history_persist::{FinalizeHistoryContext, finalize_verified_history};
pub use super::policy_history_proof::load_verified_principal_history_entry;
use super::policy_history_walk::{
    HistoryWalkState, WalkPageContext, checkpoint_to_json, extract_state_hash, parse_policy_page,
    validate_principal_kind, walk_and_verify_page,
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
    /// Verified ML-KEM-1024 encapsulation public key from `currentState`.
    pub encapsulation_public_key: String,
    /// Verified member user IDs from `currentProjection`.
    pub member_user_ids: Vec<String>,
    /// Verified current policy bundle (`currentState`, `currentProjection`,
    /// `currentGrants`, `currentPayload`, `currentMemberEnvelopes`) when
    /// payload and member envelopes were included on the final page.
    pub current_bundle: Option<Value>,
    /// Verified `{ head, projection }` states across the full policy history
    /// (for supplying as `externalAuthority.states` when verifying groups
    /// authorized by this principal).
    pub authority_states: Vec<Value>,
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
        return Err(SyncError::protocol("pinned stateHash must be 64-hex"));
    }
    let checkpoint = pin_principal_policy_owner(
        storage,
        req.principal_type,
        req.principal_id,
        req.organization_id,
    )?;
    if let Some(pin) = req.pinned_state_hash
        && req.expected_references.is_empty()
        && req.stage_id.is_none()
        && let Some(cached) =
            try_load_cached_principal_history(storage, req.principal_type, req.principal_id, pin)?
    {
        return Ok(cached);
    }
    let cp_json = checkpoint_to_json(&checkpoint.pin);
    let mut walk = HistoryWalkState::new();
    let mut after_version: u64 = 0;
    let mut active_pin = req.pinned_state_hash.map(str::to_owned);
    let mut effective_signers: Vec<PrincipalPolicySignerKey> = req.signers.to_vec();
    let mut warmed_device_users: BTreeSet<String> = BTreeSet::new();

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
        warm_missing_device_signers_for_entries(
            storage,
            client,
            &slice.entries,
            &mut effective_signers,
            &mut warmed_device_users,
            req.now_iso,
        )?;
        walk_and_verify_page(
            &mut walk,
            &slice.entries,
            &WalkPageContext {
                principal_type: req.principal_type,
                principal_id: req.principal_id,
                signers: &effective_signers,
                external_authority: req.external_authority,
                expected_references: req.expected_references,
                checkpoint_json: cp_json.as_ref(),
                more: slice.next_after_version.is_some(),
            },
        )?;
        match slice.next_after_version {
            Some(next) if next > after_version => after_version = next,
            Some(_) => {
                return Err(SyncError::protocol(
                    "principal history cursor did not advance",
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
                        current_projection: &slice.current_projection,
                        current_grants: &slice.current_grants,
                        current_payload: slice.current_payload.as_ref(),
                        current_member_envelopes: slice.current_member_envelopes.as_ref(),
                        existing_pin: &checkpoint.pin,
                        now_iso: req.now_iso,
                        now_epoch_ms: req.now_epoch_ms,
                        stage_id_opt: req.stage_id,
                    },
                );
            }
        }
    }
    Err(SyncError::protocol(
        "principal policy history exceeded maximum page cap",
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
        return Err(SyncError::protocol(
            "projection history grant must be 1..=4096 bytes",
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
    let mut effective_signers: Vec<PrincipalPolicySignerKey> = req.signers.to_vec();
    let mut warmed_device_users: BTreeSet<String> = BTreeSet::new();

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
        warm_missing_device_signers_for_entries(
            storage,
            client,
            &slice.entries,
            &mut effective_signers,
            &mut warmed_device_users,
            req.now_iso,
        )?;
        walk_and_verify_page(
            &mut walk,
            &slice.entries,
            &WalkPageContext {
                principal_type: req.principal_type,
                principal_id: req.principal_id,
                signers: &effective_signers,
                external_authority: req.external_authority,
                expected_references: req.expected_references,
                checkpoint_json: cp_json.as_ref(),
                more: slice.next_after_version.is_some(),
            },
        )?;
        match slice.next_after_version {
            Some(next) if next > after_version => after_version = next,
            Some(_) => {
                return Err(SyncError::protocol(
                    "projection history cursor did not advance",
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
                        current_projection: &slice.current_projection,
                        current_grants: &slice.current_grants,
                        current_payload: slice.current_payload.as_ref(),
                        current_member_envelopes: slice.current_member_envelopes.as_ref(),
                        existing_pin: &checkpoint.pin,
                        now_iso: req.now_iso,
                        now_epoch_ms: req.now_epoch_ms,
                        stage_id_opt: None,
                    },
                );
            }
        }
    }
    Err(SyncError::protocol(
        "projection policy history exceeded maximum page cap",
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

fn warm_missing_device_signers_for_entries<S, H, K>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    entries: &[Value],
    effective_signers: &mut Vec<PrincipalPolicySignerKey>,
    warmed_users: &mut BTreeSet<String>,
    now_iso: &str,
) -> Result<(), SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let mut missing_users = BTreeSet::new();
    for entry in entries {
        let Some(state) = entry.get("state").and_then(Value::as_object) else {
            continue;
        };
        let (Some(uid), Some(fp)) = (
            state.get("signerUserId").and_then(Value::as_str),
            state
                .get("signerUserKeyFingerprint")
                .and_then(Value::as_str),
        ) else {
            continue;
        };
        if warmed_users.contains(uid)
            || effective_signers
                .iter()
                .any(|s| s.user_id == uid && s.signing_key_fingerprint == fp)
        {
            continue;
        }
        let _ = missing_users.insert(uid.to_owned());
    }
    let api_origin = client.api_origin().to_owned();
    for uid in missing_users {
        let _ = warmed_users.insert(uid.clone());
        let Ok(Some(pin)) = get_trusted_user_identity_pin(storage, &api_origin, &uid) else {
            continue;
        };
        let (Some(root_sig), Some(root_rec)) = (
            decode_canonical_base64(&pin.signing_public_key),
            decode_canonical_base64(&pin.encapsulation_public_key),
        ) else {
            continue;
        };
        let synced = match crate::sync::device_chain::sync_user_device_chain(
            storage,
            client.as_sync_client_mut(),
            crate::sync::device_chain::SyncUserDeviceChainParams {
                user_id: &uid,
                root_signing_public_key: &root_sig,
                root_recovery_public_key: &root_rec,
                starting_chain: None,
                now_iso,
            },
        ) {
            Ok(synced) => synced,
            Err(err @ (SyncError::Port(_) | SyncError::Keying(_))) => return Err(err),
            Err(_) => continue,
        };
        for dev in &synced.chain.devices {
            if let HeldSigningKey::Bytes(ref pk) = dev.signing_public_key
                && !effective_signers.iter().any(|s| {
                    s.user_id == uid && s.signing_key_fingerprint == dev.signing_key_fingerprint
                })
            {
                effective_signers.push(PrincipalPolicySignerKey {
                    user_id: uid.clone(),
                    signing_key_fingerprint: dev.signing_key_fingerprint.clone(),
                    signing_public_key: pk.clone(),
                });
            }
        }
    }
    Ok(())
}
