//! Container writer-projection verification and depth-ordered KEK rekey
//! planning for [`super::personal_org_rotation`].

use std::collections::BTreeMap;

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_core::canonical::{StringMap, StringSet, collect_btree_map};
use zeroize::Zeroizing;

use super::granted_folders::{FoldersRead, query_folders_to_rewrite, renew_returned_ancestor};
use super::http::AdminHttpClient;
use super::personal_org_rotation::{PersonalOrgRotationActor, PersonalOrgRotationEffects};
use super::personal_org_rotation_remat::{
    collect_member_targets, commit_rotated_group_with_rekeys, load_org_group_maps,
};
use super::personal_org_rotation_trust::{
    ResolvedRotationTrust, ensure_member_targets_resolved, refresh_own_devices,
};
use super::policy_history::VerifiedPrincipalHistorySummary;
use super::policy_mutations::{
    CurrentPrincipalPolicySnapshot, GroupPolicyUpdateContext, MemberEncryptionTarget,
    OrgDirectorySuccessorInput, OrganizationAuthorityDescriptor, PrincipalHeadRef, PrincipalSigner,
    SignedPrincipalPolicyOutput, build_organization_directory_successor_policy,
    build_rotate_group_key_policy,
};
use super::policy_snapshot::{build_group_policy_ref, parse_snapshot_from_summary};
use crate::sync::SyncError;
use crate::sync::mutations::{
    ContainerMutationContext, ContainerMutationPlanHead, ContainerRotationPlanInput,
    build_container_rekey_plan, outdated_folder_above, path_container_ids,
    rebase_on_deepest_ancestor,
};
use crate::sync::projections::deletion::{GroupsNow, ProvenDeletions};
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::recipient_checkpoints::{Recipient, RecipientCheckpoints};

pub(super) struct RekeyPlanState {
    pub(super) projections_by_id: BTreeMap<String, Value>,
    pub(super) authored_paths: Vec<Value>,
    pub(super) temp_keks: StringMap<Zeroizing<[u8; 32]>>,
    pub(super) heads: Vec<ContainerMutationPlanHead>,
    pub(super) requests: Vec<Value>,
}

/// Reads the folders `ids` and verifies them. Leaves out one of `may_be_deleted` that was
/// deleted, and adds it to `proven` once the proof is verified. See
/// [`query_folders_to_rewrite`], and `FolderDeletions::prove` for `groups_now`.
#[allow(clippy::too_many_arguments)]
pub(super) fn fetch_verified_projections<S, H, K, C, R>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held: &mut HeldProjectionCitations,
    ids: &[String],
    may_be_deleted: &StringSet,
    groups_now: Option<GroupsNow<'_>>,
    proven: &mut ProvenDeletions,
    ctx: &ContainerMutationContext<'_>,
) -> Result<BTreeMap<String, Value>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let FoldersRead { served, deletions } = query_folders_to_rewrite(
        storage,
        client.as_sync_client_mut(),
        held,
        ids,
        may_be_deleted,
    )?;
    // First, as a proof can make this device read a newer state of a folder above.
    for (_, projection) in &served {
        ctx.accept(storage, projection)?;
    }
    let sync_client = client.as_sync_client_mut();
    deletions.prove(
        storage,
        sync_client,
        crypto,
        rng,
        held,
        ctx,
        groups_now,
        proven,
    )?;
    Ok(collect_btree_map(served))
}

/// Renews any accessible ancestor above the granted folders in `served` that still cites
/// an older key of another group, before the granted folders wrap their new keys under it.
///
/// Only groups as they stand before this commit (`before`) are used. If this user
/// may not give the ancestor a new key, the rotation goes on without it.
#[allow(clippy::too_many_arguments)]
pub(super) fn renew_returned_ancestors<S, H, K, R, C>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held: &mut HeldProjectionCitations,
    ids: &[String],
    may_be_deleted: &StringSet,
    proven: &mut ProvenDeletions,
    ctx: &ContainerMutationContext<'_>,
    before: GroupsNow<'_>,
    served: &mut BTreeMap<String, Value>,
    known_keks: &mut StringMap<Zeroizing<[u8; 32]>>,
    evicted: &mut StringSet,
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
        let Some(folder) = served.get(id) else {
            continue;
        };
        let path = path_container_ids(folder);
        let Some(index) = path.iter().rposition(|cid| !may_be_deleted.contains(cid)) else {
            continue;
        };
        if !renew_returned_ancestor(
            storage,
            client.as_sync_client_mut(),
            crypto,
            rng,
            held,
            folder,
            index,
            &before_ctx,
            known_keks,
        )? {
            continue;
        }
        evicted.extend(path.iter().cloned());
        *served = fetch_verified_projections(
            storage,
            client,
            crypto,
            rng,
            held,
            ids,
            may_be_deleted,
            Some(before),
            proven,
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
        let depth = proj
            .get("path")
            .and_then(Value::as_array)
            .map_or(0, Vec::len);
        sorted.push((depth, cid.as_str()));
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
            let proj = rebase_on_deepest_ancestor(&served, &plan_state.authored_paths)
                .unwrap_or_else(|| served.clone());
            // A folder in between without a grant gets its new key first.
            let Some(above) = outdated_folder_above(&proj) else {
                plan_rekey(crypto, rng, ctx, &checkpoints, &proj, plan_state)?;
                break;
            };
            plan_rekey(crypto, rng, ctx, &checkpoints, &above, plan_state)?;
        }
    }
    Ok(())
}

fn plan_rekey<R, C>(
    crypto: &C,
    rng: &mut R,
    ctx: &ContainerMutationContext<'_>,
    checkpoints: &RecipientCheckpoints,
    projection: &Value,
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
            projection,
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
    let _ = plan_state
        .projections_by_id
        .insert(container_id, plan.writer_projection.clone());
    plan_state.authored_paths.push(plan.writer_projection);
    plan_state.requests.push(plan.request);
    plan_state.heads.push(plan.head);
    Ok(())
}

/// The directory of the organization once one of its groups is at `head`.
fn with_new_head(
    descriptor: &OrganizationAuthorityDescriptor,
    head: &PrincipalHeadRef,
) -> OrganizationAuthorityDescriptor {
    let mut next = descriptor.clone();
    next.group_heads
        .retain(|other| other.principal_id != head.principal_id);
    next.group_heads.push(head.clone());
    next
}

/// How many times one group rotation refreshes behind recipients after reading
/// its folders before returning [`SyncError::RecipientBehind`].
const MAX_BEHIND_RETRIES: usize = 2;

/// Refreshes any user whose cached device target in `trust` is behind
/// `checkpoints` (for example after a deletion proof warmed a newer device
/// chain), then reloads `checkpoints`.
fn refresh_behind_members<S, H, K>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    actor: &PersonalOrgRotationActor<'_>,
    trust: &mut ResolvedRotationTrust,
    checkpoints: &mut RecipientCheckpoints,
    now_iso: &str,
) -> Result<bool, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let mut behind: Vec<String> = trust
        .user_targets
        .iter()
        .filter(|(_, target)| {
            matches!(
                checkpoints.check_target(target),
                Err(SyncError::RecipientBehind(_))
            )
        })
        .map(|(uid, _)| uid.clone())
        .collect();
    if behind.is_empty() {
        return Ok(false);
    }
    if behind.iter().any(|uid| uid == actor.user_id) {
        refresh_own_devices(storage, client, actor, trust, now_iso)?;
    }
    behind.retain(|uid| uid != actor.user_id);
    for uid in &behind {
        let _ = trust.member_targets.remove(uid);
    }
    ensure_member_targets_resolved(storage, client, trust, &behind, now_iso)?;
    *checkpoints = RecipientCheckpoints::load_with_identities(storage)?;
    Ok(true)
}

#[allow(clippy::too_many_arguments)]
fn sign_rotated_policies<R: RngPort + ?Sized>(
    rng: &mut R,
    actor: &PersonalOrgRotationActor<'_>,
    checkpoints: RecipientCheckpoints,
    org_snap: &CurrentPrincipalPolicySnapshot,
    admins_snap: &CurrentPrincipalPolicySnapshot,
    target_snap: &CurrentPrincipalPolicySnapshot,
    descriptor: &OrganizationAuthorityDescriptor,
    external_authority: Option<&PrincipalHeadRef>,
    target_member_targets: &[MemberEncryptionTarget],
    admin_targets: &[MemberEncryptionTarget],
    now_iso: &str,
) -> Result<
    (
        SignedPrincipalPolicyOutput,
        String,
        SignedPrincipalPolicyOutput,
    ),
    SyncError,
> {
    let signer = PrincipalSigner {
        user_id: actor.user_id,
        device_id: actor.signer_device_id,
        signing_public_key: actor.signer_signing_public_key,
        signing_secret_key: actor.signer_signing_secret_key,
        checkpoints,
    };
    let rotated = build_rotate_group_key_policy(
        rng,
        &signer,
        &GroupPolicyUpdateContext {
            current: target_snap,
            external_authority,
            signed_at: now_iso,
            container_mutations: None,
        },
        target_member_targets,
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
            current: org_snap,
            next_descriptor: &with_new_head(descriptor, &rotated.head),
            admin_projection: &admins_snap.projection,
            admin_targets,
            signer_encryption_secret_key: None,
            signed_at: now_iso,
        },
    )?;
    Ok((rotated, next_enc_pk, org_policy))
}

/// Gives one group a new key. The policy is signed a second time if the group can give up
/// the grant of a deleted folder, which only reading its folders shows.
#[allow(clippy::too_many_arguments)]
pub(super) fn rotate_one_personal_group<S, H, K, R, C>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held: &mut HeldProjectionCitations,
    actor: &PersonalOrgRotationActor<'_>,
    trust: &mut ResolvedRotationTrust,
    organization_id: &str,
    org_summary: &VerifiedPrincipalHistorySummary,
    descriptor: &OrganizationAuthorityDescriptor,
    admins_summary: &VerifiedPrincipalHistorySummary,
    target_summary: &VerifiedPrincipalHistorySummary,
    external_authority_head: Option<&PrincipalHeadRef>,
    now_iso: &str,
    now_epoch_ms: i64,
    effects: &mut PersonalOrgRotationEffects,
) -> Result<(), SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    let org_snap = parse_snapshot_from_summary(org_summary)?;
    let admins_snap = parse_snapshot_from_summary(admins_summary)?;
    let mut target_snap = parse_snapshot_from_summary(target_summary)?;
    let mut member_ids: Vec<String> = target_snap
        .projection
        .iter()
        .chain(admins_snap.projection.iter())
        .map(|m| m.user_id.clone())
        .collect();
    tearleads_core::canonical::sort_stable(&mut member_ids);
    member_ids.dedup();
    ensure_member_targets_resolved(storage, client, trust, &member_ids, now_iso)?;

    let mut target_member_targets = collect_member_targets(trust, &target_snap.projection)?;
    let mut admin_targets = collect_member_targets(trust, &admins_snap.projection)?;
    let mut behind_retries = 0_usize;
    loop {
        // An earlier pass or group may have verified newer devices of a member.
        let mut checkpoints = RecipientCheckpoints::load_with_identities(storage)?;
        if refresh_behind_members(storage, client, actor, trust, &mut checkpoints, now_iso)? {
            target_member_targets = collect_member_targets(trust, &target_snap.projection)?;
            admin_targets = collect_member_targets(trust, &admins_snap.projection)?;
        }
        let (rotated, next_enc_pk, org_policy) = sign_rotated_policies(
            rng,
            actor,
            checkpoints,
            &org_snap,
            &admins_snap,
            &target_snap,
            descriptor,
            external_authority_head,
            &target_member_targets,
            &admin_targets,
            now_iso,
        )?;
        let (caller_keys, group_policies) = load_org_group_maps(
            storage,
            client,
            trust,
            organization_id,
            descriptor,
            admins_summary,
            target_summary,
            &rotated.head,
            &next_enc_pk,
            rotated.principal_secret_key,
            actor,
            now_iso,
            now_epoch_ms,
        )?;
        let target_policy_before = build_group_policy_ref(target_summary, None);
        let committed_before = effects.committed_requests.len();
        match commit_rotated_group_with_rekeys(
            storage,
            client,
            crypto,
            rng,
            held,
            actor,
            organization_id,
            &target_snap.head.principal_id,
            &target_snap.grants,
            rotated.request_json,
            &org_policy.request_json,
            &caller_keys,
            &group_policies,
            &target_policy_before,
            &descriptor.member_group_id,
            trust,
            now_iso,
            effects,
        ) {
            Ok(without_grant) if without_grant.is_empty() => return Ok(()),
            Ok(without_grant) => {
                // Nothing was sent. The group gives up these grants, so its policy is signed again.
                let grants = &mut target_snap.grants;
                grants.retain(|grant| !without_grant.contains(&grant.container_id));
            }
            Err(SyncError::RecipientBehind(Recipient::User(_)))
                if effects.committed_requests.len() == committed_before
                    && behind_retries < MAX_BEHIND_RETRIES =>
            {
                behind_retries += 1;
            }
            Err(err) => return Err(err),
        }
    }
}
