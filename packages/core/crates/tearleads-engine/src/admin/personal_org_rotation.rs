//! Personal-organization key rotation after device removal and surviving-device
//! auto-flush (port of `deviceRemovalRotation.ts`).

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::device_enrollments::{
    clear_pending_personal_org_rotation, get_pending_personal_org_rotation,
    get_user_device_enrollment,
};
use tearleads_core::canonical::{StringMap, StringSet};
use zeroize::Zeroizing;

use super::http::AdminHttpClient;
use super::personal_org_rotation_acks::{
    GroupRotationState, GroupRotationTarget, GroupSummaryRead, PersonalRotationRun,
    RotationProgress, should_rotate_group,
};
pub use super::personal_org_rotation_acks::{OrgRotationContext, RotationPorts};
use super::personal_org_rotation_rekey::rotate_one_personal_group;
use super::personal_org_rotation_remat::is_rotation_pending;
use super::personal_org_rotation_trust::{
    ResolvedRotationTrust, build_ext_auth_json, find_group_head_hash, load_group_summary,
    load_org_and_descriptor, refresh_own_devices, trust_own_devices,
};
use super::policy_history::VerifiedPrincipalHistorySummary;
use super::policy_journal_settlement::resend_before_rotation;
use super::policy_mutations::OrganizationAuthorityDescriptor;
use super::policy_snapshot::parse_snapshot_from_summary;
use crate::auth::device_enrollment::decode_key_epoch_secrets;
use crate::sync::SyncError;
use crate::sync::ids::{OrganizationId, PrincipalId, StateHash};
use crate::sync::mutations::{
    CODE_CARRIED_REKEY_STAGE_LIMIT_REACHED, CODE_CARRIED_REKEY_STAGE_TARGET_MISMATCH,
    is_stage_overtaken_conflict,
};

/// Authenticated signing & unwrap credentials for rotating a personal organization.
pub struct PersonalOrgRotationActor<'a> {
    /// Authenticated user ID.
    pub user_id: &'a str,
    /// User's pinned root ML-DSA-87 public key (`2,592` bytes).
    pub root_signing_public_key: &'a [u8],
    /// User's pinned root ML-KEM-1024 public key (`1,568` bytes).
    pub root_recovery_public_key: &'a [u8],
    /// Artifact signer name (`"root"` or `device:<uuid>:<state_hash>`).
    pub signer_device_id: &'a str,
    /// Enrolled device UUID when signing with an enrolled device key.
    pub device_id: Option<&'a str>,
    /// Active ML-DSA-87 signing public key (`2,592` bytes).
    pub signer_signing_public_key: &'a [u8],
    /// Active ML-DSA-87 signing secret key (`4,896` bytes).
    pub signer_signing_secret_key: &'a [u8],
    /// Available user ML-KEM-1024 secret keys across epochs (`fingerprint -> 3168B sk`).
    pub user_secret_keys_by_fingerprint: StringMap<Zeroizing<Vec<u8>>>,
}

impl std::fmt::Debug for PersonalOrgRotationActor<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PersonalOrgRotationActor")
            .field("user_id", &self.user_id)
            .field("signer_device_id", &self.signer_device_id)
            .field("device_id", &self.device_id)
            .field(
                "user_key_count",
                &self.user_secret_keys_by_fingerprint.len(),
            )
            .finish_non_exhaustive()
    }
}

/// Runtime side effects produced by personal-org rotation so callers (e.g.
/// `WasmSyncRuntime`) can warm `DefaultSyncLaneExecutor` and persist bundles.
#[derive(Default)]
pub struct PersonalOrgRotationEffects {
    /// Newly minted container KEKs (`containerKeyEpochId -> 32B KEK`).
    pub new_keks: StringMap<Zeroizing<[u8; 32]>>,
    /// Container IDs whose projections were mutated and should be evicted from cache.
    pub evicted_container_ids: StringSet,
    /// `(compound_request, server_response)` pairs committed for `Admins` / `Members`.
    pub committed_requests: Vec<(Value, Value)>,
    /// Whether a saved change that the server refused was settled. Whoever shows groups or
    /// notices has to look again, also if nothing was rotated.
    pub settled_change: bool,
    /// Verified signed-access side effects produced while accepting rotated projections.
    pub signed_access: crate::sync::executor::SignedAccessSideEffects,
}

impl std::fmt::Debug for PersonalOrgRotationEffects {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PersonalOrgRotationEffects")
            .field("new_kek_count", &self.new_keks.len())
            .field("evicted_container_ids", &self.evicted_container_ids)
            .field("committed_requests", &self.committed_requests.len())
            .field("settled_change", &self.settled_change)
            .finish_non_exhaustive()
    }
}

/// Result of [`rotate_personal_org_after_device_removal`].
#[derive(Debug)]
pub struct PersonalOrgRotationOutcome {
    /// `true` when both `Admins` and `Members` already satisfied `min_user_key_epoch`.
    pub skipped: bool,
    /// Whether `Admins` group was rotated.
    pub rotated_admins: bool,
    /// Whether `Members` group was rotated.
    pub rotated_members: bool,
    /// Cache/executor warming side effects.
    pub effects: PersonalOrgRotationEffects,
}

/// Result of [`flush_pending_personal_org_rotation`].
#[derive(Debug)]
pub enum PendingPersonalOrgRotationFlushOutcome {
    /// Neither a satisfied pending marker nor stale personal-org envelopes existed.
    None,
    /// Rotation completed (or cleared a satisfied marker / settled a saved change).
    Rotated {
        /// Whether `Admins` group was rotated.
        rotated_admins: bool,
        /// Whether `Members` group was rotated.
        rotated_members: bool,
        /// Cache/executor warming side effects.
        effects: PersonalOrgRotationEffects,
    },
}

struct SelectedPersonalRotations {
    cur_org: VerifiedPrincipalHistorySummary,
    cur_desc: OrganizationAuthorityDescriptor,
    cur_admins: VerifiedPrincipalHistorySummary,
    rotate_admins: bool,
    rotate_members: bool,
}

const MAX_CONFLICT_RETRIES: usize = 2;

fn is_retryable_rotation_conflict(err: &SyncError) -> bool {
    (err.is_http_status(409)
        && !err.is_conflict_with_code(CODE_CARRIED_REKEY_STAGE_LIMIT_REACHED)
        && !err.is_conflict_with_code(CODE_CARRIED_REKEY_STAGE_TARGET_MISMATCH))
        || is_stage_overtaken_conflict(err)
}

fn finish_personal_outcome(
    skipped: bool,
    progress: &RotationProgress,
    effects: PersonalOrgRotationEffects,
) -> PersonalOrgRotationOutcome {
    PersonalOrgRotationOutcome {
        skipped,
        rotated_admins: progress.admins.is_done(),
        rotated_members: progress.members.is_done(),
        effects,
    }
}

/// Rotates the user's personal organization `Admins` and `Members` reserved
/// groups (plus directory policy and all granted containers, including the
/// personal root container) when their self member envelope targets an older
/// user key epoch than `min_user_key_epoch` (or unconditionally when `None`).
///
/// # Errors
/// Returns [`SyncError`] on HTTP failure, verification refusal, or storage error.
pub fn rotate_personal_org_after_device_removal<S, H, K, R, C>(
    ports: &mut RotationPorts<'_, '_, S, H, K, R, C>,
    params: &OrgRotationContext<'_>,
    min_user_key_epoch: Option<u64>,
) -> Result<PersonalOrgRotationOutcome, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    let organization_id = params.organization_id;
    let org_id_str = organization_id.as_str();
    let now_epoch_ms = i64::try_from(params.now_ms).unwrap_or(i64::MAX);
    let mut effects = PersonalOrgRotationEffects::default();
    let mut trust = trust_own_devices(ports.storage, ports.client, params.actor, params.now_iso)?;
    let resent = resend_before_rotation(
        ports.storage,
        ports.client,
        params.actor,
        org_id_str,
        &mut effects,
    )?;

    let (mut cur_org, mut cur_desc, mut cur_admins, mut members_summary) =
        load_initial_personal_groups(
            ports.storage,
            ports.client,
            &trust,
            organization_id,
            params.now_iso,
            now_epoch_ms,
        )?;
    let api_origin = ports.client.as_sync_client().api_origin().to_owned();
    effects.settled_change = resent.settle(
        ports.storage,
        &api_origin,
        params.actor,
        org_id_str,
        &cur_org,
        params.now_iso,
    )?;
    let mut progress = RotationProgress::from_recovered(resent.group_id.as_deref(), &cur_desc);
    let mut retries = 0;
    loop {
        let rotate_admins = !progress.admins.rotated_this_call()
            && should_rotate_group(
                &parse_snapshot_from_summary(&cur_admins)?.member_envelopes,
                params.actor.user_id,
                min_user_key_epoch,
            );
        let rotate_members = !progress.members.rotated_this_call()
            && cur_desc.member_group_id != cur_desc.admin_group_id
            && should_rotate_group(
                &parse_snapshot_from_summary(&members_summary)?.member_envelopes,
                params.actor.user_id,
                min_user_key_epoch,
            );
        if !rotate_admins && !rotate_members {
            let skipped = !progress.admins.is_done() && !progress.members.is_done();
            return Ok(finish_personal_outcome(skipped, &progress, effects));
        }
        let mut run = PersonalRotationRun {
            actor: params.actor,
            trust: &mut trust,
            organization_id,
            now_iso: params.now_iso,
            now_epoch_ms,
            effects: &mut effects,
        };
        let selected = SelectedPersonalRotations {
            cur_org,
            cur_desc,
            cur_admins,
            rotate_admins,
            rotate_members,
        };
        match execute_selected_personal_rotations(ports, &mut run, selected, &mut progress) {
            Ok(()) => return Ok(finish_personal_outcome(false, &progress, effects)),
            Err(err)
                if is_retryable_rotation_conflict(&err)
                    && retries < MAX_CONFLICT_RETRIES
                    && !is_rotation_pending(
                        ports.storage,
                        &api_origin,
                        org_id_str,
                        params.actor,
                    )? =>
            {
                retries += 1;
                trust.member_targets.clear();
                refresh_own_devices(
                    ports.storage,
                    ports.client,
                    params.actor,
                    &mut trust,
                    params.now_iso,
                )?;
                (cur_org, cur_desc, cur_admins, members_summary) = load_initial_personal_groups(
                    ports.storage,
                    ports.client,
                    &trust,
                    organization_id,
                    params.now_iso,
                    now_epoch_ms,
                )?;
            }
            Err(err) => return Err(err),
        }
    }
}

fn execute_selected_personal_rotations<S, H, K, R, C>(
    ports: &mut RotationPorts<'_, '_, S, H, K, R, C>,
    run: &mut PersonalRotationRun<'_>,
    mut selected: SelectedPersonalRotations,
    progress: &mut RotationProgress,
) -> Result<(), SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    if selected.rotate_admins {
        rotate_one_personal_group(
            ports,
            run,
            &GroupRotationTarget {
                org_summary: &selected.cur_org,
                descriptor: &selected.cur_desc,
                admins_summary: &selected.cur_admins,
                target_summary: &selected.cur_admins,
                external_authority_head: None,
            },
        )?;
        progress.admins = GroupRotationState::RotatedThisCall;
        if selected.rotate_members {
            (selected.cur_org, selected.cur_desc) = load_org_and_descriptor(
                ports.storage,
                ports.client,
                run.trust,
                run.organization_id.as_str(),
                run.now_iso,
                run.now_epoch_ms,
            )?;
            selected.cur_admins = load_group_summary(
                ports.storage,
                ports.client,
                run.trust,
                &GroupSummaryRead {
                    organization_id: run.organization_id,
                    group_id: PrincipalId::new(&selected.cur_desc.admin_group_id),
                    pinned_state_hash: find_group_head_hash(
                        &selected.cur_desc,
                        &selected.cur_desc.admin_group_id,
                    )
                    .map(StateHash::new),
                    external_authority: None,
                    now_iso: run.now_iso,
                    now_epoch_ms: run.now_epoch_ms,
                },
            )?;
        }
    }
    if selected.rotate_members {
        let latest_admins_ext = build_ext_auth_json(&selected.cur_admins);
        let latest_members = load_group_summary(
            ports.storage,
            ports.client,
            run.trust,
            &GroupSummaryRead {
                organization_id: run.organization_id,
                group_id: PrincipalId::new(&selected.cur_desc.member_group_id),
                pinned_state_hash: find_group_head_hash(
                    &selected.cur_desc,
                    &selected.cur_desc.member_group_id,
                )
                .map(StateHash::new),
                external_authority: Some(&latest_admins_ext),
                now_iso: run.now_iso,
                now_epoch_ms: run.now_epoch_ms,
            },
        )?;
        let ext_head = selected.cur_admins.head.clone();
        rotate_one_personal_group(
            ports,
            run,
            &GroupRotationTarget {
                org_summary: &selected.cur_org,
                descriptor: &selected.cur_desc,
                admins_summary: &selected.cur_admins,
                target_summary: &latest_members,
                external_authority_head: Some(&ext_head),
            },
        )?;
        progress.members = GroupRotationState::RotatedThisCall;
    }
    Ok(())
}

/// Retries any pending personal-organization rotation marker once this install
/// holds enrolled keys covering the pending epoch, and on any surviving
/// enrolled install at `current_key_epoch > 1` rotates stale personal-org
/// `Admins`/`Members` envelopes even without a local marker.
///
/// # Errors
/// Returns [`SyncError`] on HTTP failure, verification refusal, or storage error.
pub fn flush_pending_personal_org_rotation<S, H, K, R, C>(
    ports: &mut RotationPorts<'_, '_, S, H, K, R, C>,
    params: &OrgRotationContext<'_>,
    explicit_current_key_epoch: Option<u64>,
) -> Result<PendingPersonalOrgRotationFlushOutcome, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    let api_origin = ports.client.as_sync_client().api_origin().to_owned();
    let current_key_epoch = if let Some(ep) = explicit_current_key_epoch {
        ep
    } else {
        let Some(row) =
            get_user_device_enrollment(ports.storage, &api_origin, params.actor.user_id)?
        else {
            return Ok(PendingPersonalOrgRotationFlushOutcome::None);
        };
        u64::try_from(decode_key_epoch_secrets(&row.key_epoch_secrets)?.len()).unwrap_or(0)
    };
    if current_key_epoch < 1 {
        return Ok(PendingPersonalOrgRotationFlushOutcome::None);
    }
    let pending_epoch =
        get_pending_personal_org_rotation(ports.storage, &api_origin, params.actor.user_id)?
            .and_then(|v| u64::try_from(v).ok());
    let has_satisfied_pending_marker = pending_epoch.is_some_and(|p| current_key_epoch >= p);
    let should_inspect_stale_envelopes = pending_epoch.is_none() && current_key_epoch > 1;
    if !has_satisfied_pending_marker && !should_inspect_stale_envelopes {
        return Ok(PendingPersonalOrgRotationFlushOutcome::None);
    }
    let target_key_epoch = pending_epoch.map_or(current_key_epoch, |p| p.max(current_key_epoch));
    let outcome = rotate_personal_org_after_device_removal(ports, params, Some(target_key_epoch))?;
    if has_satisfied_pending_marker && let Ok(ep_i64) = i64::try_from(target_key_epoch) {
        let _ = clear_pending_personal_org_rotation(
            ports.storage,
            &api_origin,
            params.actor.user_id,
            ep_i64,
        )?;
    }
    if outcome.skipped && !has_satisfied_pending_marker && !outcome.effects.settled_change {
        return Ok(PendingPersonalOrgRotationFlushOutcome::None);
    }
    Ok(PendingPersonalOrgRotationFlushOutcome::Rotated {
        rotated_admins: outcome.rotated_admins,
        rotated_members: outcome.rotated_members,
        effects: outcome.effects,
    })
}

fn load_initial_personal_groups<S, H, K>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    trust: &ResolvedRotationTrust,
    organization_id: OrganizationId<'_>,
    now_iso: &str,
    now_epoch_ms: i64,
) -> Result<
    (
        VerifiedPrincipalHistorySummary,
        OrganizationAuthorityDescriptor,
        VerifiedPrincipalHistorySummary,
        VerifiedPrincipalHistorySummary,
    ),
    SyncError,
>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let (cur_org, cur_desc) = load_org_and_descriptor(
        storage,
        client,
        trust,
        organization_id.as_str(),
        now_iso,
        now_epoch_ms,
    )?;
    let cur_admins = load_group_summary(
        storage,
        client,
        trust,
        &GroupSummaryRead {
            organization_id,
            group_id: PrincipalId::new(&cur_desc.admin_group_id),
            pinned_state_hash: find_group_head_hash(&cur_desc, &cur_desc.admin_group_id)
                .map(StateHash::new),
            external_authority: None,
            now_iso,
            now_epoch_ms,
        },
    )?;
    let admins_ext = build_ext_auth_json(&cur_admins);
    let members_summary = if cur_desc.member_group_id == cur_desc.admin_group_id {
        cur_admins.clone()
    } else {
        load_group_summary(
            storage,
            client,
            trust,
            &GroupSummaryRead {
                organization_id,
                group_id: PrincipalId::new(&cur_desc.member_group_id),
                pinned_state_hash: find_group_head_hash(&cur_desc, &cur_desc.member_group_id)
                    .map(StateHash::new),
                external_authority: Some(&admins_ext),
                now_iso,
                now_epoch_ms,
            },
        )?
    };
    Ok((cur_org, cur_desc, cur_admins, members_summary))
}
