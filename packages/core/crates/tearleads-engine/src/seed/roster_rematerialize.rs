//! Container grant rematerialization for group principal policy commits during
//! online Continuity `--roster` seeding (`principalContainerRematerialization` parity).

use std::collections::BTreeMap;

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use zeroize::Zeroizing;

use crate::admin::http::AdminHttpClient;
use crate::admin::policy_types::{
    CurrentPrincipalPolicySnapshot, PrincipalGrantEntry, SignedPrincipalPolicyOutput,
};
use crate::sync::SyncError;
use crate::sync::http::SyncHttpClient;
use crate::sync::mutations::{
    ContainerMutationAck, ContainerMutationContext, ContainerMutationPlanHead,
    ContainerRotationPlanInput, ContainerShareRecipient, GroupPrincipalPolicyRef,
    build_container_rekey_plan, build_container_share_plan,
    parse_and_verify_container_mutation_ack, persist_acknowledged_container_mutations_atomically,
    rebase_on_deepest_ancestor, speculative_projection_from_rotation_plan,
};
use crate::sync::projections_wire::HeldProjectionCitations;

use super::SeedError;
use super::refusals_remote_helpers::fetch_verified_container_projection;
use super::roster::RosterProvisioningContext;
use super::roster_commit::commit_group_policy_with_org_successor;

/// Live sync/storage context used to rematerialize stale container grants
/// atomically inside `PUT /organizations/{org}/groups/{gid}/policy-commit`.
pub(super) struct RosterRematContext<'a, 'b, 'm, S, H, K>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    pub(super) storage: &'a mut S,
    pub(super) sync_client: &'a mut SyncHttpClient<'b, H, K>,
    pub(super) held: &'a mut HeldProjectionCitations,
    pub(super) mutation_ctx: &'a ContainerMutationContext<'m>,
    pub(super) container_projections: &'a mut BTreeMap<String, Value>,
    pub(super) known_keks: &'a mut BTreeMap<String, Zeroizing<[u8; 32]>>,
}

struct PlannedRematMutation {
    container_id: String,
    head: ContainerMutationPlanHead,
    minted_kek: Option<(String, Zeroizing<[u8; 32]>)>,
    speculative_projection: Value,
}

/// Builds a [`GroupPrincipalPolicyRef`] from a verified policy snapshot.
pub(super) fn snapshot_to_policy_ref(
    snapshot: &CurrentPrincipalPolicySnapshot,
) -> GroupPrincipalPolicyRef {
    GroupPrincipalPolicyRef {
        principal_id: snapshot.head.principal_id.clone(),
        version: snapshot.head.version,
        key_epoch: snapshot.head.key_epoch,
        state_hash: snapshot.head.state_hash.clone(),
        key_fingerprint: snapshot.head.key_fingerprint.clone(),
        encapsulation_public_key_b64: snapshot.encapsulation_public_key.clone(),
        member_user_ids: snapshot
            .projection
            .iter()
            .map(|p| p.user_id.clone())
            .collect(),
        historical_heads: Vec::new(),
    }
}

/// Builds `containerMutations` for every grant in `grants` (if any), attaches
/// them to `signed_group.request_json`, commits `{ groupPolicy, organizationPolicy }`
/// via `PUT /organizations/{org}/groups/{group_id}/policy-commit`, verifies &
/// persists container acknowledgements, and refreshes `container_projections`.
#[allow(clippy::too_many_arguments)]
pub(super) fn commit_group_policy_with_rematerialization<S, H, HA, K, C, R>(
    admin_client: &mut AdminHttpClient<'_, HA, K>,
    mut remat_opt: Option<&mut RosterRematContext<'_, '_, '_, S, H, K>>,
    crypto: &C,
    rng: &mut R,
    group_id: &str,
    prev_key_epoch: u64,
    next_policy_ref: &GroupPrincipalPolicyRef,
    grants: &[PrincipalGrantEntry],
    signed_group: &mut SignedPrincipalPolicyOutput,
    ctx: &mut RosterProvisioningContext<'_>,
) -> Result<Value, SeedError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    HA: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let (planned, merged_policies) = if !grants.is_empty()
        && let Some(remat) = remat_opt.as_deref_mut()
    {
        let merged = merge_group_policies(remat.mutation_ctx.group_policies, ctx, next_policy_ref);
        let (planned, requests) = plan_rematerialization_batch(
            remat,
            crypto,
            rng,
            prev_key_epoch,
            next_policy_ref,
            grants,
            &merged,
        )?;
        if let Some(obj) = signed_group.request_json.as_object_mut() {
            let _ = obj.insert("containerMutations".to_owned(), Value::Array(requests));
        }
        (planned, Some(merged))
    } else {
        (Vec::new(), None)
    };

    let resp =
        commit_group_policy_with_org_successor(admin_client, rng, group_id, signed_group, ctx)?;

    if !planned.is_empty()
        && let Some(remat) = remat_opt
    {
        let merged = merged_policies.unwrap_or_else(|| {
            merge_group_policies(remat.mutation_ctx.group_policies, ctx, next_policy_ref)
        });
        acknowledge_rematerialized_mutations(remat, &resp, &planned, &merged)?;
    }
    Ok(resp)
}

fn merge_group_policies(
    base: &BTreeMap<String, GroupPrincipalPolicyRef>,
    ctx: &RosterProvisioningContext<'_>,
    next_policy_ref: &GroupPrincipalPolicyRef,
) -> BTreeMap<String, GroupPrincipalPolicyRef> {
    let mut merged = base.clone();
    let _ = merged.insert(
        ctx.member_group_policy.head.principal_id.clone(),
        snapshot_to_policy_ref(&ctx.member_group_policy),
    );
    for snap in ctx.existing_custom_groups.values() {
        let _ = merged.insert(snap.head.principal_id.clone(), snapshot_to_policy_ref(snap));
    }
    let _ = merged.insert(
        next_policy_ref.principal_id.clone(),
        next_policy_ref.clone(),
    );
    merged
}

#[allow(clippy::too_many_arguments)]
fn plan_rematerialization_batch<S, H, K, C, R>(
    remat: &mut RosterRematContext<'_, '_, '_, S, H, K>,
    crypto: &C,
    rng: &mut R,
    prev_key_epoch: u64,
    next_policy_ref: &GroupPrincipalPolicyRef,
    grants: &[PrincipalGrantEntry],
    merged_policies: &BTreeMap<String, GroupPrincipalPolicyRef>,
) -> Result<(Vec<PlannedRematMutation>, Vec<Value>), SeedError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let verify_ctx = ContainerMutationContext {
        author: remat.mutation_ctx.author,
        caller_keys: remat.mutation_ctx.caller_keys,
        user_targets: remat.mutation_ctx.user_targets,
        group_policies: merged_policies,
        signer_public_keys: remat.mutation_ctx.signer_public_keys,
        now_iso: remat.mutation_ctx.now_iso,
    };
    let mut targets: Vec<(usize, String, String, Value)> = Vec::with_capacity(grants.len());
    for grant in grants {
        let proj = if let Some(cached) = remat.container_projections.get(&grant.container_id) {
            cached.clone()
        } else {
            fetch_verified_container_projection(
                remat.sync_client,
                &grant.container_id,
                remat.held,
                &verify_ctx,
            )?
        };
        let depth = proj
            .get("path")
            .and_then(Value::as_array)
            .map_or(0, Vec::len);
        targets.push((
            depth,
            grant.container_id.clone(),
            grant.access_level.clone(),
            proj,
        ));
    }
    targets.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));

    let mut temp_keks = remat.known_keks.clone();
    let mut authored_paths: Vec<Value> = Vec::with_capacity(targets.len());
    let mut planned: Vec<PlannedRematMutation> = Vec::with_capacity(targets.len());
    let mut requests: Vec<Value> = Vec::with_capacity(targets.len());

    for (_, cid, access_level, served_proj) in targets {
        let proj = rebase_on_deepest_ancestor(&served_proj, &authored_paths).unwrap_or(served_proj);
        if next_policy_ref.key_epoch == prev_key_epoch {
            let plan = build_container_share_plan(
                crypto,
                rng,
                &proj,
                &ContainerShareRecipient::Group {
                    policy: next_policy_ref,
                    access_level: &access_level,
                },
                remat.mutation_ctx.author,
                remat.mutation_ctx.caller_keys,
                merged_policies,
                &temp_keks,
                remat.mutation_ctx.now_iso,
            )?;
            let spec_proj = speculative_share_projection(&proj, &plan.head)?;
            authored_paths.push(spec_proj.clone());
            requests.push(plan.request);
            planned.push(PlannedRematMutation {
                container_id: cid,
                head: plan.head,
                minted_kek: None,
                speculative_projection: spec_proj,
            });
        } else {
            let plan = build_container_rekey_plan(
                crypto,
                rng,
                &ContainerRotationPlanInput {
                    projection: &proj,
                    keyring_entries_override: None,
                    author: remat.mutation_ctx.author,
                    caller_keys: remat.mutation_ctx.caller_keys,
                    user_targets: remat.mutation_ctx.user_targets,
                    group_policies: merged_policies,
                    known_keks: &temp_keks,
                    signed_at: remat.mutation_ctx.now_iso,
                },
            )?;
            let _ = temp_keks.insert(
                plan.container_key_epoch_id.clone(),
                plan.container_kek.clone(),
            );
            authored_paths.push(plan.writer_projection.clone());
            requests.push(plan.request);
            planned.push(PlannedRematMutation {
                container_id: cid,
                head: plan.head,
                minted_kek: Some((plan.container_key_epoch_id, plan.container_kek)),
                speculative_projection: plan.writer_projection,
            });
        }
    }
    Ok((planned, requests))
}

fn speculative_share_projection(
    previous_projection: &Value,
    head: &ContainerMutationPlanHead,
) -> Result<Value, SeedError> {
    let prev_kek = previous_projection
        .get("containerKeks")
        .and_then(Value::as_array)
        .and_then(|arr| arr.last())
        .ok_or_else(|| SyncError::Protocol("projection missing leaf containerKek".to_owned()))?;
    let ep_u64 = prev_kek
        .get("containerKeyEpoch")
        .and_then(Value::as_u64)
        .ok_or_else(|| SyncError::Protocol("leaf KEK missing containerKeyEpoch".to_owned()))?;
    let key_epoch = u32::try_from(ep_u64)
        .map_err(|_| SyncError::Protocol("leaf containerKeyEpoch exceeds u32".to_owned()))?;
    let key_epoch_id = prev_kek
        .get("containerKeyEpochId")
        .and_then(Value::as_str)
        .ok_or_else(|| SyncError::Protocol("leaf KEK missing containerKeyEpochId".to_owned()))?;
    let mut spec = speculative_projection_from_rotation_plan(
        previous_projection,
        head,
        key_epoch,
        key_epoch_id,
        None,
    )?;
    if let Some(prev_kr) = &head.previous_keyring
        && let Some(leaf_kek) = spec
            .get_mut("containerKeks")
            .and_then(Value::as_array_mut)
            .and_then(|arr| arr.last_mut())
            .and_then(Value::as_object_mut)
    {
        let _ = leaf_kek.insert("keyring".to_owned(), prev_kr.clone());
    }
    Ok(spec)
}

fn acknowledge_rematerialized_mutations<S, H, K>(
    remat: &mut RosterRematContext<'_, '_, '_, S, H, K>,
    response: &Value,
    planned: &[PlannedRematMutation],
    merged_policies: &BTreeMap<String, GroupPrincipalPolicyRef>,
) -> Result<(), SeedError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let verify_ctx = ContainerMutationContext {
        author: remat.mutation_ctx.author,
        caller_keys: remat.mutation_ctx.caller_keys,
        user_targets: remat.mutation_ctx.user_targets,
        group_policies: merged_policies,
        signer_public_keys: remat.mutation_ctx.signer_public_keys,
        now_iso: remat.mutation_ctx.now_iso,
    };
    if let Some(ack_items) = response
        .pointer("/groupPolicy/containerMutations")
        .and_then(Value::as_array)
    {
        if ack_items.len() != planned.len() {
            return Err(SeedError::Sync(SyncError::Protocol(format!(
                "group policy commit returned {} container mutation acks for {} planned mutations",
                ack_items.len(),
                planned.len()
            ))));
        }
        let mut acks: Vec<ContainerMutationAck> = Vec::with_capacity(planned.len());
        for (item, ack_json) in planned.iter().zip(ack_items.iter()) {
            acks.push(parse_and_verify_container_mutation_ack(
                &item.head, ack_json,
            )?);
        }
        let pairs: Vec<(&ContainerMutationPlanHead, &ContainerMutationAck)> = planned
            .iter()
            .zip(acks.iter())
            .map(|(item, ack)| (&item.head, ack))
            .collect();
        persist_acknowledged_container_mutations_atomically(
            remat.storage,
            &pairs,
            remat.mutation_ctx.now_iso,
        )?;
        for item in planned {
            if let Some((ep_id, kek)) = &item.minted_kek {
                let _ = remat.known_keks.insert(ep_id.clone(), kek.clone());
            }
            let refreshed = fetch_verified_container_projection(
                remat.sync_client,
                &item.container_id,
                remat.held,
                &verify_ctx,
            )?;
            let _ = remat
                .container_projections
                .insert(item.container_id.clone(), refreshed);
        }
    } else {
        for item in planned {
            if let Some((ep_id, kek)) = &item.minted_kek {
                let _ = remat.known_keks.insert(ep_id.clone(), kek.clone());
            }
            let _ = remat.container_projections.insert(
                item.container_id.clone(),
                item.speculative_projection.clone(),
            );
        }
    }
    Ok(())
}
