//! Organization display policy history (`GET /organizations/{id}/policy-history`),
//! directory payload hash verification, and member/group diff computation.

#[cfg(test)]
use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::principal::principal_state_payload_ciphertext_hash;
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};

#[cfg(test)]
use super::policy_history::parse::OrgHistoryPageWire;
use super::policy_history::parse::parse_head_from_state;
use super::policy_history_page::VerifiedPageEntry;
use super::policy_types::{
    OrganizationAuthorityDescriptor, PrincipalHeadRef, PrincipalProjectionEntry,
    parse_organization_authority_descriptor,
};
use super::wire::{push_query_param, req_non_empty_str, req_obj};
#[cfg(test)]
use crate::sync::http::SyncHttpClient;
use crate::sync::{SyncError, hex_lower};
#[cfg(test)]
use crate::sync::{is_sha256_hex, validate_path_segment};

/// One pinned public policy history source returned inside `evidence`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct PolicyHistorySource {
    /// Target principal head pinned by the server grant.
    pub head: PrincipalHeadRef,
    /// Opaque `GET /principals/history?grant=...` capability token.
    pub grant: String,
}

/// Unverified server-supplied organization directory payload evidence returned
/// in `evidence.organizationPayloads` before binding against verified policy history.
///
/// Call [`verify_organization_directory_payload`] to verify that `ciphertext_hash`
/// matches the signed `payloadCiphertextHash` in the Merkle-verified history entry
/// for `reference`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct OrganizationDirectoryPayloadEvidence {
    /// Organization policy head reference claimed by the server.
    pub reference: PrincipalHeadRef,
    /// Raw ciphertext string supplied by the server.
    pub ciphertext: String,
    /// Local SHA-256 hex digest of `ciphertext` (`principal_state_payload_ciphertext_hash`),
    /// not yet compared against a signed history state.
    pub ciphertext_hash: String,
    /// Structurally parsed v2 organization authority descriptor (unverified until bound).
    pub descriptor: OrganizationAuthorityDescriptor,
}

/// Organization directory payload cryptographically bound to a Merkle-verified,
/// ML-DSA-87-signed organization policy history entry.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct VerifiedOrganizationDirectoryPayload {
    /// Verified organization policy head reference.
    pub reference: PrincipalHeadRef,
    /// Raw ciphertext verified against the signed state's `payloadCiphertextHash`.
    pub ciphertext: String,
    /// Verified SHA-256 hex digest matching `state.payloadCiphertextHash`.
    pub ciphertext_hash: String,
    /// Decoded v2 organization authority descriptor bound to the signed state.
    pub descriptor: OrganizationAuthorityDescriptor,
}

/// Page returned by `GET /organizations/{id}/policy-history`.
///
/// The page's `organization_payloads` are unverified server-supplied evidence
/// until bound via [`verify_organization_directory_payload`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct OrganizationPolicyHistoryPage {
    /// Owning organization identifier.
    pub organization_id: String,
    /// Pinned head `stateHash`.
    pub state_hash: String,
    /// Effective upper-bound version cursor for this page (`>= 2`).
    pub before_version: u64,
    /// Next older page cursor (`>= 2`), or `None` when reaching genesis.
    pub next_before_version: Option<u64>,
    /// Optional organization history grant source.
    pub organization_source: Option<PolicyHistorySource>,
    /// Unverified organization directory payload evidence keyed to claimed head references.
    pub organization_payloads: Vec<OrganizationDirectoryPayloadEvidence>,
    /// Public group history grant sources referenced by this page.
    pub group_sources: Vec<PolicyHistorySource>,
}

/// Diff between two principal projection member sets.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct PrincipalMemberDiff {
    /// Members added compared to `previous`.
    pub added: Vec<PrincipalProjectionEntry>,
    /// Members removed compared to `previous`.
    pub removed: Vec<PrincipalProjectionEntry>,
    /// Members whose role changed: `(user_id, previous_role, next_role)`.
    pub role_changed: Vec<(String, String, String)>,
}

/// Diff between two organization directory `groupHeads` sets.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct OrganizationGroupHeadDiff {
    /// Groups added in `next`.
    pub added: Vec<PrincipalHeadRef>,
    /// Groups removed from `previous`.
    pub removed: Vec<PrincipalHeadRef>,
    /// Groups whose head advanced: `(previous_head, next_head)`.
    pub updated: Vec<(PrincipalHeadRef, PrincipalHeadRef)>,
}

/// Fetches and structurally validates one page of organization policy history via
/// `GET /organizations/{organization_id}/policy-history?stateHash=...[&beforeVersion=...]`.
///
/// Validates wire framing only (response `organizationId`, `stateHash`,
/// `beforeVersion >= 2`, strictly decreasing `nextBeforeVersion`,
/// `organization_source.head.state_hash == state_hash`, every payload reference
/// within `version < beforeVersion`, and v2 descriptor shape). Call
/// [`verify_organization_directory_payload`] to cryptographically bind each
/// payload to a Merkle-verified organization policy history entry.
///
/// # Errors
/// Returns [`SyncError`] on invalid query/path params, HTTP error, or wire-shape failure.
#[cfg(test)]
pub(crate) fn fetch_organization_policy_history_page<S, H, K>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    organization_id: &str,
    state_hash: &str,
    before_version: Option<u64>,
) -> Result<OrganizationPolicyHistoryPage, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    validate_path_segment(organization_id, "organizationId")?;
    if !is_sha256_hex(state_hash) {
        return Err(SyncError::protocol(
            "organization policy-history stateHash must be 64-hex",
        ));
    }
    if let Some(bv) = before_version
        && bv < 2
    {
        return Err(SyncError::protocol(
            "organization policy-history beforeVersion must be >= 2",
        ));
    }
    let path = organization_policy_history_path(organization_id, state_hash, before_version, None);
    let resp = client.get_json_verified(storage, &path, true)?;
    OrgHistoryPageWire::from_wire(&resp).parse_page(
        organization_id,
        state_hash,
        before_version,
        None,
    )
}

/// Path of one page of an organization's policy history.
pub(super) fn organization_policy_history_path(
    organization_id: &str,
    state_hash: &str,
    before_version: Option<u64>,
    after_version: Option<u64>,
) -> String {
    let mut path = format!("/organizations/{organization_id}/policy-history");
    push_query_param(&mut path, "stateHash", state_hash);
    if let Some(bv) = before_version {
        push_query_param(&mut path, "beforeVersion", &bv.to_string());
    }
    if let Some(av) = after_version {
        push_query_param(&mut path, "afterVersion", &av.to_string());
    }
    path
}

/// Cryptographically binds an unverified [`OrganizationDirectoryPayloadEvidence`]
/// to its Merkle-verified, ML-DSA-87-signed history entry in SQLite.
///
/// Loads the verified history entry for `payload.reference` via
/// [`load_verified_principal_history_entry`], recomputes
/// `principal_state_payload_ciphertext_hash(&payload.ciphertext)`, and asserts
/// exact equality with the signed entry's `state.payloadCiphertextHash`.
///
/// # Errors
/// Returns [`SyncError::Keying`] (`HashMismatch`) if the payload ciphertext or
/// descriptor does not match the signed history entry, or [`SyncError`] if
/// Merkle proof verification or storage lookup fails.
#[cfg(test)]
pub(crate) fn verify_organization_directory_payload<S: StoragePort + ?Sized>(
    storage: &mut S,
    payload: &OrganizationDirectoryPayloadEvidence,
    expected_root_hash: Option<&str>,
    expected_tree_size: Option<u64>,
) -> Result<VerifiedOrganizationDirectoryPayload, SyncError> {
    if payload.reference.principal_type != "organization" {
        return Err(SyncError::Protocol(
            "organization directory payload reference must have principalType 'organization'"
                .to_owned(),
        ));
    }
    let entry = VerifiedPageEntry::load_verified(
        storage,
        &payload.reference,
        expected_root_hash,
        expected_tree_size,
    )?;
    bind_organization_directory_payload(payload, &entry)
}

/// Binds `payload` to the organization version that `entry`, a verified history
/// entry, signs.
pub(super) fn bind_organization_directory_payload(
    payload: &OrganizationDirectoryPayloadEvidence,
    entry: &VerifiedPageEntry,
) -> Result<VerifiedOrganizationDirectoryPayload, SyncError> {
    let state = entry
        .state()
        .ok_or_else(|| SyncError::protocol("verified history entry missing state"))?;
    if parse_head_from_state(state)? != payload.reference {
        return Err(SyncError::protocol(
            "organization directory payload names another version",
        ));
    }
    let state_obj = req_obj(state, "verified_state")?;
    let expected_hash = req_non_empty_str(state_obj, "payloadCiphertextHash", "verified_state")?;
    let actual_hash = hex_lower(&principal_state_payload_ciphertext_hash(
        &payload.ciphertext,
    ));
    if actual_hash != expected_hash {
        return Err(SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::HashMismatch,
            format!(
                "organization directory payload ciphertext hash {actual_hash} != signed state payloadCiphertextHash {expected_hash}"
            ),
        )));
    }
    let descriptor = parse_organization_authority_descriptor(&payload.ciphertext)?;
    if descriptor.organization_id != payload.reference.principal_id {
        return Err(SyncError::protocol(
            "verified organizationPayload descriptor organizationId mismatch",
        ));
    }
    Ok(VerifiedOrganizationDirectoryPayload {
        reference: payload.reference.clone(),
        ciphertext: payload.ciphertext.clone(),
        ciphertext_hash: actual_hash,
        descriptor,
    })
}

/// Computes added, removed, and role-changed members between two principal projections.
#[must_use]
pub(crate) fn diff_principal_projection_members(
    previous: &[PrincipalProjectionEntry],
    next: &[PrincipalProjectionEntry],
) -> PrincipalMemberDiff {
    let (added, removed, kept) = match_by_id(previous, next, |member| &member.user_id);
    PrincipalMemberDiff {
        added,
        removed,
        role_changed: kept
            .into_iter()
            .filter(|(before, after)| before.role != after.role)
            .map(|(before, after)| (before.user_id, before.role, after.role))
            .collect(),
    }
}

/// Computes added, removed, and updated group heads between two organization
/// directory authority descriptors.
#[must_use]
pub(crate) fn diff_organization_group_heads(
    previous: &[PrincipalHeadRef],
    next: &[PrincipalHeadRef],
) -> OrganizationGroupHeadDiff {
    let (added, removed, mut updated) = match_by_id(previous, next, |head| &head.principal_id);
    updated.retain(|(before, after)| before != after);
    OrganizationGroupHeadDiff {
        added,
        removed,
        updated,
    }
}

/// The items only in `next`, those only in `previous`, and the pairs in both, each in the
/// order of their IDs.
fn match_by_id<T: Clone>(
    previous: &[T],
    next: &[T],
    id: fn(&T) -> &String,
) -> (Vec<T>, Vec<T>, Vec<(T, T)>) {
    let by_id = |items: &[T]| {
        StringMap::from_pairs(items.iter().map(|item| (id(item).clone(), item.clone())))
    };
    let (before, after) = (by_id(previous), by_id(next));
    let mut added = Vec::new();
    let mut kept = Vec::new();
    for (key, item) in &after {
        match before.get(key) {
            Some(old) => kept.push((old.clone(), item.clone())),
            None => added.push(item.clone()),
        }
    }
    let removed = before
        .iter()
        .filter(|(key, _)| !after.contains_key(key))
        .map(|(_, item)| item.clone())
        .collect();
    (added, removed, kept)
}
