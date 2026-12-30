//! Checks pending leave requests before the directory shows them.
//!
//! A request counts only if the member signed it, with the root key or with a
//! device that is still active, and only while it belongs to the member's current
//! membership. A request that cannot be checked yet keeps no result and is
//! checked again at the next refresh.

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_client::repos::identity_pins::{IdentityPinProvenance, TrustedUserIdentityPin};
use tearleads_client::repos::leave_request_checks::{
    LeaveRequestCheck, UncheckedLeaveRequest, list_unchecked_leave_requests,
    save_leave_request_check,
};
use tearleads_client::repos::org_anchors::get_organization_founder;
use tearleads_client::repos::org_read_model::load_org_read_model_state;
use tearleads_core::canonical::{ArtifactSigner, StringSet, parse_artifact_signer};
use tearleads_core::keying::device::progress::HeldSigningKey;

use super::http::AdminHttpClient;
use super::org_leave::{OrganizationLeaveRequest, verify_organization_leave_request};
use super::roster_vouching::{
    assert_admission_signer_matches, assert_identity_commitment, find_projection_member,
};
use super::roster_vouching_cache::{StagedAdmissionCache, decode_pin_root_keys};
use super::roster_vouching_history::{
    VerifiedMembersHistory, load_verified_members_history, membership_start, req_state_field,
    resolve_verified_founder_root,
};
use crate::sync::{SyncError, f64_to_u64};

/// What one pass over an organization's unchecked leave requests did.
#[derive(Debug, Default)]
pub struct LeaveRequestCheckReport {
    /// Requests that have a result now.
    pub settled: usize,
    /// First refusal of a member's identity or device chain. It leaves that
    /// request unsettled and does not stop the others.
    pub refusal: Option<SyncError>,
}

struct Judgement {
    genuine: bool,
    /// Root signing & recovery fingerprints of the device chain the signer was looked up in.
    root_signing_key_fingerprint: Option<String>,
    root_recovery_key_fingerprint: Option<String>,
    /// Version of the device chain the signer was looked up in.
    device_chain_version: Option<i64>,
}

impl Judgement {
    const fn refused() -> Self {
        Self {
            genuine: false,
            root_signing_key_fingerprint: None,
            root_recovery_key_fingerprint: None,
            device_chain_version: None,
        }
    }
}

/// Checks every leave request of `organization_id` that has no current result.
/// Sends nothing if there is none. Writes no identity pin and no checkpoint.
///
/// # Errors
/// Returns [`SyncError`] if the Members history cannot be loaded or verified, or
/// on a storage failure.
pub fn check_pending_leave_requests<S, H, K>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    organization_id: &str,
    now_iso: &str,
) -> Result<LeaveRequestCheckReport, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let mut report = LeaveRequestCheckReport::default();
    let pending = list_unchecked_leave_requests(storage, organization_id)?;
    if pending.is_empty() {
        return Ok(report);
    }
    let api_origin = client.as_sync_client().api_origin().to_owned();
    let mut cache = StagedAdmissionCache::new(
        api_origin.clone(),
        organization_id.to_owned(),
        now_iso.to_owned(),
    );
    let members = load_verified_members_history(
        storage,
        client,
        &mut cache,
        organization_id,
        None,
        None,
        &[],
    )?;
    let directory = load_org_read_model_state(storage, organization_id)?;
    if directory.is_none_or(|state| state.member_group_state_hash != members.head.state_hash) {
        // The member list moved on, and the directory that goes with it is on its way.
        return Ok(report);
    }
    let mut anchored = members_history_is_anchored(
        storage,
        client,
        &mut cache,
        &members,
        members.verified_founder.as_ref(),
    )?;
    if !anchored
        && members.verified_founder.is_none()
        && let Some(founder) = get_organization_founder(storage, organization_id)?
    {
        let anchor =
            resolve_verified_founder_root(storage, client, &mut cache, organization_id, &founder)?;
        anchored =
            members_history_is_anchored(storage, client, &mut cache, &members, Some(&anchor))?;
    }
    if !anchored {
        // Refuse to settle requests against a policy chain that is not anchored
        // to any durably trusted pin or pinned organization founder.
        return Ok(report);
    }
    for entry in &pending {
        match judge(
            storage,
            client,
            &mut cache,
            &members,
            organization_id,
            entry,
        ) {
            Ok(Some(judgement)) => {
                save_leave_request_check(
                    storage,
                    &LeaveRequestCheck {
                        organization_id,
                        user_id: &entry.user_id,
                        request: &entry.request,
                        members_state_hash: &members.head.state_hash,
                        identity_trust_domain: &api_origin,
                        root_signing_key_fingerprint: judgement
                            .root_signing_key_fingerprint
                            .as_deref(),
                        root_recovery_key_fingerprint: judgement
                            .root_recovery_key_fingerprint
                            .as_deref(),
                        device_chain_version: judgement.device_chain_version,
                        genuine: judgement.genuine,
                    },
                )?;
                report.settled += 1;
            }
            Err(err @ SyncError::Repo(_)) => return Err(err),
            Err(
                err @ (SyncError::Keying(_)
                | SyncError::Crypto(_)
                | SyncError::TransparencyProofRefused(_)
                | SyncError::TransparencySecurityViolation(_)),
            ) => {
                let _ = report.refusal.get_or_insert(err);
            }
            // The member's identity is unknown or the evidence did not arrive.
            // The next refresh asks again.
            Ok(None) | Err(_) => {}
        }
    }
    Ok(report)
}

/// Judges one request, or returns `None` if the member's identity is unknown.
fn judge<S, H, K>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    cache: &mut StagedAdmissionCache,
    members: &VerifiedMembersHistory,
    organization_id: &str,
    entry: &UncheckedLeaveRequest,
) -> Result<Option<Judgement>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let parsed = serde_json::from_str::<Value>(&entry.request)
        .ok()
        .and_then(|value| OrganizationLeaveRequest::from_json(&value).ok());
    let Some(request) = parsed else {
        return Ok(Some(Judgement::refused()));
    };
    let Some(member) = find_projection_member(&members.current_projection, &entry.user_id) else {
        return Ok(Some(Judgement::refused()));
    };
    if !belongs_to_current_membership(&request, members, &entry.user_id) {
        return Ok(Some(Judgement::refused()));
    }
    let Some(pin) = cache.load_pin(storage, client, &entry.user_id)? else {
        return Ok(None);
    };
    // The signed member list says whose identity this is, not the directory.
    assert_identity_commitment(cache.api_origin(), member, &pin)?;

    let (signing_key, chain_version) = match parse_artifact_signer(&request.signer_device_id) {
        ArtifactSigner::Root => (Some(decode_pin_root_keys(&pin)?.0), None),
        ArtifactSigner::Device {
            device_id,
            state_hash,
        } => {
            let Some(staged) = cache.load_chain(storage, client, &entry.user_id, &pin)? else {
                return Ok(None);
            };
            let version = i64::try_from(f64_to_u64(staged.chain.head_version)?)
                .map_err(|_| SyncError::protocol("device chain head version out of i64 range"))?;
            let key = staged
                .history
                .resolve_signer(state_hash, device_id, &request.signer_key_fingerprint)
                .ok()
                .and_then(|resolved| staged.chain.devices.get(resolved.device))
                .filter(|device| device.active)
                .and_then(|device| match &device.signing_public_key {
                    HeldSigningKey::Bytes(bytes) => Some(bytes.clone()),
                    HeldSigningKey::Absent | HeldSigningKey::Undecodable(_) => None,
                });
            (key, Some(version))
        }
    };
    let genuine = signing_key.is_some_and(|key| {
        verify_organization_leave_request(
            &request,
            organization_id,
            &entry.user_id,
            &members.member_group_id,
            &key,
        )
        .is_ok()
    });
    let (root_signing_key_fingerprint, root_recovery_key_fingerprint) = if chain_version.is_some() {
        (
            Some(pin.signing_key_fingerprint),
            Some(pin.encapsulation_key_fingerprint),
        )
    } else {
        (None, None)
    };
    Ok(Some(Judgement {
        genuine,
        root_signing_key_fingerprint,
        root_recovery_key_fingerprint,
        device_chain_version: chain_version,
    }))
}

/// Whether verified Members history holds exactly the state the request cites, and
/// lists the member in every state from that one on.
fn belongs_to_current_membership(
    request: &OrganizationLeaveRequest,
    members: &VerifiedMembersHistory,
    user_id: &str,
) -> bool {
    let cited = &request.members_head;
    for entry in members.entries.iter().rev() {
        let listed = entry
            .get("projection")
            .is_some_and(|projection| find_projection_member(projection, user_id).is_some());
        let Some(state) = entry.get("state").filter(|_| listed) else {
            return false;
        };
        let number = |field: &str| state.get(field).and_then(Value::as_u64);
        let text = |field: &str| state.get(field).and_then(Value::as_str);
        match number("version") {
            Some(version) if version > cited.version => {}
            Some(version) => {
                return version == cited.version
                    && number("keyEpoch") == Some(cited.key_epoch)
                    && text("stateHash") == Some(cited.state_hash.as_str())
                    && text("keyFingerprint") == Some(cited.key_fingerprint.as_str());
            }
            None => return false,
        }
    }
    false
}

fn is_trust_anchor(pin: &TrustedUserIdentityPin, founder_root: Option<&(String, String)>) -> bool {
    pin.provenance >= IdentityPinProvenance::Link
        || founder_root.is_some_and(|(user_id, root_fp)| {
            *user_id == pin.user_id && *root_fp == pin.signing_key_fingerprint
        })
}

#[allow(clippy::too_many_arguments)]
fn signer_is_anchored<S, H, K>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    cache: &mut StagedAdmissionCache,
    members: &VerifiedMembersHistory,
    founder_root: Option<&(String, String)>,
    user_id: &str,
    pin: &TrustedUserIdentityPin,
    at_version: u64,
    visited: &mut StringSet,
) -> Result<bool, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    if is_trust_anchor(pin, founder_root) {
        return Ok(true);
    }
    if !visited.insert(user_id.to_owned()) || visited.len() > 64 {
        return Ok(false);
    }
    let Some(start) = membership_start(&members.entries, user_id, at_version, false) else {
        return Ok(false);
    };
    let state = start
        .get("state")
        .ok_or_else(|| SyncError::protocol("verified Members entry missing state"))?;
    let signer_user_id = req_state_field(state, "signerUserId")?;
    if signer_user_id == user_id {
        return Ok(false);
    }
    let projection = start
        .get("projection")
        .ok_or_else(|| SyncError::protocol("verified Members entry missing projection"))?;
    let Some(member) = find_projection_member(projection, user_id) else {
        return Ok(false);
    };
    assert_identity_commitment(cache.api_origin(), member, pin)?;
    let Some(signer_pin) = cache.load_pin(storage, client, signer_user_id)? else {
        return Ok(false);
    };
    assert_admission_signer_matches(storage, client, cache, state, &signer_pin)?;
    if let Some(signer_member) = find_projection_member(projection, signer_user_id) {
        assert_identity_commitment(cache.api_origin(), signer_member, &signer_pin)?;
    }
    let start_version = state
        .get("version")
        .and_then(Value::as_u64)
        .ok_or_else(|| SyncError::protocol("verified Members entry missing version"))?;
    if start_version <= 1 {
        return Ok(is_trust_anchor(&signer_pin, founder_root));
    }
    signer_is_anchored(
        storage,
        client,
        cache,
        members,
        founder_root,
        signer_user_id,
        &signer_pin,
        start_version - 1,
        visited,
    )
}

/// Verifies that the verified `Members` history head itself is signed by an
/// identity anchored to a durable `Link`/`SelfPin` pin or pinned org founder.
fn members_history_is_anchored<S, H, K>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    cache: &mut StagedAdmissionCache,
    members: &VerifiedMembersHistory,
    founder_root: Option<&(String, String)>,
) -> Result<bool, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let Some(head_state) = members.entries.last().and_then(|e| e.get("state")) else {
        return Ok(false);
    };
    let signer_user_id = req_state_field(head_state, "signerUserId")?;
    let Some(signer_pin) = cache.load_pin(storage, client, signer_user_id)? else {
        return Ok(false);
    };
    assert_admission_signer_matches(storage, client, cache, head_state, &signer_pin)?;
    if let Some(member) = find_projection_member(&members.current_projection, signer_user_id) {
        assert_identity_commitment(cache.api_origin(), member, &signer_pin)?;
    }
    let mut visited = StringSet::new();
    signer_is_anchored(
        storage,
        client,
        cache,
        members,
        founder_root,
        signer_user_id,
        &signer_pin,
        members.head.version,
        &mut visited,
    )
}
