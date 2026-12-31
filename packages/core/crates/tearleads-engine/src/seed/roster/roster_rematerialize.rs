//! Container grant rematerialization for group principal policy commits during
//! online Continuity `--roster` seeding (`principalContainerRematerialization` parity).

use std::collections::BTreeMap;

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::checkpoints::pin_principal_policy_owner;
use zeroize::Zeroizing;

use crate::admin::http::AdminHttpClient;
use crate::admin::policy_types::{
    CurrentPrincipalPolicySnapshot, PrincipalGrantEntry, PrincipalProjectionEntry,
    SignedPrincipalPolicyOutput,
};
use crate::sync::SyncError;
use crate::sync::http::SyncHttpClient;
use crate::sync::mutations::{
    ContainerMutationAck, ContainerMutationContext, ContainerMutationPlanHead,
    ContainerRotationPlanInput, ContainerShareRecipient, GroupPrincipalPolicyRef,
    VerifiedWriterProjection, build_container_rekey_plan, build_container_share_plan,
    parse_and_verify_container_mutation_ack, persist_acknowledged_container_mutations_atomically,
};
use crate::sync::projections_wire::HeldProjectionCitations;

use super::SeedError;
use super::held_containers::current_container_projection;
use super::resilience::fetch_container_projection_warming;
use super::roster::RosterProvisioningContext;
use super::roster_admins::merge_user_targets;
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
    pub(super) group_policies:
        &'a mut tearleads_core::canonical::StringMap<GroupPrincipalPolicyRef>,
    pub(super) container_projections: &'a mut BTreeMap<String, Value>,
    pub(super) known_keks: &'a mut tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
}

impl<'a, 'b, 'm, S, H, K> RosterRematContext<'a, 'b, 'm, S, H, K>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    pub(super) fn new(
        storage: &'a mut S,
        sync_client: &'a mut SyncHttpClient<'b, H, K>,
        held: &'a mut HeldProjectionCitations,
        mutation_ctx: &'a ContainerMutationContext<'m>,
        group_policies: &'a mut tearleads_core::canonical::StringMap<GroupPrincipalPolicyRef>,
        container_projections: &'a mut BTreeMap<String, Value>,
        known_keks: &'a mut tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
    ) -> Self {
        Self {
            storage,
            sync_client,
            held,
            mutation_ctx,
            group_policies,
            container_projections,
            known_keks,
        }
    }
}

struct PlannedRematMutation {
    container_id: String,
    head: ContainerMutationPlanHead,
    minted_kek: Option<(String, Zeroizing<[u8; 32]>)>,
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
        member_identities: tearleads_core::canonical::StringMap::from_pairs(
            snapshot.projection.iter().map(|member| {
                let identity = member.identity_bundle_fingerprint.clone();
                (member.user_id.clone(), identity)
            }),
        ),
        historical_heads: Vec::new(),
    }
}

/// Records that the roster's groups are the organization's. The tool makes some of
/// them itself, and a folder that names a group without an owner is refused.
pub(super) fn pin_roster_group_owners<S: StoragePort + ?Sized>(
    storage: &mut S,
    ctx: &RosterProvisioningContext<'_>,
) -> Result<(), SeedError> {
    let custom = ctx.existing_custom_groups.values();
    for group in custom.chain([&ctx.admin_group_policy, &ctx.member_group_policy]) {
        let group_id = &group.head.principal_id;
        let _ = pin_principal_policy_owner(storage, "group", group_id, ctx.organization_id)
            .map_err(SyncError::from)?;
    }
    Ok(())
}

/// Group policy commit payload for [`commit_group_policy_with_rematerialization`].
pub(super) struct GroupPolicyRematCommit<'a> {
    pub(super) group_id: &'a str,
    pub(super) prev_key_epoch: u64,
    pub(super) next_policy_ref: &'a GroupPrincipalPolicyRef,
    pub(super) grants: &'a [PrincipalGrantEntry],
    pub(super) next_admin_projection: Option<&'a [PrincipalProjectionEntry]>,
}

/// Builds `containerMutations` for every grant in `commit.grants` (if any), attaches
/// them to `signed_group.request_json`, commits `{ groupPolicy, organizationPolicy }`
/// via `PUT /organizations/{org}/groups/{group_id}/policy-commit`, verifies &
/// persists container acknowledgements, and refreshes `container_projections`.
pub(super) fn commit_group_policy_with_rematerialization<S, H, HA, K, C, R>(
    admin_client: &mut AdminHttpClient<'_, HA, K>,
    mut remat_opt: Option<&mut RosterRematContext<'_, '_, '_, S, H, K>>,
    crypto: &C,
    rng: &mut R,
    commit: &GroupPolicyRematCommit<'_>,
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
    let (planned, merged_policies) = if !commit.grants.is_empty()
        && let Some(remat) = remat_opt.as_deref_mut()
    {
        let merged = merge_group_policies(remat.group_policies, ctx, commit.next_policy_ref);
        let merged_users =
            merge_user_targets(remat.mutation_ctx.user_targets, &ctx.known_member_targets)?;
        pin_roster_group_owners(remat.storage, ctx)?;
        let (planned, requests) =
            plan_rematerialization_batch(remat, crypto, rng, commit, &merged, &merged_users)?;
        if let Some(obj) = signed_group.request_json.as_object_mut() {
            let _ = obj.insert("containerMutations".to_owned(), Value::Array(requests));
        }
        (planned, Some(merged))
    } else {
        (Vec::new(), None)
    };

    let resp = commit_group_policy_with_org_successor(
        remat_opt.as_deref_mut().map(|r| &mut *r.storage),
        admin_client,
        rng,
        commit.group_id,
        commit.next_admin_projection,
        signed_group,
        ctx,
    )?;

    if let Some(remat) = remat_opt {
        let merged = merged_policies.unwrap_or_else(|| {
            merge_group_policies(remat.group_policies, ctx, commit.next_policy_ref)
        });
        *remat.group_policies = merged;
        if !planned.is_empty() {
            let merged_users =
                merge_user_targets(remat.mutation_ctx.user_targets, &ctx.known_member_targets)?;
            let policies_snapshot = remat.group_policies.clone();
            acknowledge_rematerialized_mutations(
                remat,
                &resp,
                &planned,
                &policies_snapshot,
                &merged_users,
            )?;
        }
    }
    Ok(resp)
}

/// Inserts `policy_ref` into `map`, merging with any earlier verified state for
/// the same principal so referenced-version replay keeps all `historical_heads`.
pub(super) fn insert_merged_policy_ref(
    map: &mut tearleads_core::canonical::StringMap<GroupPrincipalPolicyRef>,
    policy_ref: GroupPrincipalPolicyRef,
) {
    let key = policy_ref.principal_id.clone();
    if let Some(prev) = map.remove(&key) {
        let _ = map.insert(key, policy_ref.merged_with(prev));
    } else {
        let _ = map.insert(key, policy_ref);
    }
}

pub(super) fn merge_group_policies_for_ctx(
    base: &tearleads_core::canonical::StringMap<GroupPrincipalPolicyRef>,
    ctx: &RosterProvisioningContext<'_>,
) -> tearleads_core::canonical::StringMap<GroupPrincipalPolicyRef> {
    let mut merged = base.clone();
    insert_merged_policy_ref(&mut merged, snapshot_to_policy_ref(&ctx.admin_group_policy));
    insert_merged_policy_ref(
        &mut merged,
        snapshot_to_policy_ref(&ctx.member_group_policy),
    );
    for snap in ctx.existing_custom_groups.values() {
        insert_merged_policy_ref(&mut merged, snapshot_to_policy_ref(snap));
    }
    merged
}

pub(super) fn merge_group_policies_with_named(
    base: &tearleads_core::canonical::StringMap<GroupPrincipalPolicyRef>,
    by_name: &tearleads_core::canonical::StringMap<GroupPrincipalPolicyRef>,
) -> tearleads_core::canonical::StringMap<GroupPrincipalPolicyRef> {
    let mut merged = base.clone();
    for policy_ref in by_name.values() {
        insert_merged_policy_ref(&mut merged, policy_ref.clone());
    }
    merged
}

pub(super) fn merge_group_policies(
    base: &tearleads_core::canonical::StringMap<GroupPrincipalPolicyRef>,
    ctx: &RosterProvisioningContext<'_>,
    next_policy_ref: &GroupPrincipalPolicyRef,
) -> tearleads_core::canonical::StringMap<GroupPrincipalPolicyRef> {
    let mut merged = merge_group_policies_for_ctx(base, ctx);
    insert_merged_policy_ref(&mut merged, next_policy_ref.clone());
    merged
}

pub(super) fn build_remat_verify_ctx<'a>(
    base: &'a ContainerMutationContext<'a>,
    merged_users: &'a tearleads_core::canonical::StringMap<
        crate::sync::mutations::UserEncryptionTarget,
    >,
    merged_policies: &'a tearleads_core::canonical::StringMap<GroupPrincipalPolicyRef>,
) -> ContainerMutationContext<'a> {
    ContainerMutationContext {
        user_targets: merged_users,
        group_policies: merged_policies,
        unread_groups: None,
        ..*base
    }
}

fn plan_rematerialization_batch<S, H, K, C, R>(
    remat: &mut RosterRematContext<'_, '_, '_, S, H, K>,
    crypto: &C,
    rng: &mut R,
    commit: &GroupPolicyRematCommit<'_>,
    merged_policies: &tearleads_core::canonical::StringMap<GroupPrincipalPolicyRef>,
    merged_users: &tearleads_core::canonical::StringMap<
        crate::sync::mutations::UserEncryptionTarget,
    >,
) -> Result<(Vec<PlannedRematMutation>, Vec<Value>), SeedError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let verify_ctx = build_remat_verify_ctx(remat.mutation_ctx, merged_users, merged_policies);
    let mut targets: Vec<(usize, String, String, VerifiedWriterProjection)> =
        Vec::with_capacity(commit.grants.len());
    let mut warmed = None;
    for grant in commit.grants {
        let proj = current_container_projection(
            remat.storage,
            remat.sync_client,
            remat.held,
            remat.container_projections,
            &grant.container_id,
            &verify_ctx,
            &mut warmed,
        )?;
        let depth = proj.path_depth();
        targets.push((
            depth,
            grant.container_id.clone(),
            grant.access_level.clone(),
            proj,
        ));
    }
    tearleads_core::canonical::sort_stable_by(&mut targets, |a, b| {
        a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1))
    });

    let checkpoints = verify_ctx.load_checkpoints(remat.storage)?;
    let mut temp_keks = remat.known_keks.clone();
    let mut authored_paths: Vec<VerifiedWriterProjection> = Vec::with_capacity(targets.len());
    let mut planned: Vec<PlannedRematMutation> = Vec::with_capacity(targets.len());
    let mut requests: Vec<Value> = Vec::with_capacity(targets.len());

    for (_, cid, access_level, served_proj) in targets {
        let proj = served_proj.rebased_on(&authored_paths);
        if commit.next_policy_ref.key_epoch == commit.prev_key_epoch {
            let recipient = ContainerShareRecipient::Group {
                policy: commit.next_policy_ref,
                access_level: &access_level,
            };
            let plan = build_container_share_plan(
                crypto,
                rng,
                &crate::sync::mutations::ContainerSharePlanInput {
                    projection: crate::sync::mutations::ContainerProjectionWire::from_wire(
                        proj.as_value(),
                    ),
                    recipient: &recipient,
                    author: remat.mutation_ctx.author,
                    caller_keys: remat.mutation_ctx.caller_keys,
                    group_policies: merged_policies,
                    checkpoints: &checkpoints,
                    known_keks: &temp_keks,
                    signed_at: remat.mutation_ctx.now_iso,
                },
            )?;
            let spec_proj = proj.with_share_applied(&plan.head)?;
            authored_paths.push(spec_proj);
            requests.push(plan.request);
            planned.push(PlannedRematMutation {
                container_id: cid,
                head: plan.head,
                minted_kek: None,
            });
        } else {
            let plan = build_container_rekey_plan(
                crypto,
                rng,
                &ContainerRotationPlanInput {
                    projection: proj.as_value(),
                    keyring_entries_override: None,
                    author: remat.mutation_ctx.author,
                    caller_keys: remat.mutation_ctx.caller_keys,
                    user_targets: merged_users,
                    group_policies: merged_policies,
                    checkpoints: &checkpoints,
                    known_keks: &temp_keks,
                    signed_at: remat.mutation_ctx.now_iso,
                },
            )?;
            let _ = temp_keks.insert(
                plan.container_key_epoch_id.clone(),
                plan.container_kek.clone(),
            );
            authored_paths.push(VerifiedWriterProjection::from_rotation_plan(&plan));
            requests.push(plan.request);
            planned.push(PlannedRematMutation {
                container_id: cid,
                head: plan.head,
                minted_kek: Some((plan.container_key_epoch_id, plan.container_kek)),
            });
        }
    }
    Ok((planned, requests))
}

fn acknowledge_rematerialized_mutations<S, H, K>(
    remat: &mut RosterRematContext<'_, '_, '_, S, H, K>,
    response: &Value,
    planned: &[PlannedRematMutation],
    merged_policies: &tearleads_core::canonical::StringMap<GroupPrincipalPolicyRef>,
    merged_users: &tearleads_core::canonical::StringMap<
        crate::sync::mutations::UserEncryptionTarget,
    >,
) -> Result<(), SeedError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let verify_ctx = build_remat_verify_ctx(remat.mutation_ctx, merged_users, merged_policies);
    if planned.is_empty() {
        return Ok(());
    }
    let ack_items = response
        .pointer("/groupPolicy/containerMutations")
        .and_then(Value::as_array)
        .ok_or_else(|| {
            SeedError::Sync(SyncError::Protocol(format!(
                "group policy commit omitted groupPolicy.containerMutations for {} planned mutations",
                planned.len()
            )))
        })?;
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
            &item.head,
            crate::sync::mutations::ContainerMutationAckWire::from_wire(ack_json),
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
        let refreshed = fetch_container_projection_warming(
            remat.storage,
            remat.sync_client,
            remat.held,
            &item.container_id,
            &verify_ctx,
        )?
        .into_value();
        let _ = remat
            .container_projections
            .insert(item.container_id.clone(), refreshed);
    }
    Ok(())
}
