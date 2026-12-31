//! Rotation of a shared organization's groups after a member's key changed.
//!
//! The server only hints that a member removed a device, and nobody has to believe
//! it. An administrator's install looks: it reads each member's device chain and
//! compares the key epochs with the ones that the group keys are wrapped for. A
//! run sends a limited number of requests and rotates at most one group. The
//! caller repeats it until the look is finished. Folders that are shared with a
//! member by name come after the groups ([`super::shared_org_rotation_direct`]).

use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};

use super::http::AdminHttpClient;
use super::member_key_look::{UnfinishedKeyLook, WrappedMember};
use super::personal_org_rotation::{
    OrgRotationContext, PersonalOrgRotationActor, PersonalOrgRotationEffects, RotationPorts,
};
use super::personal_org_rotation_rekey::{
    GroupRotationTarget, PersonalRotationRun, rotate_one_personal_group,
};
use super::personal_org_rotation_remat::is_rotation_pending;
use super::personal_org_rotation_trust::{ResolvedRotationTrust, trust_own_devices};
use super::policy_journal_settlement::resend_before_rotation;
use super::shared_org_rotation_members::{Progress, resume_look_chains};
use super::shared_org_rotation_policies::{LoadedOrganization, load_group, load_organization};
use super::shared_org_rotation_refusals::{
    KeyRefusal, finish_look_outcome, refuse_group, refuse_org_outcome,
};
use crate::sync::SyncError;
use crate::sync::ids::OrganizationId;
use crate::sync::projections_wire::HeldProjectionCitations;

/// Names a rotation in the security incidents it causes.
pub const ROTATION_OPERATION: &str = "principal.group.rotate";

/// A run begins nothing new after this many requests. One command may send up
/// to `MAX_WORKFLOW_HTTP_STEPS` (128), and the rotation of a group needs some
/// of them. The rest of the app waits while a command runs.
const REQUESTS_PER_RUN: usize = 24;
/// What is left for the members after a long history of the organization.
const REQUESTS_AFTER_HISTORIES: usize = 8;
/// Hard ceiling below `MAX_WORKFLOW_HTTP_STEPS` so a look yields and commits
/// verified history before running out of steps.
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
    /// Folders shared with a user by name that have a new key, and those above them that
    /// got one first.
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

/// What a run that has read the organization gives new keys with.
pub(super) struct KeyRenewal<'a, 'c, S, H, K, R, C>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    pub(super) storage: &'a mut S,
    pub(super) client: &'a mut AdminHttpClient<'c, H, K>,
    pub(super) crypto: &'a C,
    pub(super) rng: &'a mut R,
    pub(super) held: &'a mut HeldProjectionCitations,
    pub(super) trust: &'a mut ResolvedRotationTrust,
    pub(super) look: &'a mut UnfinishedKeyLook,
    pub(super) actor: &'a PersonalOrgRotationActor<'a>,
    pub(super) run: &'a RotationRun<'a>,
    pub(super) organization: &'a LoadedOrganization,
    pub(super) effects: &'a mut PersonalOrgRotationEffects,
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

/// Whether another administrator changed the organization since it was read.
const fn lost_the_race(err: &SyncError) -> bool {
    matches!(err, SyncError::HttpStatus(http) if http.status == 409)
}

/// Outcome of trying to rotate one outdated group.
enum RotateGroupOutcome {
    Rotated,
    Refused,
    LostRace,
}

impl<S, H, K, R, C> KeyRenewal<'_, '_, S, H, K, R, C>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    /// Gives `group_id` a new key. Returns [`RotateGroupOutcome::LostRace`] if
    /// another administrator changed the organization first (so the next run starts
    /// over), or [`RotateGroupOutcome::Refused`] if the group was left out.
    fn rotate_group(&mut self, group_id: &str) -> Result<RotateGroupOutcome, SyncError> {
        let (organization, run) = (self.organization, self.run);
        let descriptor = &organization.descriptor;
        let target = load_group(
            self.storage,
            self.client,
            self.trust,
            organization,
            group_id,
            run.now_iso,
            run.now_epoch_ms,
        )?;
        let is_admins = group_id == descriptor.admin_group_id;
        let committed_before = self.effects.committed_requests.len();
        let mut ports = RotationPorts {
            storage: self.storage,
            client: self.client,
            crypto: self.crypto,
            rng: self.rng,
            held: self.held,
        };
        let mut rot_run = PersonalRotationRun {
            actor: self.actor,
            trust: self.trust,
            organization_id: OrganizationId::new(run.organization_id),
            now_iso: run.now_iso,
            now_epoch_ms: run.now_epoch_ms,
            effects: self.effects,
        };
        let rotated = rotate_one_personal_group(
            &mut ports,
            &mut rot_run,
            &GroupRotationTarget {
                org_summary: &organization.summary,
                descriptor,
                admins_summary: &organization.admins,
                target_summary: &target,
                external_authority_head: (!is_admins).then_some(&organization.admins.head),
            },
        );
        match rotated {
            Ok(()) => {
                self.look.lost_a_race = false;
                Ok(RotateGroupOutcome::Rotated)
            }
            Err(err) if lost_the_race(&err) && !self.look.lost_a_race => {
                self.look.lose_race();
                Ok(RotateGroupOutcome::LostRace)
            }
            Err(err @ SyncError::OwnDevice(_)) => Err(err),
            Err(err) if err.is_temporary() => Err(err),
            Err(err) => {
                let api_origin = self.client.as_sync_client().api_origin().to_owned();
                // Only a rotation that did not happen may be left out.
                if self.effects.committed_requests.len() > committed_before
                    || is_rotation_pending(
                        self.storage,
                        &api_origin,
                        run.organization_id,
                        self.actor,
                    )?
                {
                    return Err(err);
                }
                let group = (group_id, target.head.state_hash.as_str());
                refuse_group(self.storage, &api_origin, self.look, run, group, err);
                Ok(RotateGroupOutcome::Refused)
            }
        }
    }

    /// Goes on with the look, and returns whether there is more to do. Two runs in a row that
    /// get nowhere are an error.
    fn go_on(
        &mut self,
        rotated_group_ids: &mut Vec<String>,
        renewed_folder_ids: &mut Vec<String>,
    ) -> Result<bool, SyncError> {
        let progress_before = self.look.progress_counts();
        let requests_before = self.client.as_sync_client().requests_sent();
        let outdated = self.look_for_outdated_groups()?;
        let is_unfinished =
            self.renew_next(outdated.as_deref(), rotated_group_ids, renewed_folder_ids)?;
        self.look.check_stall(
            progress_before,
            requests_before,
            self.client.as_sync_client().requests_sent(),
            is_unfinished,
        )?;
        Ok(is_unfinished)
    }

    /// Rotates the first group of `outdated`, or gives the folders that are shared with
    /// a member by name their new keys if there is none. `outdated` is `None` if the look
    /// has not read everything yet. Returns whether there is more to do.
    fn renew_next(
        &mut self,
        outdated: Option<&[String]>,
        rotated_group_ids: &mut Vec<String>,
        renewed_folder_ids: &mut Vec<String>,
    ) -> Result<bool, SyncError> {
        let Some(outdated) = outdated else {
            return Ok(true);
        };
        let Some((group_id, rest)) = outdated.split_first() else {
            return match self.renew_directly_shared_folders(renewed_folder_ids) {
                Ok(progress) => Ok(progress == Progress::OutOfRequests),
                // The caller has to hear of the new keys. The next run fails again if
                // the reason is still there.
                Err(_) if !renewed_folder_ids.is_empty() => Ok(true),
                Err(err) => Err(err),
            };
        };
        let outcome = self.rotate_group(group_id)?;
        if matches!(outcome, RotateGroupOutcome::Rotated) {
            rotated_group_ids.push(group_id.clone());
        }
        Ok(matches!(outcome, RotateGroupOutcome::LostRace)
            || !rest.is_empty()
            || self.has_folder_work()?)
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
#[inline(never)]
pub fn rotate_stale_shared_org_groups<S, H, K, R, C>(
    ports: &mut RotationPorts<'_, '_, S, H, K, R, C>,
    look: &mut UnfinishedKeyLook,
    params: &OrgRotationContext<'_>,
) -> Result<SharedOrgRotationOutcome, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    let org_id = params.organization_id.as_str();
    let now_epoch_ms = i64::try_from(params.now_ms).unwrap_or(i64::MAX);
    let mut effects = PersonalOrgRotationEffects::default();
    let mut trust = trust_own_devices(ports.storage, ports.client, params.actor, params.now_iso)?;
    trust.is_shared = true;
    let resent = resend_before_rotation(
        ports.storage,
        ports.client,
        params.actor,
        org_id,
        &mut effects,
    )?;
    let rotated_group_ids: Vec<String> = resent.group_id.iter().cloned().collect();
    let api_origin = ports.client.as_sync_client().api_origin().to_owned();
    let organization = match load_organization(
        ports.storage,
        ports.client,
        &trust,
        org_id,
        params.now_iso,
        now_epoch_ms,
    ) {
        Ok(organization) => organization,
        Err(err) if err.error.is_temporary() => return Err(err.error),
        Err(err) => {
            *look = UnfinishedKeyLook::default();
            return Ok(refuse_org_outcome(
                ports.storage,
                &api_origin,
                org_id,
                *err,
                params.now_iso,
                rotated_group_ids,
                effects,
            ));
        }
    };
    effects.settled_change = resent.settle(
        ports.storage,
        &api_origin,
        params.actor,
        org_id,
        &organization.summary,
        params.now_iso,
    )?;
    let descriptor = &organization.descriptor;
    let is_admin = organization
        .admins
        .member_user_ids
        .iter()
        .any(|id| id == params.actor.user_id);
    if !is_admin {
        *look = UnfinishedKeyLook::default();
        return Ok(SharedOrgRotationOutcome {
            rotated_group_ids,
            renewed_folder_ids: Vec::new(),
            state: KeyLookState::Finished,
            refused_now: false,
            effects,
        });
    }
    resume_look_chains(
        ports.storage,
        &api_origin,
        org_id,
        descriptor,
        &mut trust,
        look,
        params.now_ms,
    )?;
    run_shared_org_look(
        ports,
        &mut trust,
        look,
        params,
        &organization,
        rotated_group_ids,
        effects,
    )
}

fn run_shared_org_look<S, H, K, R, C>(
    ports: &mut RotationPorts<'_, '_, S, H, K, R, C>,
    trust: &mut ResolvedRotationTrust,
    look: &mut UnfinishedKeyLook,
    params: &OrgRotationContext<'_>,
    organization: &LoadedOrganization,
    mut rotated_group_ids: Vec<String>,
    mut effects: PersonalOrgRotationEffects,
) -> Result<SharedOrgRotationOutcome, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    let now_epoch_ms = i64::try_from(params.now_ms).unwrap_or(i64::MAX);
    let stop_at = REQUESTS_PER_RUN
        .max(ports.client.as_sync_client().requests_sent() + REQUESTS_AFTER_HISTORIES)
        .min(MAX_REQUESTS_PER_RUN);
    let run = RotationRun {
        organization_id: params.organization_id.as_str(),
        user_id: params.actor.user_id,
        stop_at,
        now_iso: params.now_iso,
        now_epoch_ms,
    };
    let mut renewed_folder_ids = Vec::new();
    let more_to_rotate = KeyRenewal {
        storage: ports.storage,
        client: ports.client,
        crypto: ports.crypto,
        rng: ports.rng,
        held: ports.held,
        trust,
        look: &mut *look,
        actor: params.actor,
        run: &run,
        organization,
        effects: &mut effects,
    }
    .go_on(&mut rotated_group_ids, &mut renewed_folder_ids)?;
    Ok(finish_look_outcome(
        look,
        trust,
        &organization.descriptor,
        more_to_rotate,
        rotated_group_ids,
        renewed_folder_ids,
        effects,
    ))
}
