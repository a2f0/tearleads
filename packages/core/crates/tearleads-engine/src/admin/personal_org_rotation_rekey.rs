//! Container writer-projection verification and depth-ordered KEK rekey
//! planning for [`super::personal_org_rotation`].

use std::collections::BTreeMap;

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_core::canonical::StringMap;
use zeroize::Zeroizing;

use super::http::AdminHttpClient;
use super::personal_org_rotation::{PersonalOrgRotationActor, PersonalOrgRotationEffects};
use super::personal_org_rotation_remat::{
    collect_member_targets, commit_rotated_group_with_rekeys, load_org_group_maps,
};
use super::personal_org_rotation_trust::{ResolvedRotationTrust, ensure_member_targets_resolved};
use super::policy_history::VerifiedPrincipalHistorySummary;
use super::policy_mutations::{
    GroupPolicyUpdateContext, OrgDirectorySuccessorInput, OrganizationAuthorityDescriptor,
    PrincipalHeadRef, PrincipalMemberEnvelope, PrincipalSigner,
    build_organization_directory_successor_policy, build_rotate_group_key_policy,
};
use super::policy_snapshot::parse_snapshot_from_summary;
use super::shared_org_rotation_refusals::explain_refused_folder;
use crate::sync::SyncError;
use crate::sync::mutations::{
    ContainerMutationContext, ContainerMutationPlanHead, ContainerRotationPlanInput,
    build_container_rekey_plan, outdated_folder_above, rebase_on_deepest_ancestor,
};
use crate::sync::projections::query_container_writer_projections;
use crate::sync::projections_wire::{DecodedContainerProjectionItem, HeldProjectionCitations};
use crate::sync::recipient_checkpoints::RecipientCheckpoints;

pub(super) struct RekeyPlanState {
    pub(super) projections_by_id: BTreeMap<String, Value>,
    pub(super) authored_paths: Vec<Value>,
    pub(super) temp_keks: StringMap<Zeroizing<[u8; 32]>>,
    pub(super) heads: Vec<ContainerMutationPlanHead>,
    pub(super) requests: Vec<Value>,
}

pub(super) fn fetch_verified_projections<S, H, K>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    held: &mut HeldProjectionCitations,
    ids: &[String],
    ctx: &ContainerMutationContext<'_>,
    trust: &ResolvedRotationTrust,
) -> Result<BTreeMap<String, Value>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    if ids.is_empty() {
        return Ok(BTreeMap::new());
    }
    let batch = query_container_writer_projections(client.as_sync_client_mut(), ids, false, held)?;
    let mut out = BTreeMap::new();
    for item in batch.results {
        match item {
            DecodedContainerProjectionItem::Projection {
                container_id,
                projection,
                ..
            } => {
                ctx.accept(storage, &projection).map_err(|err| {
                    explain_refused_folder(
                        storage,
                        err,
                        &projection,
                        &ctx.author.organization_id,
                        ctx.group_policies,
                        &trust.unreadable_groups,
                    )
                })?;
                let _ = out.insert(container_id, projection);
            }
            DecodedContainerProjectionItem::Failure { failure, .. } => {
                return Err(SyncError::HttpStatus {
                    status: failure.status,
                    code: failure.code,
                    message: failure.error,
                    retry_after_ms: None,
                    body: None,
                });
            }
        }
    }
    Ok(out)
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
    let checkpoints = RecipientCheckpoints::load(storage)?;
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

pub(super) fn should_rotate_group(
    envelopes: &[PrincipalMemberEnvelope],
    user_id: &str,
    min_user_key_epoch: Option<u64>,
) -> bool {
    min_user_key_epoch.is_none_or(|min_ep| {
        envelopes
            .iter()
            .find(|e| e.user_id == user_id)
            .is_some_and(|e| e.user_key_epoch < min_ep)
    })
}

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
    let target_snap = parse_snapshot_from_summary(target_summary)?;
    let mut member_ids: Vec<String> = target_snap
        .projection
        .iter()
        .chain(admins_snap.projection.iter())
        .map(|m| m.user_id.clone())
        .collect();
    tearleads_core::canonical::sort_stable(&mut member_ids);
    member_ids.dedup();
    ensure_member_targets_resolved(storage, client, trust, &member_ids, now_iso)?;

    let target_member_targets = collect_member_targets(trust, &target_snap.projection)?;
    let admin_targets = collect_member_targets(trust, &admins_snap.projection)?;
    let signer = PrincipalSigner {
        user_id: actor.user_id,
        device_id: actor.signer_device_id,
        signing_public_key: actor.signer_signing_public_key,
        signing_secret_key: actor.signer_signing_secret_key,
        checkpoints: RecipientCheckpoints::load_with_identities(storage)?,
    };
    let rotated = build_rotate_group_key_policy(
        rng,
        &signer,
        &GroupPolicyUpdateContext {
            current: &target_snap,
            external_authority: external_authority_head,
            signed_at: now_iso,
            container_mutations: None,
        },
        &target_member_targets,
    )?;
    let next_enc_pk = rotated
        .request_json
        .pointer("/state/encapsulationPublicKey")
        .and_then(Value::as_str)
        .ok_or_else(|| SyncError::protocol("rotated group policy missing encapsulationPublicKey"))?
        .to_owned();
    let mut next_heads: Vec<PrincipalHeadRef> = descriptor
        .group_heads
        .iter()
        .filter(|h| h.principal_id != rotated.head.principal_id)
        .cloned()
        .collect();
    next_heads.push(rotated.head.clone());
    let next_descriptor = OrganizationAuthorityDescriptor {
        organization_id: descriptor.organization_id.clone(),
        admin_group_id: descriptor.admin_group_id.clone(),
        member_group_id: descriptor.member_group_id.clone(),
        group_heads: next_heads,
    };
    let org_policy = build_organization_directory_successor_policy(
        rng,
        &signer,
        &OrgDirectorySuccessorInput {
            current: &org_snap,
            next_descriptor: &next_descriptor,
            admin_projection: &admins_snap.projection,
            admin_targets: &admin_targets,
            signer_encryption_secret_key: None,
            signed_at: now_iso,
        },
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
    let _ = commit_rotated_group_with_rekeys(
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
        trust,
        now_iso,
        effects,
    )?;
    Ok(())
}
