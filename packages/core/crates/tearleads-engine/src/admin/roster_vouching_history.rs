//! Unpinned-safe `Members` policy history loader, membership spell scan, and
//! operation-scoped vouching session for [`super::roster_vouching`].

use std::sync::Arc;

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, get_trusted_user_identity_pin,
};
use tearleads_client::repos::incidents::{SecurityIncidentWrite, append_security_incident};
use tearleads_client::repos::org_anchors::{OrganizationFounderPin, get_organization_founder};
use tearleads_core::keying::{KeyingRefusal, KeyingRefusalKind, KeyingVerificationCode};

use super::policy_history_directory::{directory_in, held_directory};
use super::policy_types::{OrganizationAuthorityDescriptor, PrincipalHeadRef};
use super::roster_vouching::{
    RosterRecipientAdmission, VerifyRosterRecipientInput, verify_roster_vouched_inner,
};
use super::roster_vouching_cache::{StagedAdmissionCache, verify_org_genesis_founder};
pub(super) use super::roster_vouching_session::{
    RosterAdmissionEnv, StagedPolicyQuery, VerifiedExternalAuthority, VerifiedMemberEnvelopes,
    VerifiedPolicyEntry, VerifiedPolicyProjection, VerifiedPolicyProjectionRef,
    VerifiedPolicyState, VerifiedProjectionMember, VerifiedStagedPolicy,
    fetch_and_verify_staged_policy,
};
use crate::sync::device_chain::SyncedUserDeviceChain;
use crate::sync::device_chain_history::{StagedVerifiedDeviceChain, chain_history_from_genesis};
use crate::sync::http::SyncHttpClient;
use crate::sync::principal_sync::PrincipalPolicySignerKey;
use crate::sync::verified_read::{ask_again_if_older, is_rollback_refusal};
use crate::sync::{SyncError, validate_path_segment};

/// Target parameters for loading a verified `Members` history in memory.
pub(super) struct MembersHistoryTarget<'a> {
    pub(super) organization_id: &'a str,
    pub(super) explicit_members_group_id: Option<&'a str>,
    pub(super) explicit_members_state_hash: Option<&'a str>,
    pub(super) seed_signers: &'a [PrincipalPolicySignerKey],
}

/// Verified full `Members` policy history loaded strictly in memory.
#[derive(Debug)]
pub(super) struct VerifiedMembersHistory {
    pub(super) member_group_id: String,
    pub(super) head: PrincipalHeadRef,
    pub(super) entries: Vec<VerifiedPolicyEntry>,
    pub(super) admins_entries: Option<Vec<VerifiedPolicyEntry>>,
    pub(super) external_authority: Option<VerifiedExternalAuthority>,
    pub(super) current_projection: VerifiedPolicyProjection,
    pub(super) current_member_envelopes: VerifiedMemberEnvelopes,
    /// Verified `(user_id, root_signing_key_fingerprint)` when `organization_founders`
    /// was checked against the organization genesis policy during this load.
    pub(super) verified_founder: Option<(String, String)>,
}

impl VerifiedMembersHistory {
    /// Scans ascending `entries` backwards from `at_version` for the earliest state
    /// of `user_id`'s contiguous membership spell.
    pub(super) fn membership_start(
        &self,
        user_id: &str,
        at_version: u64,
        current: bool,
    ) -> Option<&VerifiedPolicyEntry> {
        let mut start: Option<&VerifiedPolicyEntry> = None;
        for entry in self.entries.iter().rev() {
            let ver = entry.state_opt()?.version_opt()?;
            if ver > at_version {
                continue;
            }
            let is_member = entry
                .projection_opt()
                .is_some_and(|proj| proj.find_member(user_id).is_some());
            if !is_member {
                if start.is_some() || current {
                    return start;
                }
                continue;
            }
            start = Some(entry);
            if ver == 1 {
                return start;
            }
        }
        start
    }
}

fn fetch_staged_org_authority_descriptor<S, H, K>(
    env: &mut RosterAdmissionEnv<'_, '_, S, H, K>,
    signers: &mut Vec<PrincipalPolicySignerKey>,
    organization_id: &str,
) -> Result<(OrganizationAuthorityDescriptor, Option<(String, String)>), SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let org_policy = fetch_and_verify_staged_policy(
        env,
        signers,
        &StagedPolicyQuery {
            principal_type: "organization",
            principal_id: organization_id,
            pinned_state_hash: None,
            external_authority: None,
        },
    )?;
    let verified_founder = match get_organization_founder(env.storage, organization_id)? {
        Some(founder) => Some(verify_org_genesis_founder(
            env,
            org_policy.entries.first(),
            &founder,
        )?),
        None => None,
    };
    let payload_ct = org_policy
        .current_payload
        .as_ref()
        .and_then(|p| p.get("ciphertext"))
        .and_then(Value::as_str)
        .ok_or_else(|| SyncError::protocol("org policy missing currentPayload.ciphertext"))?;
    Ok((directory_in(payload_ct, organization_id)?, verified_founder))
}

/// Resolves the founder's verified `(user_id, root_signing_key_fingerprint)` by
/// checking the organization genesis policy against `founder`.
pub(super) fn resolve_verified_founder_root<S, H, K>(
    env: &mut RosterAdmissionEnv<'_, '_, S, H, K>,
    organization_id: &str,
    founder: &OrganizationFounderPin,
) -> Result<(String, String), SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let mut signers = Vec::new();
    let org_policy = fetch_and_verify_staged_policy(
        env,
        &mut signers,
        &StagedPolicyQuery {
            principal_type: "organization",
            principal_id: organization_id,
            pinned_state_hash: None,
            external_authority: None,
        },
    )?;
    verify_org_genesis_founder(env, org_policy.entries.first(), founder)
}

/// The state that `directory` names for a group.
fn named_state<'a>(directory: &'a OrganizationAuthorityDescriptor, id: &str) -> Option<&'a str> {
    let head = directory.group_heads.iter().find(|h| h.principal_id == id);
    head.map(|head| head.state_hash.as_str())
}

fn has_state(policy: &VerifiedStagedPolicy, hash: Option<&str>) -> bool {
    let mut hashes = policy
        .entries
        .iter()
        .map(|it| it.state_opt().and_then(VerifiedPolicyState::state_hash_opt));
    hash.is_some() && hashes.any(|it| it == hash)
}

/// Reads the `Members` group of `directory`, the organization's signed policy. The
/// history has to contain the state that the policy names and may go further.
/// `asked_for` only says what to fetch: whoever runs the server chose it, and
/// every state of another history can be signed as well.
fn read_members<S, H, K>(
    env: &mut RosterAdmissionEnv<'_, '_, S, H, K>,
    signers: &mut Vec<PrincipalPolicySignerKey>,
    directory: &OrganizationAuthorityDescriptor,
    asked_for: Option<&str>,
    external_authority: Option<&VerifiedExternalAuthority>,
) -> Result<VerifiedStagedPolicy, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let id = &directory.member_group_id;
    let members = fetch_and_verify_staged_policy(
        env,
        signers,
        &StagedPolicyQuery {
            principal_type: "group",
            principal_id: id,
            pinned_state_hash: asked_for,
            external_authority,
        },
    )?;
    if !has_state(&members, named_state(directory, id)) {
        return Err(SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::HashMismatch,
            "Members history lacks the state that the organization's policy names",
        )));
    }
    Ok(members)
}

fn check_members_group_id(explicit: Option<&str>, member_group_id: &str) -> Result<(), SyncError> {
    if explicit.is_some_and(|id| id != member_group_id) {
        return Err(SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::Unauthorized,
            "explicit membersGroupId disagrees with organization authority descriptor",
        )));
    }
    Ok(())
}

struct MembersRetryOutput {
    members: VerifiedStagedPolicy,
    verified_founder: Option<(String, String)>,
    admins_entries: Vec<VerifiedPolicyEntry>,
    external_authority: VerifiedExternalAuthority,
}

/// Reads `Members` again at the state that the organization's newest policy names,
/// with the `Admins` that its states may cite.
fn read_members_again<S, H, K>(
    env: &mut RosterAdmissionEnv<'_, '_, S, H, K>,
    signers: &mut Vec<PrincipalPolicySignerKey>,
    organization_id: &str,
    explicit: Option<&str>,
) -> Result<MembersRetryOutput, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let (directory, verified_founder) =
        fetch_staged_org_authority_descriptor(env, signers, organization_id)?;
    check_members_group_id(explicit, &directory.member_group_id)?;
    let admins = fetch_and_verify_staged_policy(
        env,
        signers,
        &StagedPolicyQuery {
            principal_type: "group",
            principal_id: &directory.admin_group_id,
            pinned_state_hash: named_state(&directory, &directory.admin_group_id),
            external_authority: None,
        },
    )?;
    let authority = admins.build_external_authority()?;
    let members = read_members(
        env,
        signers,
        &directory,
        named_state(&directory, &directory.member_group_id),
        Some(&authority),
    )?;
    Ok(MembersRetryOutput {
        members,
        verified_founder,
        admins_entries: admins.entries,
        external_authority: authority,
    })
}

/// Resolves and cryptographically verifies the organization's `Members` group
/// history (including `Admins` external authority when needed) using staged
/// signers without writing checkpoints or pins to SQLite.
pub(super) fn load_verified_members_history<S, H, K>(
    env: &mut RosterAdmissionEnv<'_, '_, S, H, K>,
    target: &MembersHistoryTarget<'_>,
) -> Result<VerifiedMembersHistory, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    validate_path_segment(target.organization_id, "organizationId")?;
    let mut signers = target.seed_signers.to_vec();
    let (directory, mut verified_founder) =
        match held_directory(env.storage, target.organization_id)? {
            Some(held) => (held, None),
            None => {
                fetch_staged_org_authority_descriptor(env, &mut signers, target.organization_id)?
            }
        };
    check_members_group_id(target.explicit_members_group_id, &directory.member_group_id)?;
    let mut admins_entries = None;
    let mut external_authority = None;
    let members = match read_members(
        env,
        &mut signers,
        &directory,
        target.explicit_members_state_hash,
        None,
    ) {
        // Another authority can vouch for an entry, and a newer policy can name
        // the state, but neither helps against the checkpoint. A list that is only
        // older than the checkpoint has a state of the history that it belongs to.
        Err(err @ SyncError::Keying(_)) => {
            let listed = target
                .explicit_members_state_hash
                .filter(|_| is_rollback_refusal(&err));
            if contradicts_checkpoint(&err) && listed.is_none() {
                return Err(err);
            }
            // Discard any signers staged during the failed first read so they
            // cannot leak into the retry's commit set.
            env.cache.forget_staged();
            signers = target.seed_signers.to_vec();
            let retried = read_members_again(
                env,
                &mut signers,
                target.organization_id,
                target.explicit_members_group_id,
            )?;
            verified_founder = verified_founder.or(retried.verified_founder);
            admins_entries = Some(retried.admins_entries);
            external_authority = Some(retried.external_authority);
            if listed.is_some() && !has_state(&retried.members, listed) {
                return Err(err);
            }
            retried.members
        }
        first => first?,
    };
    let current_member_envelopes = members.current_member_envelopes.ok_or_else(|| {
        SyncError::protocol("Members policy history missing currentMemberEnvelopes")
    })?;
    Ok(VerifiedMembersHistory {
        member_group_id: members.head.principal_id.clone(),
        head: members.head,
        entries: members.entries,
        admins_entries,
        external_authority,
        current_projection: members.current_projection,
        current_member_envelopes,
        verified_founder,
    })
}

const fn contradicts_checkpoint(err: &SyncError) -> bool {
    is_rollback_refusal(err)
        || matches!(
            err,
            SyncError::Keying(KeyingRefusal {
                kind: KeyingRefusalKind::Verification(KeyingVerificationCode::Equivocation),
                ..
            })
        )
}

/// Reads the signed `Members` history once, however many members it vouches for.
#[derive(Debug, Clone)]
pub(super) struct RosterVouching {
    cache: StagedAdmissionCache,
    members: Option<Arc<VerifiedMembersHistory>>,
}

impl RosterVouching {
    pub(super) fn new(api_origin: &str, organization_id: &str, now_iso: &str) -> Self {
        Self {
            cache: StagedAdmissionCache::new(
                api_origin.to_owned(),
                organization_id.to_owned(),
                now_iso.to_owned(),
            ),
            members: None,
        }
    }

    /// Spares the read of a chain that the caller just read from the first link on.
    pub(super) fn know_chain(
        &mut self,
        user_id: &str,
        synced: &SyncedUserDeviceChain,
    ) -> Result<(), SyncError> {
        let chain = StagedVerifiedDeviceChain {
            history: chain_history_from_genesis(&synced.chain, &synced.advance)?,
            chain: synced.chain.clone(),
            advance: synced.advance.clone(),
        };
        self.cache.know_chain(user_id, chain);
        Ok(())
    }

    /// See [`super::roster_vouching::verify_roster_vouched_recipient`].
    pub(super) fn verify<S, H, K>(
        &mut self,
        storage: &mut S,
        client: &mut SyncHttpClient<'_, H, K>,
        input: &VerifyRosterRecipientInput<'_>,
    ) -> Result<RosterRecipientAdmission, SyncError>
    where
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        K: ClockPort + ?Sized,
    {
        if let Some(pin) =
            get_trusted_user_identity_pin(storage, self.cache.api_origin(), input.user_id)?
            && pin.provenance >= IdentityPinProvenance::Link
        {
            return Ok(RosterRecipientAdmission::Verified { pin });
        }
        let result = ask_again_if_older(|| {
            let mut env = RosterAdmissionEnv {
                storage,
                client,
                cache: &mut self.cache,
            };
            verify_roster_vouched_inner(&mut env, &mut self.members, input)
        });
        if !matches!(result, Ok(RosterRecipientAdmission::RosterVouched { .. })) {
            self.cache.forget_staged();
        }
        if let Err(err) = &result {
            record_refused_user(
                storage,
                self.cache.api_origin(),
                input.operation,
                input.organization_id,
                input.user_id,
                err,
                input.now_iso,
            );
        }
        result
    }
}

/// Records keys or signatures that were refused for a user as a security incident.
pub(super) fn record_refused_user<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    operation: &str,
    organization_id: &str,
    user_id: &str,
    err: &SyncError,
    now_iso: &str,
) {
    let code = match err {
        SyncError::Keying(refusal) => match refusal.kind {
            KeyingRefusalKind::Verification(code) => code.as_str(),
            KeyingRefusalKind::PrincipalPolicyValidation(code) => code.as_str(),
            KeyingRefusalKind::Error => "keying_error",
        },
        SyncError::Crypto(_) => "crypto_verification_failed",
        _ => return,
    };
    let _ = append_security_incident(
        storage,
        &SecurityIncidentWrite {
            trust_domain: Some(api_origin.to_owned()),
            code: code.to_owned(),
            operation: operation.to_owned(),
            object_kind: "user".to_owned(),
            object_id: Some(user_id.to_owned()),
            organization_id: Some(organization_id.to_owned()),
            evidence_hashes: tearleads_core::canonical::StringMap::new(),
            detected_at: now_iso.to_owned(),
            last_detected_at: now_iso.to_owned(),
            occurrence_count: 1,
        },
    );
}
