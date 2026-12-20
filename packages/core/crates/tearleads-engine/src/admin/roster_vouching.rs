//! Transitive signed-roster vouching for unpinned share/group recipients
//! (port of `rosterVouchedAdmission.ts` + `recipientAdmission.ts`).

use std::collections::{BTreeMap, BTreeSet};

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, TrustedUserIdentityPin, get_trusted_user_identity_pin,
};
use tearleads_client::repos::incidents::{SecurityIncidentWrite, append_security_incident};
use tearleads_core::canonical::{ArtifactSigner, parse_artifact_signer};
use tearleads_core::keying::{KeyingRefusal, KeyingRefusalKind, KeyingVerificationCode};

use super::http::AdminHttpClient;
use super::policy_types::PrincipalHeadRef;
use super::roster_vouching_history::{
    StagedAdmissionCache, VerifiedMembersHistory, load_verified_members_history, membership_start,
    pin_bundle_fingerprint, req_state_field,
};
use crate::sync::SyncError;
use crate::sync::principal_sync::{
    PrincipalPolicySignerKey, verify_principal_member_envelopes_response,
};

const MAX_ADMISSION_DEPTH: usize = 64;

/// Inputs for [`verify_roster_vouched_recipient`].
#[derive(Debug, Clone, Copy)]
pub struct VerifyRosterRecipientInput<'a> {
    /// Organization whose `Members` policy history vouches for `user_id`.
    pub organization_id: &'a str,
    /// Candidate recipient user ID.
    pub user_id: &'a str,
    /// Optional explicit `Members` group ID (when omitted, loaded from org directory).
    pub members_group_id: Option<&'a str>,
    /// Optional pinned `Members` head `stateHash`.
    pub members_state_hash: Option<&'a str>,
    /// Optional pre-resolved signer keys (root/device keys for known signers).
    pub signers: &'a [PrincipalPolicySignerKey],
    /// Current ISO-8601 timestamp.
    pub now_iso: &'a str,
}

/// Outcome of [`verify_roster_vouched_recipient`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RosterRecipientAdmission {
    /// Already durably pinned with verified provenance (`Link` or `SelfPin`).
    Verified {
        /// Existing verified identity pin.
        pin: TrustedUserIdentityPin,
    },
    /// Transitively vouched through verified `Members` history; staged pins
    /// have been committed to `trusted_user_identity_pins` as `Observed`.
    RosterVouched {
        /// Recipient identity pin committed as `Observed`.
        pin: TrustedUserIdentityPin,
        /// Exact `Members` head at which the recipient was verified.
        members_head: PrincipalHeadRef,
    },
    /// Recipient is not vouched by any verified signer; zero pins were written.
    Unvouched,
}

/// Verifies that `input.user_id` is either already pinned with verified
/// provenance (`Link`/`SelfPin`) or transitively vouched by an independently
/// verified signer through the organization's signed `Members` history.
///
/// Unpinned candidate and historical signer identities are staged strictly in
/// memory and committed as `Observed` pins ONLY once vouching succeeds. Any
/// cryptographic verification failure records a security incident in
/// `security_incidents` and leaves zero new pins in SQLite.
///
/// # Errors
/// Returns [`SyncError`] on HTTP failure, cryptographic refusal, or storage error.
pub fn verify_roster_vouched_recipient<S, H, K>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    input: &VerifyRosterRecipientInput<'_>,
) -> Result<RosterRecipientAdmission, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let api_origin = client.as_sync_client().api_origin().to_owned();
    if let Some(pin) = get_trusted_user_identity_pin(storage, &api_origin, input.user_id)?
        && pin.provenance >= IdentityPinProvenance::Link
    {
        return Ok(RosterRecipientAdmission::Verified { pin });
    }
    let result = verify_roster_vouched_inner(storage, client, &api_origin, input);
    if let Err(ref err) = result
        && matches!(err, SyncError::Keying(_) | SyncError::Crypto(_))
    {
        let code = match err {
            SyncError::Keying(refusal) => match refusal.kind {
                KeyingRefusalKind::Verification(c) => c.as_str(),
                KeyingRefusalKind::PrincipalPolicyValidation(c) => c.as_str(),
                KeyingRefusalKind::Error => "keying_error",
            },
            _ => "crypto_verification_failed",
        };
        let _ = append_security_incident(
            storage,
            &SecurityIncidentWrite {
                trust_domain: Some(api_origin),
                code: code.to_owned(),
                operation: "container.share.roster_vouch".to_owned(),
                object_kind: "user".to_owned(),
                object_id: Some(input.user_id.to_owned()),
                organization_id: Some(input.organization_id.to_owned()),
                evidence_hashes: BTreeMap::new(),
                detected_at: input.now_iso.to_owned(),
                last_detected_at: input.now_iso.to_owned(),
                occurrence_count: 1,
            },
        );
    }
    result
}

fn verify_roster_vouched_inner<S, H, K>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    api_origin: &str,
    input: &VerifyRosterRecipientInput<'_>,
) -> Result<RosterRecipientAdmission, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let mut cache = StagedAdmissionCache::new(api_origin.to_owned(), input.now_iso.to_owned());
    let Some(recipient_pin) = cache.load_pin(storage, client, input.user_id)? else {
        return Ok(RosterRecipientAdmission::Unvouched);
    };
    let members = load_verified_members_history(
        storage,
        client,
        &mut cache,
        input.organization_id,
        input.members_group_id,
        input.members_state_hash,
        input.signers,
    )?;
    let Some(current_member) = find_projection_member(&members.current_projection, input.user_id)
    else {
        return Ok(RosterRecipientAdmission::Unvouched);
    };
    assert_identity_commitment(api_origin, current_member, &recipient_pin)?;
    let current_envs = extract_envelopes_slice(&members.current_member_envelopes)?;
    assert_member_envelope_matches_device_chain(
        storage,
        client,
        &mut cache,
        current_envs,
        input.user_id,
        &recipient_pin,
        "Members envelope differs from pinned identity",
    )?;

    let mut visited = BTreeSet::new();
    let vouched = authenticate(
        storage,
        client,
        &mut cache,
        &members,
        input.user_id,
        &recipient_pin,
        members.head.version,
        true,
        &mut visited,
    )?;
    if !vouched {
        return Ok(RosterRecipientAdmission::Unvouched);
    }
    cache.commit_staged_pins(storage)?;
    let final_pin =
        get_trusted_user_identity_pin(storage, api_origin, input.user_id)?.unwrap_or(recipient_pin);
    Ok(RosterRecipientAdmission::RosterVouched {
        pin: final_pin,
        members_head: members.head,
    })
}

#[allow(clippy::too_many_arguments)]
fn authenticate<S, H, K>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    cache: &mut StagedAdmissionCache,
    members: &VerifiedMembersHistory,
    id: &str,
    pin: &TrustedUserIdentityPin,
    at_version: u64,
    current: bool,
    visited: &mut BTreeSet<String>,
) -> Result<bool, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    if !current && pin.provenance >= IdentityPinProvenance::Link {
        return Ok(true);
    }
    if visited.contains(id) || visited.len() >= MAX_ADMISSION_DEPTH {
        return Ok(false);
    }
    let _ = visited.insert(id.to_owned());
    let Some(start) = membership_start(&members.entries, id, at_version, current) else {
        return Ok(false);
    };
    let state = start
        .get("state")
        .ok_or_else(|| SyncError::protocol("verified Members entry missing state"))?;
    let signer_user_id = req_state_field(state, "signerUserId")?;
    if signer_user_id == id {
        return Ok(false);
    }
    let projection = start
        .get("projection")
        .ok_or_else(|| SyncError::protocol("verified Members entry missing projection"))?;
    let Some(member) = find_projection_member(projection, id) else {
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

    let Some(envelopes_resp) = load_state_envelopes(client, members, state)? else {
        return Ok(false);
    };
    assert_state_envelopes(&members.member_group_id, state, projection, &envelopes_resp)?;
    let envs = extract_envelopes_slice(&envelopes_resp)?;
    assert_member_envelope_matches_device_chain(
        storage,
        client,
        cache,
        envs,
        id,
        pin,
        "Historical Members envelope differs from pinned identity",
    )?;

    let start_version = state
        .get("version")
        .and_then(Value::as_u64)
        .ok_or_else(|| SyncError::protocol("verified Members entry missing version"))?;
    if start_version <= 1 {
        return Ok(signer_pin.provenance >= IdentityPinProvenance::Link);
    }
    authenticate(
        storage,
        client,
        cache,
        members,
        signer_user_id,
        &signer_pin,
        start_version - 1,
        false,
        visited,
    )
}

fn find_projection_member<'a>(projection: &'a Value, user_id: &str) -> Option<&'a Value> {
    projection
        .as_array()?
        .iter()
        .find(|m| m.get("userId").and_then(Value::as_str) == Some(user_id))
}

fn assert_identity_commitment(
    api_origin: &str,
    member: &Value,
    pin: &TrustedUserIdentityPin,
) -> Result<(), SyncError> {
    let committed = member
        .get("identityBundleFingerprint")
        .and_then(Value::as_str)
        .ok_or_else(|| {
            SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::InvalidShape,
                "Members projection entry missing identityBundleFingerprint",
            ))
        })?;
    let expected = pin_bundle_fingerprint(api_origin, pin)?;
    if committed != expected {
        return Err(SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::HashMismatch,
            "Members identity bundle differs from pinned identity",
        )));
    }
    Ok(())
}

fn assert_admission_signer_matches<S, H, K>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    cache: &mut StagedAdmissionCache,
    state: &Value,
    signer_pin: &TrustedUserIdentityPin,
) -> Result<(), SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let signer_device_id = req_state_field(state, "signerDeviceId")?;
    let signer_fp = req_state_field(state, "signerUserKeyFingerprint")?;
    match parse_artifact_signer(signer_device_id) {
        ArtifactSigner::Root => {
            if signer_pin.signing_key_fingerprint != signer_fp {
                return Err(SyncError::Keying(KeyingRefusal::verification(
                    KeyingVerificationCode::HashMismatch,
                    "Members signer differs from pinned identity",
                )));
            }
            Ok(())
        }
        ArtifactSigner::Device {
            device_id,
            state_hash,
        } => {
            let Some(sc) = cache.load_chain(storage, client, &signer_pin.user_id, signer_pin)?
            else {
                return Err(SyncError::Keying(KeyingRefusal::verification(
                    KeyingVerificationCode::HashMismatch,
                    "Members signer differs from pinned identity",
                )));
            };
            sc.history
                .resolve_signer(state_hash, device_id, signer_fp)
                .map_err(|_| {
                    SyncError::Keying(KeyingRefusal::verification(
                        KeyingVerificationCode::HashMismatch,
                        "Members signer differs from pinned identity",
                    ))
                })?;
            Ok(())
        }
    }
}

fn load_state_envelopes<H, K>(
    client: &mut AdminHttpClient<'_, H, K>,
    members: &VerifiedMembersHistory,
    state: &Value,
) -> Result<Option<Value>, SyncError>
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let state_hash = req_state_field(state, "stateHash")?;
    if state_hash == members.head.state_hash {
        return Ok(Some(members.current_member_envelopes.clone()));
    }
    let path = format!(
        "/principals/group/{}/policy/member-envelopes?stateHash={state_hash}",
        members.member_group_id
    );
    match client.get_json(&path, true) {
        Ok(val) => Ok(Some(val)),
        Err(SyncError::HttpStatus { status: 404, .. }) => Ok(None),
        Err(err) => Err(err),
    }
}

fn assert_state_envelopes(
    member_group_id: &str,
    state: &Value,
    projection: &Value,
    envelopes_resp: &Value,
) -> Result<(), SyncError> {
    let key_epoch = state
        .get("keyEpoch")
        .and_then(Value::as_u64)
        .ok_or_else(|| SyncError::protocol("Members state missing keyEpoch"))?;
    let state_hash = req_state_field(state, "stateHash")?;
    let expected_root = req_state_field(state, "memberEnvelopesRoot")?;
    verify_principal_member_envelopes_response(
        envelopes_resp,
        "group",
        member_group_id,
        key_epoch,
        state_hash,
        expected_root,
    )?;
    let envs = extract_envelopes_slice(envelopes_resp)?;
    let proj_arr = projection
        .as_array()
        .ok_or_else(|| SyncError::protocol("Members projection is not an array"))?;
    let env_users: BTreeSet<&str> = tearleads_core::canonical::collect_btree_set(
        envs.iter()
            .filter_map(|e| e.get("userId").and_then(Value::as_str)),
    );
    let exact_members = env_users.len() == proj_arr.len()
        && proj_arr.iter().all(|m| {
            m.get("userId")
                .and_then(Value::as_str)
                .is_some_and(|uid| env_users.contains(uid))
        });
    if !exact_members {
        return Err(SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::HashMismatch,
            "Members state envelopes do not match the signed state",
        )));
    }
    Ok(())
}

fn extract_envelopes_slice(envelopes_resp: &Value) -> Result<&[Value], SyncError> {
    envelopes_resp
        .get("envelopes")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .ok_or_else(|| {
            SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::InvalidShape,
                "Members memberEnvelopes response missing envelopes array",
            ))
        })
}

#[allow(clippy::too_many_arguments)]
fn assert_member_envelope_matches_device_chain<S, H, K>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    cache: &mut StagedAdmissionCache,
    envelopes: &[Value],
    user_id: &str,
    pin: &TrustedUserIdentityPin,
    mismatch_message: &str,
) -> Result<(), SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let Some(env) = envelopes
        .iter()
        .find(|e| e.get("userId").and_then(Value::as_str) == Some(user_id))
    else {
        return Err(SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::HashMismatch,
            mismatch_message,
        )));
    };
    let (Some(state_hash), Some(key_epoch), Some(member_fp)) = (
        env.get("userDeviceStateHash").and_then(Value::as_str),
        env.get("userKeyEpoch").and_then(Value::as_u64),
        env.get("memberKeyFingerprint").and_then(Value::as_str),
    ) else {
        return Err(SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::InvalidShape,
            mismatch_message,
        )));
    };
    let Some(sc) = cache.load_chain(storage, client, user_id, pin)? else {
        return Err(SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::HashMismatch,
            mismatch_message,
        )));
    };
    let key_epoch_u32 = u32::try_from(key_epoch).map_err(|_| {
        SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::InvalidShape,
            mismatch_message,
        ))
    })?;
    if !sc
        .history
        .matches_reference(user_id, state_hash, f64::from(key_epoch_u32), member_fp)
    {
        return Err(SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::HashMismatch,
            mismatch_message,
        )));
    }
    Ok(())
}
