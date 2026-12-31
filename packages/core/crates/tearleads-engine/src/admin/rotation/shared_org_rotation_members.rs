//! How [`super::shared_org_rotation`] learns the members' keys, and which of
//! them it may wrap to.

use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_client::repos::identity_pins::{
    TrustedUserIdentityPin, get_effective_user_identity_pin, list_verified_user_ids,
};
use tearleads_core::canonical::StringSet;

use super::http::AdminHttpClient;
use super::member_key_look::{LookedAtMembers, ReadMemberChain, UnfinishedKeyLook};
use super::personal_org_rotation_trust::{
    ResolvedRotationTrust, find_group_head_hash, read_device_chain,
};
use super::policy_types::OrganizationAuthorityDescriptor;
use super::roster_vouching::{RosterRecipientAdmission, VerifyRosterRecipientInput};
use super::roster_vouching_cache::decode_pin_root_keys;
use super::roster_vouching_session::{RosterVouching, record_refused_user};
use super::shared_org_rotation::{ROTATION_OPERATION, RotationRun};
use crate::sync::SyncError;

/// Whether a step of the look got through all members.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Progress {
    Done,
    /// The run has sent its requests. The next one goes on.
    OutOfRequests,
}

/// Resumes `look` against `descriptor`'s `Members` head and registers all
/// non-refused cached member chains into `trust`.
pub(super) fn resume_look_chains<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    organization_id: &str,
    descriptor: &OrganizationAuthorityDescriptor,
    trust: &mut ResolvedRotationTrust,
    look: &mut UnfinishedKeyLook,
    now_ms: u64,
) -> Result<(), SyncError> {
    let members_state_hash = find_group_head_hash(descriptor, &descriptor.member_group_id)
        .ok_or_else(|| SyncError::protocol("the organization names no Members state"))?;
    let verified = list_verified_user_ids(storage, api_origin)?;
    look.resume(
        &LookedAtMembers {
            organization_id: organization_id.to_owned(),
            state_hash: members_state_hash.to_owned(),
        },
        verified,
        now_ms,
    );
    let mut err: Option<SyncError> = None;
    let mut dropped = false;
    let refused = &look.refused;
    let admitted = &mut look.admitted;
    look.chains.retain(|user_id, chain| {
        if err.is_some() || refused.contains_key(user_id) {
            return true;
        }
        match get_effective_user_identity_pin(storage, api_origin, Some(organization_id), user_id) {
            Ok(Some(pin))
                if pin.signing_key_fingerprint
                    == chain.synced.chain.root_signing_key_fingerprint
                    && pin.encapsulation_key_fingerprint
                        == chain.synced.chain.root_recovery_key_fingerprint =>
            {
                if let Err(e) = trust.register_verified_user_chain(
                    user_id,
                    &chain.root_signing_public_key,
                    &chain.synced,
                ) {
                    err = Some(e);
                }
                true
            }
            Ok(_) => {
                let _ = admitted.remove(user_id);
                dropped = true;
                false
            }
            Err(e) => {
                err = Some(e.into());
                true
            }
        }
    });
    if let Some(e) = err {
        return Err(e);
    }
    if dropped {
        look.vouching = None;
    }
    Ok(())
}

/// Reads the current key of every user in `user_ids`.
pub(super) fn read_member_keys<S, H, K>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    trust: &mut ResolvedRotationTrust,
    look: &mut UnfinishedKeyLook,
    run: &RotationRun<'_>,
    user_ids: &StringSet,
) -> Result<Progress, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    for user_id in user_ids {
        if trust.member_targets.contains_key(user_id) || look.refused.contains_key(user_id) {
            continue;
        }
        if client.as_sync_client().requests_sent() >= run.stop_at {
            return Ok(Progress::OutOfRequests);
        }
        match read_member_key(storage, client, trust, look, run, user_id) {
            Ok(()) => {}
            Err(err) if err.is_temporary() => return Err(err),
            Err(err) => {
                look.refuse_member(user_id.clone(), err);
            }
        }
    }
    Ok(Progress::Done)
}

fn read_member_key<S, H, K>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    trust: &mut ResolvedRotationTrust,
    look: &mut UnfinishedKeyLook,
    run: &RotationRun<'_>,
    user_id: &str,
) -> Result<(), SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let api_origin = client.as_sync_client().api_origin().to_owned();
    let pin = match get_effective_user_identity_pin(
        storage,
        &api_origin,
        Some(run.organization_id),
        user_id,
    )? {
        Some(pin) => pin,
        None => admitted_identity(storage, client, trust, look, run, user_id)?,
    };
    let (root_signing_public_key, root_recovery_public_key) = decode_pin_root_keys(&pin)?;
    let synced = read_device_chain(
        storage,
        client,
        Some(run.organization_id),
        user_id,
        &root_signing_public_key,
        &root_recovery_public_key,
        run.now_iso,
    )
    .inspect_err(|err| {
        record_refused_user(
            storage,
            &api_origin,
            ROTATION_OPERATION,
            run.organization_id,
            user_id,
            err,
            run.now_iso,
        );
    })?;
    trust.register_verified_user_chain(user_id, &root_signing_public_key, &synced)?;
    look.keep(
        user_id,
        ReadMemberChain {
            root_signing_public_key,
            synced,
            read_at_ms: client.now_ms(),
        },
    );
    Ok(())
}

/// Takes everyone of `user_ids` out of `trust`'s recipients whom this install cannot admit.
/// A pin made on first sight is enough to read a key, but not to wrap to it.
pub(super) fn admit_recipients<S, H, K>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    trust: &mut ResolvedRotationTrust,
    look: &mut UnfinishedKeyLook,
    run: &RotationRun<'_>,
    user_ids: Vec<String>,
) -> Result<Progress, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    for user_id in user_ids {
        if user_id == run.user_id
            || look.admitted.contains(&user_id)
            || !trust.member_targets.contains_key(&user_id)
        {
            continue;
        }
        if client.as_sync_client().requests_sent() >= run.stop_at {
            return Ok(Progress::OutOfRequests);
        }
        match admitted_identity(storage, client, trust, look, run, &user_id) {
            Ok(_) => {}
            Err(err) if err.is_temporary() => return Err(err),
            Err(err) => {
                trust.remove_target(&user_id);
                look.refuse_member(user_id, err);
            }
        }
    }
    Ok(Progress::Done)
}

/// The identity of a member whom this install verified itself, or whom the
/// signed `Members` list that this rotation uses vouches for.
fn admitted_identity<S, H, K>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    trust: &ResolvedRotationTrust,
    look: &mut UnfinishedKeyLook,
    run: &RotationRun<'_>,
    user_id: &str,
) -> Result<TrustedUserIdentityPin, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let members_state_hash = look
        .members()
        .map(|members| members.state_hash.clone())
        .ok_or_else(|| SyncError::protocol("the Members group has not been read"))?;
    let known_chain = look.chain_of(user_id).cloned();
    let vouching = look.vouching.get_or_insert_with(|| {
        RosterVouching::new(
            client.as_sync_client().api_origin(),
            run.organization_id,
            run.now_iso,
        )
    });
    if let Some(chain) = known_chain {
        vouching.know_chain(user_id, &chain.synced)?;
    }
    let admission = vouching.verify(
        storage,
        client,
        &VerifyRosterRecipientInput {
            organization_id: run.organization_id,
            user_id,
            members_group_id: None,
            members_state_hash: Some(&members_state_hash),
            signers: &trust.policy_signers,
            operation: ROTATION_OPERATION,
            now_iso: run.now_iso,
        },
    )?;
    let pin = pin_of_admitted(admission, &members_state_hash)?;
    let _ = look.admitted.insert(user_id.to_owned());
    Ok(pin)
}

/// The pin of an admitted member. A list other than the one in use may name
/// other members or keys, so it vouches for nobody here.
pub(crate) fn pin_of_admitted(
    admission: RosterRecipientAdmission,
    members_state_hash: &str,
) -> Result<TrustedUserIdentityPin, SyncError> {
    match admission {
        RosterRecipientAdmission::Verified { pin } => Ok(pin),
        RosterRecipientAdmission::RosterVouched { pin, members_head }
            if members_head.state_hash == members_state_hash =>
        {
            Ok(pin)
        }
        RosterRecipientAdmission::RosterVouched { .. } => Err(SyncError::protocol(
            "a member was vouched for by another Members list than the one in use",
        )),
        RosterRecipientAdmission::Unvouched => Err(SyncError::protocol(
            "no verified administrator vouches for a member of the organization",
        )),
    }
}
