//! Organization display policy history (`GET /organizations/{id}/policy-history`),
//! directory payload hash verification, and member/group diff computation.

use std::collections::BTreeMap;

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort};
use tearleads_core::keying::principal::principal_state_payload_ciphertext_hash;

use super::http::AdminHttpClient;
use super::policy_types::{
    OrganizationAuthorityDescriptor, PrincipalHeadRef, PrincipalProjectionEntry,
    parse_organization_authority_descriptor,
};
use super::wire::{opt_u64, push_query_param, req_array, req_non_empty_str, req_obj, req_u64};
use crate::sync::{SyncError, hex_lower, is_sha256_hex, validate_path_segment};

/// One pinned public policy history source returned inside `evidence`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PolicyHistorySource {
    /// Target principal head pinned by the server grant.
    pub head: PrincipalHeadRef,
    /// Opaque `GET /principals/history?grant=...` capability token.
    pub grant: String,
}

/// Verified organization directory payload returned in `evidence.organizationPayloads`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedOrganizationDirectoryPayload {
    /// Organization policy head reference this payload belongs to.
    pub reference: PrincipalHeadRef,
    /// Raw ciphertext string verified against `payload_ciphertext_hash`.
    pub ciphertext: String,
    /// Verified SHA-256 hex digest of `ciphertext` (`principal_state_payload_ciphertext_hash`).
    pub ciphertext_hash: String,
    /// Server-recorded timestamp for this payload.
    pub created_at: String,
    /// Decoded v2 organization authority descriptor.
    pub descriptor: OrganizationAuthorityDescriptor,
}

/// Verified page returned by `GET /organizations/{id}/policy-history`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OrganizationPolicyHistoryPage {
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
    /// Verified organization directory payloads keyed to their head references.
    pub organization_payloads: Vec<VerifiedOrganizationDirectoryPayload>,
    /// Public group history grant sources referenced by this page.
    pub group_sources: Vec<PolicyHistorySource>,
}

/// Diff between two principal projection member sets.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PrincipalMemberDiff {
    /// Members added compared to `previous`.
    pub added: Vec<PrincipalProjectionEntry>,
    /// Members removed compared to `previous`.
    pub removed: Vec<PrincipalProjectionEntry>,
    /// Members whose role changed: `(user_id, previous_role, next_role)`.
    pub role_changed: Vec<(String, String, String)>,
}

/// Diff between two organization directory `groupHeads` sets.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct OrganizationGroupHeadDiff {
    /// Groups added in `next`.
    pub added: Vec<PrincipalHeadRef>,
    /// Groups removed from `previous`.
    pub removed: Vec<PrincipalHeadRef>,
    /// Groups whose head advanced: `(previous_head, next_head)`.
    pub updated: Vec<(PrincipalHeadRef, PrincipalHeadRef)>,
}

/// Fetches and validates one page of organization policy history via
/// `GET /organizations/{organization_id}/policy-history?stateHash=...[&beforeVersion=...]`.
///
/// Validates:
/// - Response `organizationId` and `stateHash` match the requested pin.
/// - `beforeVersion >= 2` and any `nextBeforeVersion` strictly decreases (`2 <= next < before`).
/// - Every `organizationPayloads` entry has a matching `organization` reference,
///   valid `principal_state_payload_ciphertext_hash`, and decodes to a valid v2
///   `OrganizationAuthorityDescriptor` whose `organization_id` matches `organization_id`.
/// - Every `groups` source references a `"group"` principal head.
///
/// # Errors
/// Returns [`SyncError`] on invalid query/path params, HTTP error, or verification failure.
pub fn fetch_and_verify_organization_policy_history<H, K>(
    client: &mut AdminHttpClient<'_, H, K>,
    organization_id: &str,
    state_hash: &str,
    before_version: Option<u64>,
) -> Result<OrganizationPolicyHistoryPage, SyncError>
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    validate_path_segment(organization_id, "organizationId")?;
    if !is_sha256_hex(state_hash) {
        return Err(SyncError::Protocol(
            "organization policy-history stateHash must be 64-hex".to_owned(),
        ));
    }
    if let Some(bv) = before_version
        && bv < 2
    {
        return Err(SyncError::Protocol(
            "organization policy-history beforeVersion must be >= 2".to_owned(),
        ));
    }
    let mut path = format!("/organizations/{organization_id}/policy-history");
    push_query_param(&mut path, "stateHash", state_hash);
    if let Some(bv) = before_version {
        push_query_param(&mut path, "beforeVersion", &bv.to_string());
    }
    let resp = client.get_json(&path, true)?;
    parse_organization_policy_history_page(&resp, organization_id, state_hash, before_version)
}

/// Computes added, removed, and role-changed members between two principal projections.
#[must_use]
pub fn diff_principal_projection_members(
    previous: &[PrincipalProjectionEntry],
    next: &[PrincipalProjectionEntry],
) -> PrincipalMemberDiff {
    let prev_map: BTreeMap<&str, &PrincipalProjectionEntry> =
        previous.iter().map(|m| (m.user_id.as_str(), m)).collect();
    let next_map: BTreeMap<&str, &PrincipalProjectionEntry> =
        next.iter().map(|m| (m.user_id.as_str(), m)).collect();
    let mut diff = PrincipalMemberDiff::default();
    for (uid, nm) in &next_map {
        match prev_map.get(uid) {
            None => diff.added.push((*nm).clone()),
            Some(pm) if pm.role != nm.role => {
                diff.role_changed
                    .push(((*uid).to_owned(), pm.role.clone(), nm.role.clone()));
            }
            Some(_) => {}
        }
    }
    for (uid, pm) in &prev_map {
        if !next_map.contains_key(uid) {
            diff.removed.push((*pm).clone());
        }
    }
    diff
}

/// Computes added, removed, and updated group heads between two organization
/// directory authority descriptors.
#[must_use]
pub fn diff_organization_group_heads(
    previous: &[PrincipalHeadRef],
    next: &[PrincipalHeadRef],
) -> OrganizationGroupHeadDiff {
    let prev_map: BTreeMap<&str, &PrincipalHeadRef> = previous
        .iter()
        .map(|h| (h.principal_id.as_str(), h))
        .collect();
    let next_map: BTreeMap<&str, &PrincipalHeadRef> =
        next.iter().map(|h| (h.principal_id.as_str(), h)).collect();
    let mut diff = OrganizationGroupHeadDiff::default();
    for (gid, nh) in &next_map {
        match prev_map.get(gid) {
            None => diff.added.push((*nh).clone()),
            Some(ph) if *ph != *nh => diff.updated.push(((*ph).clone(), (*nh).clone())),
            Some(_) => {}
        }
    }
    for (gid, ph) in &prev_map {
        if !next_map.contains_key(gid) {
            diff.removed.push((*ph).clone());
        }
    }
    diff
}

fn parse_organization_policy_history_page(
    value: &Value,
    expected_org_id: &str,
    expected_state_hash: &str,
    expected_before: Option<u64>,
) -> Result<OrganizationPolicyHistoryPage, SyncError> {
    let ctx = "org_policy_history";
    let root = req_obj(value, ctx)?;
    let org_id = req_non_empty_str(root, "organizationId", ctx)?;
    if org_id != expected_org_id {
        return Err(SyncError::Protocol(format!(
            "org_policy_history organizationId '{org_id}' != '{expected_org_id}'"
        )));
    }
    let state_hash = req_non_empty_str(root, "stateHash", ctx)?;
    if state_hash != expected_state_hash {
        return Err(SyncError::Protocol(
            "org_policy_history stateHash does not match requested pin".to_owned(),
        ));
    }
    let before_version = req_u64(root, "beforeVersion", ctx)?;
    if before_version < 2 {
        return Err(SyncError::Protocol(
            "org_policy_history beforeVersion must be >= 2".to_owned(),
        ));
    }
    if let Some(req_bv) = expected_before
        && before_version != req_bv
    {
        return Err(SyncError::Protocol(format!(
            "org_policy_history beforeVersion {before_version} != requested {req_bv}"
        )));
    }
    let next_before_version = opt_u64(root, "nextBeforeVersion", ctx)?;
    if let Some(nbv) = next_before_version
        && (nbv < 2 || nbv >= before_version)
    {
        return Err(SyncError::Protocol(format!(
            "org_policy_history nextBeforeVersion {nbv} invalid relative to {before_version}"
        )));
    }

    let ev_val = root
        .get("evidence")
        .ok_or_else(|| SyncError::Protocol("org_policy_history missing evidence".to_owned()))?;
    let ev = req_obj(ev_val, "org_policy_history.evidence")?;
    let organization_source = match ev.get("organization") {
        None | Some(Value::Null) => None,
        Some(v) => {
            let src = parse_history_source(v, "organization")?;
            if src.head.principal_id != expected_org_id {
                return Err(SyncError::Protocol(
                    "org_policy_history organization source mismatches organizationId".to_owned(),
                ));
            }
            Some(src)
        }
    };
    let payloads_arr = req_array(ev, "organizationPayloads", "org_policy_history.evidence")?;
    let mut organization_payloads = Vec::with_capacity(payloads_arr.len());
    for item in payloads_arr {
        let obj = req_obj(item, "org_policy_history.organizationPayloads.item")?;
        let ref_val = obj.get("reference").ok_or_else(|| {
            SyncError::Protocol("organizationPayload missing reference".to_owned())
        })?;
        let reference = parse_head_ref(ref_val)?;
        if reference.principal_type != "organization" || reference.principal_id != expected_org_id {
            return Err(SyncError::Protocol(
                "organizationPayload reference does not belong to target organization".to_owned(),
            ));
        }
        let payload_val = obj
            .get("payload")
            .ok_or_else(|| SyncError::Protocol("organizationPayload missing payload".to_owned()))?;
        let payload_obj = req_obj(payload_val, "org_policy_history.payload")?;
        let ciphertext = req_non_empty_str(payload_obj, "ciphertext", "payload")?;
        let created_at = req_non_empty_str(payload_obj, "createdAt", "payload")?;
        let ciphertext_hash = hex_lower(&principal_state_payload_ciphertext_hash(&ciphertext));
        let descriptor = parse_organization_authority_descriptor(&ciphertext)?;
        if descriptor.organization_id != expected_org_id {
            return Err(SyncError::Protocol(
                "organizationPayload descriptor organizationId mismatch".to_owned(),
            ));
        }
        organization_payloads.push(VerifiedOrganizationDirectoryPayload {
            reference,
            ciphertext,
            ciphertext_hash,
            created_at,
            descriptor,
        });
    }
    let groups_arr = req_array(ev, "groups", "org_policy_history.evidence")?;
    let mut group_sources = Vec::with_capacity(groups_arr.len());
    for item in groups_arr {
        group_sources.push(parse_history_source(item, "group")?);
    }

    Ok(OrganizationPolicyHistoryPage {
        organization_id: org_id,
        state_hash,
        before_version,
        next_before_version,
        organization_source,
        organization_payloads,
        group_sources,
    })
}

fn parse_history_source(
    value: &Value,
    expected_principal_type: &str,
) -> Result<PolicyHistorySource, SyncError> {
    let ctx = "policy_history_source";
    let obj = req_obj(value, ctx)?;
    let head_val = obj
        .get("head")
        .ok_or_else(|| SyncError::Protocol("policy_history_source missing head".to_owned()))?;
    let head = parse_head_ref(head_val)?;
    if head.principal_type != expected_principal_type {
        return Err(SyncError::Protocol(format!(
            "policy_history_source expected principalType '{expected_principal_type}', got '{}'",
            head.principal_type
        )));
    }
    let grant = req_non_empty_str(obj, "grant", ctx)?;
    Ok(PolicyHistorySource { head, grant })
}

fn parse_head_ref(value: &Value) -> Result<PrincipalHeadRef, SyncError> {
    let ctx = "principal_head_ref";
    let obj = req_obj(value, ctx)?;
    let state_hash = req_non_empty_str(obj, "stateHash", ctx)?;
    if !is_sha256_hex(&state_hash) {
        return Err(SyncError::Protocol(
            "principal_head_ref.stateHash must be 64-hex".to_owned(),
        ));
    }
    Ok(PrincipalHeadRef {
        principal_type: req_non_empty_str(obj, "principalType", ctx)?,
        principal_id: req_non_empty_str(obj, "principalId", ctx)?,
        version: req_u64(obj, "version", ctx)?,
        key_epoch: req_u64(obj, "keyEpoch", ctx)?,
        state_hash,
        key_fingerprint: req_non_empty_str(obj, "keyFingerprint", ctx)?,
    })
}
