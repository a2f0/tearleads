//! Transitive signed-roster vouching for unpinned share/group recipients
//! (port of `rosterVouchedAdmission.ts` + `recipientAdmission.ts`).

use std::sync::Arc;

use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, TrustedUserIdentityPin, get_effective_user_identity_pin,
};
use tearleads_core::canonical::{ArtifactSigner, StringSet, parse_artifact_signer};
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};

use super::http::AdminHttpClient;
use super::policy_signer_identities::corroborate_vouched_signers;
use super::policy_types::PrincipalHeadRef;
pub use super::roster_vouching_cache::pin_bundle_fingerprint;
use super::roster_vouching_history::{
    MembersHistoryTarget, RosterAdmissionEnv, VerifiedMemberEnvelopes, VerifiedMembersHistory,
    VerifiedPolicyEntry, VerifiedPolicyProjectionRef, VerifiedPolicyState,
    VerifiedProjectionMember, load_verified_members_history,
};
use super::roster_vouching_session::RosterVouching;
use crate::sync::SyncError;
use crate::sync::principal_sync::PrincipalPolicySignerKey;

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
    /// What the recipient is verified for, as a security incident names it.
    pub operation: &'a str,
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
    /// have been committed to `organization_observed_identity_pins` as `Observed`.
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
    RosterVouching::new(&api_origin, input.organization_id, input.now_iso)
        .verify(storage, client, input)
}

/// Verifies a recipient without a verified pin. `known_members` keeps the list
/// for the next recipient of the same operation.
pub(super) fn verify_roster_vouched_inner<S, H, K>(
    env: &mut RosterAdmissionEnv<'_, '_, S, H, K>,
    known_members: &mut Option<Arc<VerifiedMembersHistory>>,
    input: &VerifyRosterRecipientInput<'_>,
) -> Result<RosterRecipientAdmission, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let api_origin = env.cache.api_origin().to_owned();
    let Some(recipient_pin) = env.cache.load_pin(env.storage, env.client, input.user_id)? else {
        return Ok(RosterRecipientAdmission::Unvouched);
    };
    let members = match known_members {
        Some(members) => members,
        None => known_members.insert(Arc::new(load_verified_members_history(
            env,
            &MembersHistoryTarget {
                organization_id: input.organization_id,
                explicit_members_group_id: input.members_group_id,
                explicit_members_state_hash: input.members_state_hash,
                seed_signers: input.signers,
            },
        )?)),
    };
    let Some(current_member) = members
        .current_projection
        .as_ref()
        .find_member(input.user_id)
    else {
        return Ok(RosterRecipientAdmission::Unvouched);
    };
    assert_identity_commitment(&api_origin, current_member, &recipient_pin)?;
    assert_member_envelope_matches_device_chain(
        env,
        &members.current_member_envelopes,
        input.user_id,
        &recipient_pin,
        "Members envelope differs from pinned identity",
    )?;

    let mut walk = RosterVouchWalk {
        visited: StringSet::new(),
        vouched_pins: Vec::new(),
    };
    let vouched = authenticate(
        env,
        members,
        &VouchTarget {
            user_id: input.user_id,
            pin: &recipient_pin,
            at_version: members.head.version,
            current: true,
        },
        &mut walk,
    )?;
    if !vouched {
        return Ok(RosterRecipientAdmission::Unvouched);
    }
    corroborate_vouched_signers(env.storage, env.cache, members, &walk.vouched_pins)?;
    env.cache.commit_staged_pins(env.storage)?;
    let final_pin = get_effective_user_identity_pin(
        env.storage,
        &api_origin,
        Some(input.organization_id),
        input.user_id,
    )?
    .unwrap_or(recipient_pin);
    Ok(RosterRecipientAdmission::RosterVouched {
        pin: final_pin,
        members_head: members.head.clone(),
    })
}

struct VouchTarget<'a> {
    user_id: &'a str,
    pin: &'a TrustedUserIdentityPin,
    at_version: u64,
    current: bool,
}

struct RosterVouchWalk {
    visited: StringSet,
    vouched_pins: Vec<TrustedUserIdentityPin>,
}

fn authenticate<S, H, K>(
    env: &mut RosterAdmissionEnv<'_, '_, S, H, K>,
    members: &VerifiedMembersHistory,
    target: &VouchTarget<'_>,
    walk: &mut RosterVouchWalk,
) -> Result<bool, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    if !target.current && target.pin.provenance >= IdentityPinProvenance::Link {
        return Ok(true);
    }
    if walk.visited.contains(target.user_id) || walk.visited.len() >= MAX_ADMISSION_DEPTH {
        return Ok(false);
    }
    let _ = walk.visited.insert(target.user_id.to_owned());
    let Some(start) = members.membership_start(target.user_id, target.at_version, target.current)
    else {
        return Ok(false);
    };
    let state = start.state()?;
    let Some(signer_pin) = admission_signer(env, start, target.user_id, target.pin)? else {
        return Ok(false);
    };
    let projection = start.projection()?;

    let Some(envelopes) = load_verified_state_envelopes(env, members, state, projection)? else {
        return Ok(false);
    };
    assert_member_envelope_matches_device_chain(
        env,
        &envelopes,
        target.user_id,
        target.pin,
        "Historical Members envelope differs from pinned identity",
    )?;

    let start_version = state.version()?;
    let signer_ok = if start_version <= 1 {
        signer_pin.provenance >= IdentityPinProvenance::Link
    } else {
        authenticate(
            env,
            members,
            &VouchTarget {
                user_id: state.signer_user_id()?,
                pin: &signer_pin,
                at_version: start_version - 1,
                current: false,
            },
            walk,
        )?
    };
    if signer_ok {
        walk.vouched_pins.push(target.pin.clone());
    }
    Ok(signer_ok)
}

pub(super) fn assert_member_fingerprint_matches(
    api_origin: &str,
    committed_fingerprint: Option<&str>,
    pin: &TrustedUserIdentityPin,
) -> Result<(), SyncError> {
    let committed = committed_fingerprint.ok_or_else(|| {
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

pub(super) fn assert_identity_commitment(
    api_origin: &str,
    member: VerifiedProjectionMember<'_>,
    pin: &TrustedUserIdentityPin,
) -> Result<(), SyncError> {
    assert_member_fingerprint_matches(api_origin, member.identity_bundle_fingerprint(), pin)
}

/// The pinned identity of whoever signed `start`, the state that made `user_id` a member.
/// `None` if they signed it themselves, or there is no identity to pin. Both have to be the
/// people whom the state names.
pub(super) fn admission_signer<S, H, K>(
    env: &mut RosterAdmissionEnv<'_, '_, S, H, K>,
    start: &VerifiedPolicyEntry,
    user_id: &str,
    pin: &TrustedUserIdentityPin,
) -> Result<Option<TrustedUserIdentityPin>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let state = start.state()?;
    if state.signer_user_id()? == user_id {
        return Ok(None);
    }
    let projection = start.projection()?;
    let Some(member) = projection.find_member(user_id) else {
        return Ok(None);
    };
    assert_identity_commitment(env.cache.api_origin(), member, pin)?;
    state_signer(env, state, projection)
}

/// The pinned identity of whoever signed `state`, or `None` if there is none to pin. Its key
/// has to be the one that signed, and its identity the one in `projection`, if it is there.
pub(super) fn state_signer<S, H, K>(
    env: &mut RosterAdmissionEnv<'_, '_, S, H, K>,
    state: VerifiedPolicyState<'_>,
    projection: VerifiedPolicyProjectionRef<'_>,
) -> Result<Option<TrustedUserIdentityPin>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let user_id = state.signer_user_id()?;
    let Some(pin) = env.cache.load_pin(env.storage, env.client, user_id)? else {
        return Ok(None);
    };
    assert_admission_signer_matches(env, state, &pin)?;
    if let Some(member) = projection.find_member(user_id) {
        assert_identity_commitment(env.cache.api_origin(), member, &pin)?;
    }
    Ok(Some(pin))
}

pub(super) fn assert_admission_signer_matches<S, H, K>(
    env: &mut RosterAdmissionEnv<'_, '_, S, H, K>,
    state: VerifiedPolicyState<'_>,
    signer_pin: &TrustedUserIdentityPin,
) -> Result<(), SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let signer_device_id = state.signer_device_id()?;
    let signer_fp = state.signer_user_key_fingerprint()?;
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
            let Some(sc) =
                env.cache
                    .load_chain(env.storage, env.client, &signer_pin.user_id, signer_pin)?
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

fn load_verified_state_envelopes<S, H, K>(
    env: &mut RosterAdmissionEnv<'_, '_, S, H, K>,
    members: &VerifiedMembersHistory,
    state: VerifiedPolicyState<'_>,
    projection: VerifiedPolicyProjectionRef<'_>,
) -> Result<Option<VerifiedMemberEnvelopes>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let state_hash = state.state_hash()?;
    if state_hash == members.head.state_hash {
        return Ok(Some(members.current_member_envelopes.clone()));
    }
    let path = format!(
        "/principals/group/{}/policy/member-envelopes?stateHash={state_hash}",
        members.member_group_id
    );
    let raw = match env.client.get_json_verified(env.storage, &path, true) {
        Ok(val) => val,
        Err(SyncError::HttpStatus(http)) if http.status == 404 => return Ok(None),
        Err(err) => return Err(err),
    };
    VerifiedMemberEnvelopes::verify(&members.member_group_id, state, projection, raw).map(Some)
}

fn assert_member_envelope_matches_device_chain<S, H, K>(
    env: &mut RosterAdmissionEnv<'_, '_, S, H, K>,
    envelopes: &VerifiedMemberEnvelopes,
    user_id: &str,
    pin: &TrustedUserIdentityPin,
    mismatch_message: &str,
) -> Result<(), SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let member_ref = envelopes.find_member_ref(user_id, mismatch_message)?;
    let Some(sc) = env
        .cache
        .load_chain(env.storage, env.client, user_id, pin)?
    else {
        return Err(SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::HashMismatch,
            mismatch_message,
        )));
    };
    let key_epoch_u32 = u32::try_from(member_ref.user_key_epoch).map_err(|_| {
        SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::InvalidShape,
            mismatch_message,
        ))
    })?;
    if !sc.history.matches_reference(
        user_id,
        member_ref.user_device_state_hash,
        f64::from(key_epoch_u32),
        member_ref.member_key_fingerprint,
    ) {
        return Err(SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::HashMismatch,
            mismatch_message,
        )));
    }
    Ok(())
}
