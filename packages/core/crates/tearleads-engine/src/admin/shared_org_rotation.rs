//! Rotation of a shared organization's groups after a member's key changed.
//!
//! The server does not announce that a member removed a device. An
//! administrator's install looks: it reads each member's device chain and
//! compares the key epochs with the ones that the group keys are wrapped for. A
//! run sends a limited number of requests and rotates at most one group. The
//! caller repeats it until the look is finished. Folders that are shared with a
//! member by name come after the groups ([`super::shared_org_rotation_direct`]).

use tearleads_core::canonical::StringSet;

use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};

use super::http::AdminHttpClient;
use super::member_key_look::{UnfinishedKeyLook, WrappedMember};
use super::personal_org_rotation::{PersonalOrgRotationActor, PersonalOrgRotationEffects};
use super::personal_org_rotation_rekey::rotate_one_personal_group;
use super::personal_org_rotation_remat::{is_rotation_pending, recover_pending_rotation_journal};
use super::personal_org_rotation_trust::{
    ResolvedRotationTrust, find_group_head_hash, trust_own_devices,
};
use super::policy_types::OrganizationAuthorityDescriptor;
use super::shared_org_rotation_direct::{folders_to_read, renew_directly_shared_folders};
use super::shared_org_rotation_members::{
    Progress, admit_recipients, read_member_keys, resume_look_chains,
};
use super::shared_org_rotation_policies::{
    LoadedOrganization, load_group, load_organization, read_groups,
};
use super::shared_org_rotation_refusals::{
    KeyRefusal, finish_look_outcome, is_temporary, refuse_group, refuse_org_outcome,
};
use crate::sync::SyncError;
use crate::sync::projections_wire::HeldProjectionCitations;

/// Names a rotation in the security incidents it causes.
pub const ROTATION_OPERATION: &str = "principal.group.rotate";

/// A run begins nothing new after this many requests. One command may send 64,
/// and the rotation of a group needs some of them. The rest of the app waits
/// while a command runs.
const REQUESTS_PER_RUN: usize = 24;
/// What is left for the members after a long history of the organization.
const REQUESTS_AFTER_HISTORIES: usize = 8;
/// Hard ceiling below the 64-step remote tape limit so a look yields and
/// commits verified history before running out of steps.
const MAX_REQUESTS_PER_RUN: usize = 48;

/// How far a run of [`rotate_stale_shared_org_groups`] got.
#[derive(Debug)]
pub enum KeyLookState {
    /// Every member's key was read, and no group or folder is left with an old one.
    Finished,
    /// The caller runs the rotation again.
    Unfinished,
    /// These groups and folders keep their keys, and nothing else is left to do.
    Refused(Vec<KeyRefusal>),
}

/// Result of [`rotate_stale_shared_org_groups`].
#[derive(Debug)]
pub struct SharedOrgRotationOutcome {
    /// Groups that have a new key, including one that an earlier run committed
    /// without learning of it.
    pub rotated_group_ids: Vec<String>,
    /// Folders shared with a user by name that have a new key.
    pub renewed_folder_ids: Vec<String>,
    /// Whether the caller has to run the rotation again.
    pub state: KeyLookState,
    /// Whether this run refused a member, a group or a folder, which may be an incident.
    pub refused_now: bool,
    /// Cache/executor warming side effects.
    pub effects: PersonalOrgRotationEffects,
}

/// What stays the same during one run.
pub(super) struct RotationRun<'a> {
    pub(super) organization_id: &'a str,
    pub(super) user_id: &'a str,
    pub(super) stop_at: usize,
    pub(super) now_iso: &'a str,
    pub(super) now_epoch_ms: i64,
}

/// Whether the group's key is wrapped for a key that a member has replaced.
pub(super) fn has_outdated_member(wraps: &[WrappedMember], trust: &ResolvedRotationTrust) -> bool {
    wraps.iter().any(|wrap| {
        trust.user_targets.get(&wrap.user_id).is_some_and(|target| {
            wrap.user_key_epoch < u64::from(target.user_key_epoch)
                || (wrap.user_key_epoch == u64::from(target.user_key_epoch)
                    && wrap.member_key_fingerprint != target.key_fingerprint)
        })
    })
}

/// The groups to rotate, in order. One that was refused before is left out. A
/// group with a member whose key was refused keeps its key, and so does every
/// group if that member is an administrator, because each rotation also gives the
/// organization a new key for them.
/// `Members` comes last: the look belongs to its state and starts again after it.
fn groups_to_rotate(
    look: &UnfinishedKeyLook,
    trust: &ResolvedRotationTrust,
    descriptor: &OrganizationAuthorityDescriptor,
) -> Vec<String> {
    let knows_all = |wraps: &[WrappedMember]| {
        wraps
            .iter()
            .all(|wrap| trust.member_targets.contains_key(&wrap.user_id))
    };
    let admins = find_group_head_hash(descriptor, &descriptor.admin_group_id)
        .and_then(|state_hash| look.wraps_of(state_hash));
    if !admins.is_some_and(knows_all) {
        return Vec::new();
    }
    let (mut first, mut others, mut last) = (Vec::new(), Vec::new(), Vec::new());
    for head in &descriptor.group_heads {
        let is_stale = !look.refused_groups.contains_key(&head.state_hash)
            && look
                .wraps_of(&head.state_hash)
                .is_some_and(|wraps| knows_all(wraps) && has_outdated_member(wraps, trust));
        if is_stale {
            let turn = match &head.principal_id {
                id if *id == descriptor.admin_group_id => &mut first,
                id if *id == descriptor.member_group_id => &mut last,
                _ => &mut others,
            };
            turn.push(head.principal_id.clone());
        }
    }
    first.append(&mut others);
    first.append(&mut last);
    first
}

/// Reads what is missing and returns the groups to rotate, or `None` if the run
/// has no requests left.
fn look_for_outdated_groups<S, H, K>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    trust: &mut ResolvedRotationTrust,
    look: &mut UnfinishedKeyLook,
    run: &RotationRun<'_>,
    organization: &LoadedOrganization,
) -> Result<Option<Vec<String>>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let progress_before = look.progress_counts();
    let requests_before = client.as_sync_client().requests_sent();
    let result = (|| -> Result<Option<Vec<String>>, SyncError> {
        let descriptor = &organization.descriptor;
        if read_groups(storage, client, trust, look, run, organization)? == Progress::OutOfRequests
        {
            return Ok(None);
        }
        let mut member_ids = StringSet::new();
        for head in &descriptor.group_heads {
            for wrap in look.wraps_of(&head.state_hash).unwrap_or_default() {
                let _ = member_ids.insert(wrap.user_id.clone());
            }
        }
        if read_member_keys(storage, client, trust, look, run, &member_ids)?
            == Progress::OutOfRequests
        {
            return Ok(None);
        }
        if groups_to_rotate(look, trust, descriptor).is_empty() {
            return Ok(Some(Vec::new()));
        }
        let recipients = trust.member_targets.keys().cloned().collect();
        if admit_recipients(storage, client, trust, look, run, recipients)?
            == Progress::OutOfRequests
        {
            return Ok(None);
        }
        let groups = groups_to_rotate(look, trust, descriptor);
        if !groups.is_empty() && client.as_sync_client().requests_sent() >= run.stop_at {
            return Ok(None);
        }
        Ok(Some(groups))
    })()?;
    look.check_stall(
        progress_before,
        requests_before,
        client.as_sync_client().requests_sent(),
        result.is_none(),
    )?;
    Ok(result)
}

/// Whether another administrator changed the organization since it was read.
const fn lost_the_race(err: &SyncError) -> bool {
    matches!(err, SyncError::HttpStatus { status: 409, .. })
}

/// Outcome of trying to rotate one outdated group.
enum RotateGroupOutcome {
    Rotated,
    Refused,
    LostRace,
}

/// Gives `group_id` a new key. Returns [`RotateGroupOutcome::LostRace`] if
/// another administrator changed the organization first (so the next run starts
/// over), or [`RotateGroupOutcome::Refused`] if the group was left out.
#[allow(clippy::too_many_arguments)]
fn rotate_group<S, H, K, R, C>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held: &mut HeldProjectionCitations,
    trust: &mut ResolvedRotationTrust,
    look: &mut UnfinishedKeyLook,
    actor: &PersonalOrgRotationActor<'_>,
    run: &RotationRun<'_>,
    organization: &LoadedOrganization,
    group_id: &str,
    effects: &mut PersonalOrgRotationEffects,
) -> Result<RotateGroupOutcome, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    let descriptor = &organization.descriptor;
    let target = load_group(storage, client, trust, run, organization, group_id)?;
    let is_admins = group_id == descriptor.admin_group_id;
    let committed_before = effects.committed_requests.len();
    let rotated = rotate_one_personal_group(
        storage,
        client,
        crypto,
        rng,
        held,
        actor,
        trust,
        run.organization_id,
        &organization.summary,
        descriptor,
        &organization.admins,
        &target,
        (!is_admins).then_some(&organization.admins.head),
        run.now_iso,
        run.now_epoch_ms,
        effects,
    );
    match rotated {
        Ok(()) => {
            look.lost_a_race = false;
            Ok(RotateGroupOutcome::Rotated)
        }
        Err(err) if lost_the_race(&err) && !look.lost_a_race => {
            look.lose_race();
            Ok(RotateGroupOutcome::LostRace)
        }
        Err(err) if is_temporary(&err) => Err(err),
        Err(err) => {
            let api_origin = client.as_sync_client().api_origin().to_owned();
            // Only a rotation that did not happen may be left out.
            if effects.committed_requests.len() > committed_before
                || is_rotation_pending(storage, &api_origin, run.organization_id, actor)?
            {
                return Err(err);
            }
            let group = (group_id, target.head.state_hash.as_str());
            refuse_group(storage, &api_origin, look, run, group, err);
            Ok(RotateGroupOutcome::Refused)
        }
    }
}

/// Rotates the first group of `outdated`, or gives the folders that are shared with a
/// member by name their new keys if there is none. `outdated` is `None` if the look has
/// not read everything yet. Returns whether there is more to do.
#[allow(clippy::too_many_arguments)]
fn renew_next<S, H, K, R, C>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held: &mut HeldProjectionCitations,
    trust: &mut ResolvedRotationTrust,
    look: &mut UnfinishedKeyLook,
    actor: &PersonalOrgRotationActor<'_>,
    run: &RotationRun<'_>,
    organization: &LoadedOrganization,
    outdated: Option<&[String]>,
    effects: &mut PersonalOrgRotationEffects,
    rotated_group_ids: &mut Vec<String>,
    renewed_folder_ids: &mut Vec<String>,
) -> Result<bool, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    match outdated {
        None => Ok(true),
        Some([]) => {
            let progress = renew_directly_shared_folders(
                storage,
                client,
                crypto,
                rng,
                held,
                trust,
                look,
                actor,
                run,
                organization,
                effects,
                renewed_folder_ids,
            );
            match progress {
                Ok(progress) => Ok(progress == Progress::OutOfRequests),
                // The caller has to hear of the new keys. The next run fails again if
                // the reason is still there.
                Err(_) if !renewed_folder_ids.is_empty() => Ok(true),
                Err(err) => Err(err),
            }
        }
        Some([group_id, rest @ ..]) => {
            let outcome = rotate_group(
                storage,
                client,
                crypto,
                rng,
                held,
                trust,
                look,
                actor,
                run,
                organization,
                group_id,
                effects,
            )?;
            if matches!(outcome, RotateGroupOutcome::Rotated) {
                rotated_group_ids.push(group_id.clone());
            }
            Ok(matches!(outcome, RotateGroupOutcome::LostRace)
                || !rest.is_empty()
                || !folders_to_read(storage, trust, look, run.organization_id)?.is_empty())
        }
    }
}

/// Looks whether a group of `organization_id` is wrapped for a key that a member
/// has replaced, and rotates one such group, if the caller is an administrator.
///
/// `look` is what the earlier runs of an unfinished look read.
///
/// # Errors
/// Returns [`SyncError`] if a read failed, so that nobody takes it for a look
/// that found nothing, or if the rotation failed.
#[allow(clippy::too_many_arguments)]
#[inline(never)]
pub fn rotate_stale_shared_org_groups<S, H, K, R, C>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held: &mut HeldProjectionCitations,
    look: &mut UnfinishedKeyLook,
    actor: &PersonalOrgRotationActor<'_>,
    organization_id: &str,
    now_ms: u64,
    now_iso: &str,
) -> Result<SharedOrgRotationOutcome, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    let now_epoch_ms = i64::try_from(now_ms).unwrap_or(i64::MAX);
    let mut effects = PersonalOrgRotationEffects::default();
    let mut trust = trust_own_devices(storage, client, actor, now_iso)?;
    trust.is_shared = true;
    let recovered =
        recover_pending_rotation_journal(storage, client, actor, organization_id, &mut effects)?;
    let mut rotated_group_ids: Vec<String> = recovered.into_iter().collect();
    let organization = match load_organization(
        storage,
        client,
        &trust,
        organization_id,
        now_iso,
        now_epoch_ms,
    ) {
        Ok(organization) => organization,
        Err(err) if is_temporary(&err.error) => return Err(err.error),
        Err(err) => {
            *look = UnfinishedKeyLook::default();
            let api_origin = client.as_sync_client().api_origin().to_owned();
            return Ok(refuse_org_outcome(
                storage,
                &api_origin,
                organization_id,
                *err,
                now_iso,
                rotated_group_ids,
                effects,
            ));
        }
    };
    let descriptor = &organization.descriptor;
    if !organization
        .admins
        .member_user_ids
        .iter()
        .any(|user_id| user_id == actor.user_id)
    {
        *look = UnfinishedKeyLook::default();
        return Ok(SharedOrgRotationOutcome {
            rotated_group_ids,
            renewed_folder_ids: Vec::new(),
            state: KeyLookState::Finished,
            refused_now: false,
            effects,
        });
    }

    let api_origin = client.as_sync_client().api_origin().to_owned();
    resume_look_chains(
        storage,
        &api_origin,
        organization_id,
        descriptor,
        &mut trust,
        look,
        now_ms,
    )?;
    let run = RotationRun {
        organization_id,
        user_id: actor.user_id,
        stop_at: REQUESTS_PER_RUN
            .max(client.as_sync_client().requests_sent() + REQUESTS_AFTER_HISTORIES)
            .min(MAX_REQUESTS_PER_RUN),
        now_iso,
        now_epoch_ms,
    };
    let outdated =
        look_for_outdated_groups(storage, client, &mut trust, look, &run, &organization)?;
    let mut renewed_folder_ids = Vec::new();
    let more_to_rotate = renew_next(
        storage,
        client,
        crypto,
        rng,
        held,
        &mut trust,
        look,
        actor,
        &run,
        &organization,
        outdated.as_deref(),
        &mut effects,
        &mut rotated_group_ids,
        &mut renewed_folder_ids,
    )?;
    Ok(finish_look_outcome(
        look,
        &trust,
        descriptor,
        more_to_rotate,
        rotated_group_ids,
        renewed_folder_ids,
        effects,
    ))
}
