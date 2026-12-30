//! Container writer-projection verification and depth-ordered KEK rekey
//! planning for [`super::personal_org_rotation`].

use std::collections::BTreeMap;

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_core::canonical::StringSet;

use super::granted_folders::{FoldersRead, query_folders_to_rewrite, renew_returned_ancestor};
use super::http::AdminHttpClient;
use super::personal_org_rotation::{PersonalOrgRotationActor, RotationPorts};
pub(super) use super::personal_org_rotation_acks::{
    AncestorRenewalState, GroupRotationTarget, PersonalRotationRun,
};
use super::personal_org_rotation_acks::{
    SignRotatedPoliciesInput, SignedPolicyRequest, SignedRotatedPolicies,
    VerifiedRotationProjection, sorted_member_ids,
};
use super::personal_org_rotation_remat::{
    CommitRotatedGroupInput, LoadOrgGroupMapsInput, RekeyPlanState, collect_member_targets,
    commit_rotated_group_with_rekeys, load_org_group_maps, with_new_head,
};
use super::personal_org_rotation_trust::{ensure_member_targets_resolved, refresh_own_devices};
use super::policy_mutations::{
    GroupPolicyUpdateContext, OrgDirectorySuccessorInput, PrincipalSigner,
    SignedPrincipalPolicyOutput, build_organization_directory_successor_policy,
    build_rotate_group_key_policy,
};
use super::policy_snapshot::{build_group_policy_ref, parse_snapshot_from_summary};
use crate::sync::SyncError;
use crate::sync::ids::PrincipalId;
use crate::sync::mutations::{
    ContainerMutationContext, ContainerRotationPlanInput, build_container_rekey_plan,
    outdated_folder_above, path_container_ids, rebase_on_deepest_ancestor,
};
use crate::sync::projections::deletion::{GroupsNow, ProvenDeletions};
use crate::sync::recipient_checkpoints::{Recipient, RecipientCheckpoints};

/// Max behind-recipient refresh retries per group rotation.
const MAX_BEHIND_RETRIES: usize = 2;

/// Reads and verifies `ids`, omitting proven deletions from `may_be_deleted`.
pub(super) fn fetch_verified_projections<S, H, K, C, R>(
    ports: &mut RotationPorts<'_, '_, S, H, K, R, C>,
    ids: &[String],
    may_be_deleted: &StringSet,
    groups_now: Option<GroupsNow<'_>>,
    proven: &mut ProvenDeletions,
    ctx: &ContainerMutationContext<'_>,
) -> Result<BTreeMap<String, VerifiedRotationProjection>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let sync = ports.client.as_sync_client_mut();
    let FoldersRead { served, deletions } =
        query_folders_to_rewrite(ports.storage, sync, ports.held, ids, may_be_deleted)?;
    // First, as a proof can make this device read a newer state of a folder above.
    let mut verified = BTreeMap::new();
    for (id, projection) in served {
        let accepted = VerifiedRotationProjection::accept(ports.storage, ctx, projection)?;
        let _ = verified.insert(id, accepted);
    }
    deletions.prove(
        ports.storage,
        sync,
        ports.crypto,
        ports.rng,
        ports.held,
        ctx,
        groups_now,
        proven,
    )?;
    Ok(verified)
}

/// Renews any accessible ancestor above the granted folders in `served` that still cites
/// an older key of another group, before the granted folders wrap their new keys under it.
///
/// Only groups as they stand before this commit (`before`) are used. If this user
/// may not give the ancestor a new key, the rotation goes on without it.
pub(super) fn renew_returned_ancestors<S, H, K, R, C>(
    ports: &mut RotationPorts<'_, '_, S, H, K, R, C>,
    ctx: &ContainerMutationContext<'_>,
    ids: &[String],
    may_be_deleted: &StringSet,
    before: GroupsNow<'_>,
    state: &mut AncestorRenewalState<'_>,
) -> Result<(), SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    let before_ctx = ContainerMutationContext {
        group_policies: before.policies,
        ..*ctx
    };
    for id in ids {
        let Some(folder) = state.served.get(id) else {
            continue;
        };
        let path = path_container_ids(folder.as_value());
        let Some(index) = path.iter().rposition(|cid| !may_be_deleted.contains(cid)) else {
            continue;
        };
        if !renew_returned_ancestor(
            ports.storage,
            ports.client.as_sync_client_mut(),
            ports.crypto,
            ports.rng,
            ports.held,
            folder.as_value(),
            index,
            &before_ctx,
            state.known_keks,
        )? {
            continue;
        }
        state.evicted.extend(path.iter().cloned());
        *state.served = fetch_verified_projections(
            ports,
            ids,
            may_be_deleted,
            Some(before),
            state.proven,
            ctx,
        )?;
    }
    Ok(())
}

pub(super) fn plan_rekeys_for_ids<S, R, C>(
    storage: &mut S,
    crypto: &C,
    rng: &mut R,
    ctx: &ContainerMutationContext<'_>,
    ids: &[String],
    plan_state: &mut RekeyPlanState,
) -> Result<(), SyncError>
where
    S: StoragePort + ?Sized,
    R: RngPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    let checkpoints = ctx.load_checkpoints(storage)?;
    let mut sorted: Vec<(usize, &str)> = Vec::with_capacity(ids.len());
    for cid in ids {
        let proj = plan_state.projections_by_id.get(cid).ok_or_else(|| {
            SyncError::Protocol(format!("missing projection for container '{cid}'"))
        })?;
        sorted.push((proj.path_depth(), cid.as_str()));
    }
    tearleads_core::canonical::sort_stable_by(&mut sorted, |a, b| {
        a.0.cmp(&b.0).then_with(|| a.1.cmp(b.1))
    });
    for (_, cid) in sorted {
        let served = plan_state
            .projections_by_id
            .get(cid)
            .cloned()
            .ok_or_else(|| {
                SyncError::Protocol(format!("missing projection for container '{cid}'"))
            })?;
        loop {
            let proj = rebase_on_deepest_ancestor(served.as_value(), &plan_state.authored_paths)
                .map_or_else(|| served.clone(), VerifiedRotationProjection::from_authored);
            // A folder in between without a grant gets its new key first.
            let Some(above) = outdated_folder_above(proj.as_value()) else {
                plan_rekey(crypto, rng, ctx, &checkpoints, &proj, false, plan_state)?;
                break;
            };
            let above_verified = VerifiedRotationProjection::from_authored(above);
            plan_rekey(
                crypto,
                rng,
                ctx,
                &checkpoints,
                &above_verified,
                true,
                plan_state,
            )?;
        }
    }
    Ok(())
}

fn plan_rekey<R, C>(
    crypto: &C,
    rng: &mut R,
    ctx: &ContainerMutationContext<'_>,
    checkpoints: &RecipientCheckpoints,
    projection: &VerifiedRotationProjection,
    is_carried: bool,
    plan_state: &mut RekeyPlanState,
) -> Result<(), SyncError>
where
    R: RngPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    let plan = build_container_rekey_plan(
        crypto,
        rng,
        &ContainerRotationPlanInput {
            projection: projection.as_value(),
            keyring_entries_override: None,
            author: ctx.author,
            caller_keys: ctx.caller_keys,
            user_targets: ctx.user_targets,
            group_policies: ctx.group_policies,
            checkpoints,
            known_keks: &plan_state.temp_keks,
            signed_at: ctx.now_iso,
        },
    )?;
    let container_id = plan.head.container_id.clone();
    if plan_state
        .heads
        .iter()
        .any(|head| head.container_id == container_id)
    {
        return Err(SyncError::Protocol(format!(
            "container {container_id} would get two new keys in one commit"
        )));
    }
    let _ = plan_state
        .temp_keks
        .insert(plan.container_key_epoch_id.clone(), plan.container_kek);
    let _ = plan_state.projections_by_id.insert(
        container_id.clone(),
        VerifiedRotationProjection::from_authored(plan.writer_projection.clone()),
    );
    if is_carried {
        let _ = plan_state.carried_container_ids.insert(container_id);
    }
    plan_state.authored_paths.push(plan.writer_projection);
    plan_state.requests.push(plan.request);
    plan_state.heads.push(plan.head);
    Ok(())
}

/// Refreshes any candidate user (group/admin members plus an optional recipient
/// named by `RecipientBehind`) whose cached device target in `run.trust` is behind
/// `checkpoints`, then reloads `checkpoints`.
fn refresh_behind_members<S, H, K>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    run: &mut PersonalRotationRun<'_>,
    candidates: &[String],
    extra: Option<&str>,
    checkpoints: &mut RecipientCheckpoints,
) -> Result<bool, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let mut behind = Vec::new();
    for uid in candidates.iter().map(String::as_str).chain(extra) {
        let Some(target) = run.trust.user_targets.get(uid) else {
            continue;
        };
        if matches!(
            checkpoints.check_target(target),
            Err(SyncError::RecipientBehind(_))
        ) && !behind.iter().any(|seen| seen == uid)
        {
            behind.push(uid.to_owned());
        }
    }
    if behind.is_empty() {
        return Ok(false);
    }
    if behind.iter().any(|uid| uid == run.actor.user_id) {
        refresh_own_devices(storage, client, run.actor, run.trust, run.now_iso)?;
    }
    behind.retain(|uid| uid != run.actor.user_id);
    for uid in &behind {
        let _ = run.trust.member_targets.remove(uid);
    }
    ensure_member_targets_resolved(
        storage,
        client,
        run.organization_id.as_str(),
        run.trust,
        &behind,
        run.now_iso,
    )?;
    *checkpoints =
        RecipientCheckpoints::load_with_identities_for_org(storage, run.organization_id.as_str())?;
    Ok(true)
}

fn sign_rotated_policies<R: RngPort + ?Sized>(
    rng: &mut R,
    actor: &PersonalOrgRotationActor<'_>,
    checkpoints: RecipientCheckpoints,
    input: &SignRotatedPoliciesInput<'_>,
) -> Result<SignedRotatedPolicies, SyncError> {
    let signer = PrincipalSigner {
        user_id: actor.user_id,
        device_id: actor.signer_device_id,
        signing_public_key: actor.signer_signing_public_key,
        signing_secret_key: actor.signer_signing_secret_key,
        checkpoints,
    };
    let rotated: SignedPrincipalPolicyOutput = build_rotate_group_key_policy(
        rng,
        &signer,
        &GroupPolicyUpdateContext {
            current: input.target_snap,
            external_authority: input.external_authority,
            signed_at: input.now_iso,
            container_mutations: None,
        },
        input.target_member_targets,
    )?;
    let next_enc_pk = rotated
        .request_json
        .pointer("/state/encapsulationPublicKey")
        .and_then(Value::as_str)
        .ok_or_else(|| SyncError::protocol("rotated group policy missing encapsulationPublicKey"))?
        .to_owned();
    let org_policy = build_organization_directory_successor_policy(
        rng,
        &signer,
        &OrgDirectorySuccessorInput {
            current: input.org_snap,
            next_descriptor: &with_new_head(input.descriptor, &rotated.head),
            admin_projection: &input.admins_snap.projection,
            admin_targets: input.admin_targets,
            signer_encryption_secret_key: None,
            signed_at: input.now_iso,
        },
    )?;
    let group_policy_req = SignedPolicyRequest::from_signed_output(&rotated);
    let org_policy_req = SignedPolicyRequest::from_signed_output(&org_policy);
    Ok(SignedRotatedPolicies {
        rotated_head: rotated.head,
        rotated_group_sk: rotated.principal_secret_key,
        next_enc_pk,
        group_policy_req,
        org_policy_req,
    })
}

/// Gives one group a new key. The policy is signed a second time if the group can give up
/// the grant of a deleted folder, which only reading its folders shows.
pub(super) fn rotate_one_personal_group<S, H, K, R, C>(
    ports: &mut RotationPorts<'_, '_, S, H, K, R, C>,
    run: &mut PersonalRotationRun<'_>,
    target: &GroupRotationTarget<'_>,
) -> Result<(), SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    let org_snap = parse_snapshot_from_summary(target.org_summary)?;
    let admins_snap = parse_snapshot_from_summary(target.admins_summary)?;
    let mut target_snap = parse_snapshot_from_summary(target.target_summary)?;
    let member_ids = sorted_member_ids(&target_snap, &admins_snap);
    ensure_member_targets_resolved(
        ports.storage,
        ports.client,
        run.organization_id.as_str(),
        run.trust,
        &member_ids,
        run.now_iso,
    )?;

    let mut target_member_targets = collect_member_targets(run.trust, &target_snap.projection)?;
    let mut admin_targets = collect_member_targets(run.trust, &admins_snap.projection)?;
    let (mut behind_retries, mut behind_user) = (0_usize, None::<String>);
    loop {
        let mut checkpoints = RecipientCheckpoints::load_with_identities_for_org(
            ports.storage,
            run.organization_id.as_str(),
        )?;
        let extra_user = behind_user.take();
        if refresh_behind_members(
            ports.storage,
            ports.client,
            run,
            &member_ids,
            extra_user.as_deref(),
            &mut checkpoints,
        )? {
            target_member_targets = collect_member_targets(run.trust, &target_snap.projection)?;
            admin_targets = collect_member_targets(run.trust, &admins_snap.projection)?;
        }
        let signed = sign_rotated_policies(
            ports.rng,
            run.actor,
            checkpoints,
            &SignRotatedPoliciesInput {
                org_snap: &org_snap,
                admins_snap: &admins_snap,
                target_snap: &target_snap,
                descriptor: target.descriptor,
                external_authority: target.external_authority_head,
                target_member_targets: &target_member_targets,
                admin_targets: &admin_targets,
                now_iso: run.now_iso,
            },
        )?;
        let (caller_keys, group_policies) = load_org_group_maps(
            ports.storage,
            ports.client,
            run.trust,
            run.actor,
            LoadOrgGroupMapsInput {
                organization_id: run.organization_id,
                descriptor: target.descriptor,
                admins_summary: target.admins_summary,
                target_summary: target.target_summary,
                rotated_head: &signed.rotated_head,
                next_enc_pk: &signed.next_enc_pk,
                new_group_sk: signed.rotated_group_sk,
                now_iso: run.now_iso,
                now_epoch_ms: run.now_epoch_ms,
            },
        )?;
        let target_policy_before = build_group_policy_ref(target.target_summary, None);
        let committed_before = run.effects.committed_requests.len();
        match commit_rotated_group_with_rekeys(
            ports,
            run.actor,
            run.trust,
            CommitRotatedGroupInput {
                organization_id: run.organization_id,
                group_id: PrincipalId::new(&target_snap.head.principal_id),
                grants: &target_snap.grants,
                group_policy_req: signed.group_policy_req,
                org_policy_req: &signed.org_policy_req,
                caller_keys: &caller_keys,
                group_policies: &group_policies,
                target_policy_before: &target_policy_before,
                members_id: PrincipalId::new(&target.descriptor.member_group_id),
                now_iso: run.now_iso,
            },
            run.effects,
        ) {
            Ok(without_grant) if without_grant.is_empty() => return Ok(()),
            Ok(without_grant) => {
                // Nothing was sent; drop those grants and re-sign the group policy.
                target_snap
                    .grants
                    .retain(|g| !without_grant.contains(&g.container_id));
            }
            Err(SyncError::RecipientBehind(Recipient::User(uid)))
                if run.effects.committed_requests.len() == committed_before
                    && behind_retries < MAX_BEHIND_RETRIES =>
            {
                behind_user = Some(uid);
                behind_retries += 1;
            }
            Err(err) => return Err(err),
        }
    }
}
