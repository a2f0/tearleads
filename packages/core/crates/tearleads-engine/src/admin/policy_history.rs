//! Paged principal & projection policy history fetching and orchestration.

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_core::keying::{KeyingRefusal, KeyingRefusalKind, KeyingVerificationCode};

use super::http::AdminHttpClient;
pub use super::policy_history_proof::load_verified_principal_history_entry;
pub use super::policy_history_step::{
    PolicyHistoryRead, PolicyHistoryReadStep, PolicyHistorySource,
};
use super::policy_history_walk::parse_head_from_state;
use super::policy_types::PrincipalHeadRef;
use crate::sync::SyncError;
use crate::sync::principal_sync::PrincipalPolicySignerKey;
use crate::sync::verified_read::run_verified_read;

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
    /// Verified `{ state, projection, grants }` entries from genesis to `head`.
    pub entries: Vec<Value>,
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

impl VerifiedPrincipalHistorySummary {
    /// This history as the authority that another principal's states cite.
    #[must_use]
    pub fn external_authority(&self) -> Value {
        crate::json_obj! {
                    "currentHead": self.head.to_json(),
                    "states": &self.authority_states,
        }
    }
}

/// `{ head, projection }` of each history entry, or `None` if one is malformed.
pub(super) fn authority_states_of(entries: &[Value]) -> Option<Vec<Value>> {
    entries
        .iter()
        .map(|entry| {
            let head = parse_head_from_state(entry.get("state")?).ok()?;
            let projection = entry.get("projection")?;
            Some(crate::json_obj! { "head": head.to_json(), "projection": projection })
        })
        .collect()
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
    read_principal_history(storage, client, req, false)
}

/// [`fetch_and_verify_principal_policy_history`] for a principal of any
/// organization. In a shared one, a user whom this install has not pinned may have
/// signed. It cannot check that, which is a protocol error and no refusal of the
/// server.
///
/// # Errors
/// Like [`fetch_and_verify_principal_policy_history`].
pub(super) fn read_principal_history<S, H, K>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    req: &PrincipalHistoryFetchRequest<'_>,
    is_shared: bool,
) -> Result<VerifiedPrincipalHistorySummary, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let mut step = PolicyHistoryReadStep::new(PolicyHistoryRead {
        organization_id: req.organization_id.to_owned(),
        principal_type: req.principal_type.to_owned(),
        principal_id: req.principal_id.to_owned(),
        source: PolicyHistorySource::Principal {
            pinned_state_hash: req.pinned_state_hash.map(str::to_owned),
            stage_id: req.stage_id.map(str::to_owned),
        },
        signers: req.signers.to_vec(),
        external_authority: req.external_authority.cloned(),
        expected_references: req.expected_references.to_vec(),
        now_epoch_ms: req.now_epoch_ms,
    });
    let read = run_verified_read(&mut step, storage, client.as_sync_client_mut(), req.now_iso);
    read.map_err(|err| match err {
        SyncError::Keying(KeyingRefusal {
            kind: KeyingRefusalKind::Verification(KeyingVerificationCode::MissingDependency),
            message,
        }) if is_shared && step.unpinned_signers_only => SyncError::Protocol(format!(
            "cannot verify {} {}: {message}",
            req.principal_type, req.principal_id
        )),
        err => err,
    })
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
    let mut step = PolicyHistoryReadStep::new(PolicyHistoryRead {
        organization_id: req.organization_id.to_owned(),
        principal_type: req.principal_type.to_owned(),
        principal_id: req.principal_id.to_owned(),
        source: PolicyHistorySource::Projection {
            grant: req.grant.to_owned(),
            known_current_state: req.known_current_state.cloned(),
        },
        signers: req.signers.to_vec(),
        external_authority: req.external_authority.cloned(),
        expected_references: req.expected_references.to_vec(),
        now_epoch_ms: req.now_epoch_ms,
    });
    run_verified_read(&mut step, storage, client.as_sync_client_mut(), req.now_iso)
}
