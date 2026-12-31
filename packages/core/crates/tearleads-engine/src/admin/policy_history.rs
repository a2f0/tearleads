//! Paged principal & projection policy history fetching and orchestration.

use serde_json::{Map, Value};
use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_core::canonical::{StringMap, StringSet};
use tearleads_core::keying::{KeyingRefusal, KeyingRefusalKind, KeyingVerificationCode};

#[path = "history/policy_history_parse.rs"]
pub(crate) mod parse;

use self::parse::{VerifiedHistoryEntriesRef, parse_head_from_state};
use super::http::AdminHttpClient;
pub use super::policy_history_bundle::prune_superseded_policy_bundles_for_org;
pub use super::policy_history_index_write::{
    PersistPolicyHistoryIndexInput, persist_verified_policy_history_index,
};
pub use super::policy_history_proof::load_verified_principal_history_entry;
pub use super::policy_history_step::{
    PolicyHistoryRead, PolicyHistoryReadStep, PolicyHistorySource,
};
use super::policy_signer_identities::ProjectionView;
use super::policy_types::PrincipalHeadRef;
use super::roster_vouching_session::VerifiedPolicyEntry;
use crate::sync::principal_sync::PrincipalPolicySignerKey;
use crate::sync::verified_read::run_verified_read;
use crate::sync::{SyncError, VerifiedAdminsAuthorityToken};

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
    /// Optional verified external-authority anchor.
    pub external_authority: Option<&'a VerifiedPolicyAuthority>,
    /// Expected head references that must appear in the verified chain.
    pub expected_references: &'a [PrincipalHeadRef],
    /// Current ISO-8601 timestamp for checkpoint persistence.
    pub now_iso: &'a str,
    /// Current epoch milliseconds for stage `touched_at`.
    pub now_epoch_ms: i64,
    /// Optional unique stage ID.
    pub stage_id: Option<&'a str>,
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

/// Verified external-authority history anchor built strictly from a
/// [`VerifiedPrincipalHistorySummary`] (or a verified staged `Admins` policy).
#[derive(Debug, Clone, PartialEq, Eq)]
#[repr(transparent)]
pub struct VerifiedPolicyAuthority(Value);

impl VerifiedPolicyAuthority {
    pub(crate) const fn as_value(&self) -> &Value {
        &self.0
    }

    /// Constructs from an `Admins` authority history verified by
    /// `OrganizationAdmins::of_verified` (sealed by [`VerifiedAdminsAuthorityToken`]).
    pub(crate) const fn from_verified_admins_history(
        _token: VerifiedAdminsAuthorityToken,
        value: Value,
    ) -> Self {
        Self(value)
    }

    pub(super) fn current_head(&self) -> Option<PrincipalHeadRef> {
        PrincipalHeadRef::from_json(self.0.get("currentHead")?).ok()
    }

    pub(super) fn principal_id(&self) -> Option<&str> {
        self.0
            .pointer("/currentHead/principalId")
            .and_then(Value::as_str)
    }

    pub(super) fn state_hashes(&self) -> StringSet {
        self.0
            .get("states")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|entry| {
                entry
                    .pointer("/head/stateHash")?
                    .as_str()
                    .map(str::to_owned)
            })
            .collect()
    }

    pub(super) fn states_by_version_and_hash(&self) -> StringMap<String> {
        let mut allowed = StringMap::new();
        if let Some(states) = self.0.get("states").and_then(Value::as_array) {
            for item in states {
                if let (Some(ver), Some(hash)) = (
                    item.pointer("/head/version").and_then(Value::as_u64),
                    item.pointer("/head/stateHash").and_then(Value::as_str),
                ) {
                    let _ = allowed.insert(format!("{ver}:{hash}"), hash.to_owned());
                }
            }
        }
        allowed
    }

    pub(super) fn projections(&self) -> impl Iterator<Item = &Value> {
        self.0
            .get("states")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|state| state.get("projection"))
    }

    pub(super) fn projection_for_head(&self, state_hash: &str, version: u64) -> Option<&Value> {
        self.0
            .get("states")?
            .as_array()?
            .iter()
            .find(|candidate| {
                candidate.pointer("/head/stateHash").and_then(Value::as_str) == Some(state_hash)
                    && candidate.pointer("/head/version").and_then(Value::as_u64) == Some(version)
            })
            .and_then(|candidate| candidate.get("projection"))
    }

    pub(super) fn from_verified_staged(
        head: &PrincipalHeadRef,
        entries: &[VerifiedPolicyEntry],
    ) -> Result<Self, SyncError> {
        let states: Option<Vec<Value>> = entries
            .iter()
            .map(VerifiedPolicyEntry::to_authority_state)
            .collect();
        let states = states
            .ok_or_else(|| SyncError::protocol("authority entry missing state or projection"))?;
        Ok(Self(crate::json_obj! {
            "currentHead": head.to_json(),
            "states": states,
        }))
    }

    #[cfg(test)]
    pub(crate) const fn from_test_value(value: Value) -> Self {
        Self(value)
    }
}

impl VerifiedPrincipalHistorySummary {
    /// This history as the verified authority that another principal's states cite.
    #[must_use]
    pub fn external_authority(&self) -> VerifiedPolicyAuthority {
        VerifiedPolicyAuthority(crate::json_obj! {
            "currentHead": self.head.to_json(),
            "states": &self.authority_states,
        })
    }

    /// Whether any verified projection in this history named `user_id`.
    pub(super) fn ever_named_member(&self, user_id: &str) -> bool {
        self.entries.iter().any(|entry| {
            entry
                .get("projection")
                .is_some_and(|proj| ProjectionView(proj).has_member(user_id))
        })
    }
}

/// `{ head, projection }` of one verified history entry object.
pub(super) fn authority_state_of_entry(entry: &Map<String, Value>) -> Option<Value> {
    let head = parse_head_from_state(entry.get("state")?).ok()?;
    let projection = entry.get("projection")?;
    Some(crate::json_obj! { "head": head.to_json(), "projection": projection })
}

/// `{ head, projection }` of each history entry, or `None` if one is malformed.
pub(super) fn authority_states_of(entries: VerifiedHistoryEntriesRef<'_>) -> Option<Vec<Value>> {
    entries
        .as_slice()
        .iter()
        .map(|entry| authority_state_of_entry(entry.as_object()?))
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
pub(crate) fn read_principal_history<S, H, K>(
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
    })
    .with_transparency_manifest(client.as_sync_client().transparency_manifest().cloned());
    let read = run_verified_read(&mut step, storage, client.as_sync_client_mut(), req.now_iso);
    read.map_err(|err| match err {
        SyncError::Keying(KeyingRefusal {
            kind: KeyingRefusalKind::Verification(KeyingVerificationCode::MissingDependency),
            message,
            ..
        }) if is_shared && step.unpinned_signers_only => SyncError::Protocol(format!(
            "cannot verify {} {}: {message}",
            req.principal_type, req.principal_id
        )),
        err => err,
    })
}
