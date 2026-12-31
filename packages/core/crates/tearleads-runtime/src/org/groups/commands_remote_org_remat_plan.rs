//! Projection batch fetching and container-mutation planning for the containers
//! a group commit rewrites.

use std::collections::BTreeMap;

use serde_json::Value;
use tearleads_core::canonical::{StringMap, StringSet, collect_btree_map};
use tearleads_engine::admin::granted_folders::{FoldersRead, query_folders_to_rewrite};
use tearleads_engine::admin::group_commit::MemberEnrolment;
use tearleads_engine::admin::http::AdminHttpClient;
use tearleads_engine::admin::policy_mutations::PrincipalGrantEntry;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::device_chain::SyncedUserDeviceChain;
use tearleads_engine::sync::mutations::carried_rekey_stages_policy::PlannedContainerMutation;
use tearleads_engine::sync::mutations::{
    CallerUnwrapKeys, ContainerMutationAuthor, ContainerMutationContext, ContainerShareRecipient,
    GroupPrincipalPolicyRef, MAX_STAGED_CARRIED_REKEYS, UserEncryptionTarget,
    VerifiedWriterProjection, build_container_rekey_plan, build_container_revoke_plan,
    build_container_share_plan, check_served_descendant_placement, check_unread_people_of_folders,
    is_missing_projection_signer,
};
use tearleads_engine::sync::projections::deletion::{
    FolderDeletionProvePorts, GroupsNow, ProvenDeletions,
};
use tearleads_engine::sync::projections_wire::HeldProjectionCitations;
use tearleads_engine::sync::recipient_checkpoints::RecipientCheckpoints;
use tearleads_engine::sync::{
    ProjectionSignerWarmup, ProjectionWireSlice, ServedProjectionRef, SyncError,
    TrustedUserChainHistory, WriterKeyMap, check_known_organization,
    warm_missing_projection_device_signers_for_org,
};
use zeroize::Zeroizing;

use crate::host_bridge::{EngineHostCallbacks, FixedClock, HostRng, HostStoragePort};
use crate::org::groups::commands_remote_org_remat_targets::{
    GrantTargetOp, expand_and_sort_grant_targets,
};
use crate::sync::sync_effects::StepHttpPort;

pub(crate) struct RematBatchState {
    pub(crate) projections_by_id: BTreeMap<String, VerifiedWriterProjection>,
    pub(crate) authored_paths: Vec<VerifiedWriterProjection>,
    pub(crate) rotated_container_ids: StringSet,
    pub(crate) temp_keks: StringMap<Zeroizing<[u8; 32]>>,
}

pub(crate) struct GrantBatchTarget<'a> {
    pub(crate) group_id: &'a str,
    pub(crate) grants: &'a [PrincipalGrantEntry],
    pub(crate) key_rotated: bool,
    pub(crate) revoked_container_id: Option<&'a str>,
}

#[derive(Default)]
pub(crate) struct PlannedGroupBatch {
    pub(crate) mutations: Vec<PlannedContainerMutation>,
    pub(crate) carried_container_ids: StringSet,
}

/// What every container mutation of one commit is authored with.
pub(crate) struct RematMutationInputs<'a> {
    pub(crate) author: &'a ContainerMutationAuthor,
    pub(crate) user_targets: &'a StringMap<UserEncryptionTarget>,
    pub(crate) user_chain_histories: Option<&'a StringMap<TrustedUserChainHistory>>,
    pub(crate) caller_keys: &'a CallerUnwrapKeys,
    pub(crate) group_policies: &'a StringMap<GroupPrincipalPolicyRef>,
    pub(crate) signed_access_sink:
        &'a std::cell::RefCell<tearleads_engine::sync::executor::SignedAccessSideEffects>,
    pub(crate) now_iso: &'a str,
}

impl RematMutationInputs<'_> {
    pub(crate) fn as_ctx<'b>(&'b self, signers: &'b WriterKeyMap) -> ContainerMutationContext<'b> {
        ContainerMutationContext {
            author: self.author,
            caller_keys: self.caller_keys,
            user_targets: self.user_targets,
            user_chain_histories: self.user_chain_histories,
            group_policies: self.group_policies,
            unread_groups: None,
            signer_public_keys: signers,
            signed_access_sink: Some(self.signed_access_sink),
            now_iso: self.now_iso,
        }
    }
}

pub(crate) struct RematClientPorts<'a, 's, 'c, 'r, H: EngineHostCallbacks> {
    pub(crate) storage: &'a mut HostStoragePort<'s, H>,
    pub(crate) client: &'a mut AdminHttpClient<'c, StepHttpPort, FixedClock>,
    pub(crate) rng: &'a mut HostRng<'r, H>,
    pub(crate) held: &'a mut HeldProjectionCitations,
    pub(crate) signers: &'a mut WriterKeyMap,
    pub(crate) warmed_chains: &'a mut Vec<(Option<String>, Vec<u8>, SyncedUserDeviceChain)>,
}

fn warm_batch_signers<H: EngineHostCallbacks>(
    ports: &mut RematClientPorts<'_, '_, '_, '_, H>,
    inputs: &RematMutationInputs<'_>,
    ids: &[String],
    raw: &BTreeMap<String, Value>,
) -> Result<(), SyncError> {
    let proj_refs: Vec<&Value> = ids.iter().filter_map(|id| raw.get(id)).collect();
    warm_missing_projection_device_signers_for_org(
        ports.storage,
        ports.client.as_sync_client_mut(),
        ProjectionSignerWarmup {
            organization_id: Some(inputs.author.organization_id.as_str()),
            only: None,
            now_iso: inputs.now_iso,
        },
        ProjectionWireSlice::from_refs(&proj_refs),
        ports.signers,
        Some(ports.warmed_chains),
    )
}

pub(crate) fn verify_projections_batch_owned<H: EngineHostCallbacks>(
    ports: &mut RematClientPorts<'_, '_, '_, '_, H>,
    inputs: &RematMutationInputs<'_>,
    ids: &[String],
    mut raw: BTreeMap<String, Value>,
) -> Result<BTreeMap<String, VerifiedWriterProjection>, SyncError> {
    warm_batch_signers(ports, inputs, ids, &raw)?;
    let mut unread_signers = Vec::new();
    let mut verified = BTreeMap::new();
    for id in ids {
        let Some(projection) = raw.remove(id) else {
            continue;
        };
        match VerifiedWriterProjection::accept_with_side_effects(
            ports.storage,
            projection,
            inputs.author,
            ports.signers,
            inputs.group_policies,
            inputs.now_iso,
        ) {
            Ok((accepted, sa)) => {
                inputs.signed_access_sink.borrow_mut().merge(sa);
                let _ = verified.insert(id.clone(), accepted);
            }
            Err(err) if is_missing_projection_signer(&err) => unread_signers.push(id.clone()),
            Err(err) => return Err(err),
        }
    }
    if !unread_signers.is_empty() {
        return Err(SyncError::SignersUnread(unread_signers));
    }
    Ok(verified)
}

/// Reads the folders `ids` and verifies them. Leaves out one of `may_be_deleted` that was
/// deleted, and adds it to `proven` once the proof is verified. See
/// [`query_folders_to_rewrite`], and `FolderDeletions::prove` for `groups_now`.
#[inline(never)]
pub(crate) fn fetch_verified_projections_batch<H: EngineHostCallbacks>(
    ports: &mut RematClientPorts<'_, '_, '_, '_, H>,
    inputs: &RematMutationInputs<'_>,
    ids: &[String],
    may_be_deleted: &StringSet,
    groups_now: Option<GroupsNow<'_>>,
    proven: &mut ProvenDeletions,
) -> Result<BTreeMap<String, VerifiedWriterProjection>, SyncError> {
    let client = ports.client.as_sync_client_mut();
    let FoldersRead { served, deletions } =
        query_folders_to_rewrite(ports.storage, client, ports.held, ids, may_be_deleted)?;
    let raw = collect_btree_map(served);
    // First, as a proof can make this device read a newer state of a folder above.
    let verified = verify_projections_batch_owned(ports, inputs, ids, raw)?;
    let mut del_ports = FolderDeletionProvePorts {
        storage: ports.storage,
        client: ports.client.as_sync_client_mut(),
        crypto: &PureRustBulkCrypto,
        rng: ports.rng,
        held: ports.held,
    };
    let ctx = inputs.as_ctx(ports.signers);
    deletions.prove(&mut del_ports, &ctx, groups_now, proven)?;
    Ok(verified)
}

#[inline(never)]
pub(crate) fn plan_group_grants_batch<H: EngineHostCallbacks>(
    rng: &mut HostRng<'_, H>,
    ctx: &ContainerMutationContext<'_>,
    checkpoints: &RecipientCheckpoints,
    state: &mut RematBatchState,
    target: &GrantBatchTarget<'_>,
) -> Result<PlannedGroupBatch, SyncError> {
    if target.grants.is_empty() {
        return Ok(PlannedGroupBatch::default());
    }
    let policy_ref = ctx.group_policies.get(target.group_id).ok_or_else(|| {
        SyncError::Protocol(format!(
            "missing groupPolicy for rematerialized group '{}'",
            target.group_id
        ))
    })?;
    let targets = expand_and_sort_grant_targets(target, state)?;

    // Check every rotating target's direct user grants at once so all omitted users are read
    // in a single round instead of one container per retry.
    let mut rotating = Vec::new();
    for (_, cid, op) in &targets {
        let is_revoked = target.revoked_container_id == Some(cid.as_str());
        if matches!(op, GrantTargetOp::IntermediateRekey) || is_revoked || target.key_rotated {
            let base_proj = state.projections_by_id.get(cid).ok_or_else(|| {
                SyncError::Protocol(format!("missing projection for container '{cid}'"))
            })?;
            rotating.push(base_proj);
        }
    }
    check_unread_people_of_folders(
        rotating,
        &ctx.author.signer_user_id,
        ctx.user_targets,
        checkpoints,
    )?;

    let crypto = &PureRustBulkCrypto;
    let mut mutations = Vec::with_capacity(targets.len());
    let mut carried_container_ids = StringSet::new();
    for (_, cid, op) in targets {
        let base_proj = state.projections_by_id.get(&cid).cloned().ok_or_else(|| {
            SyncError::Protocol(format!("missing projection for container '{cid}'"))
        })?;
        let proj = base_proj.rebased_on(&state.authored_paths);
        let is_intermediate = matches!(op, GrantTargetOp::IntermediateRekey);
        let is_revoked = target.revoked_container_id == Some(cid.as_str());
        let should_rotate = is_intermediate || is_revoked || target.key_rotated;
        if should_rotate {
            let rot_input =
                ctx.rotation_input(proj.as_value(), None, checkpoints, &state.temp_keks);
            let plan = if is_revoked {
                build_container_revoke_plan(crypto, rng, &rot_input, "group", target.group_id)?
            } else {
                build_container_rekey_plan(crypto, rng, &rot_input)?
            };
            let verified_proj = VerifiedWriterProjection::from_rotation_plan(&plan);
            let _ = state
                .temp_keks
                .insert(plan.container_key_epoch_id.clone(), plan.container_kek);
            let _ = state.rotated_container_ids.insert(cid.clone());
            if is_intermediate {
                let _ = carried_container_ids.insert(cid.clone());
            }
            let _ = state.projections_by_id.insert(cid, verified_proj.clone());
            state.authored_paths.push(verified_proj);
            mutations.push(PlannedContainerMutation::new(plan.head, plan.request));
        } else if let GrantTargetOp::Grant(access_level) = op {
            let recipient = ContainerShareRecipient::Group {
                policy: policy_ref,
                access_level,
            };
            let plan = build_container_share_plan(
                crypto,
                rng,
                &tearleads_engine::sync::mutations::ContainerSharePlanInput::from_context(
                    tearleads_engine::sync::mutations::ContainerProjectionWire::from_wire(
                        proj.as_value(),
                    ),
                    &recipient,
                    ctx,
                    checkpoints,
                    &state.temp_keks,
                ),
            )?;
            let spec_proj = proj.with_share_applied(&plan.head)?;
            let _ = state.projections_by_id.insert(cid, spec_proj.clone());
            state.authored_paths.push(spec_proj);
            mutations.push(PlannedContainerMutation::new(plan.head, plan.request));
        }
    }
    Ok(PlannedGroupBatch {
        mutations,
        carried_container_ids,
    })
}

#[inline(never)]
pub(crate) fn plan_member_policy_batch<H: EngineHostCallbacks>(
    rng: &mut HostRng<'_, H>,
    ctx: &ContainerMutationContext<'_>,
    checkpoints: &RecipientCheckpoints,
    state: &mut RematBatchState,
    before: &GroupPrincipalPolicyRef,
    member: &MemberEnrolment,
    grants: &[PrincipalGrantEntry],
) -> Result<PlannedGroupBatch, SyncError> {
    // The server applies `memberPolicy` and its `containerMutations` before
    // `groupPolicy`, so they name the committed group by its head before the
    // commit.
    let mut member_policies = ctx.group_policies.clone();
    let _ = member_policies.insert(before.principal_id.clone(), before.clone());
    let member_ctx = ContainerMutationContext {
        group_policies: &member_policies,
        ..*ctx
    };
    plan_group_grants_batch(
        rng,
        &member_ctx,
        checkpoints,
        state,
        &GrantBatchTarget {
            group_id: &member.group_id,
            grants,
            key_rotated: member.key_rotated,
            revoked_container_id: None,
        },
    )
}

#[inline(never)]
pub(crate) fn append_carried_descendants<H: EngineHostCallbacks>(
    ports: &mut RematClientPorts<'_, '_, '_, '_, H>,
    inputs: &RematMutationInputs<'_>,
    state: &mut RematBatchState,
    required_ids: &[String],
    batch: &mut PlannedGroupBatch,
) -> Result<(), SyncError> {
    let mut existing: StringSet = tearleads_core::canonical::StringSet::from_iter(
        batch.mutations.iter().map(|m| m.head.container_id.clone()),
    );
    let mut to_fetch = Vec::new();
    for id in required_ids {
        if id.is_empty() {
            return Err(SyncError::Protocol(
                "requiredContainerIds contains empty container ID".to_owned(),
            ));
        }
        if existing.insert(id.clone()) {
            to_fetch.push(id.clone());
        }
    }
    if batch
        .carried_container_ids
        .len()
        .saturating_add(to_fetch.len())
        > MAX_STAGED_CARRIED_REKEYS
    {
        return Err(SyncError::ContainerCarriedRekeyLimit);
    }
    if to_fetch.is_empty() {
        return Err(SyncError::Protocol(
            "server requested carried descendant rekeys that are already present".to_owned(),
        ));
    }
    // Fetch raw projections and validate known cross-org conflicts and placement under
    // planned rotations before warming signers, verifying signatures, or emitting SignersUnread.
    let client = ports.client.as_sync_client_mut();
    let none_deleted = StringSet::new();
    let read =
        query_folders_to_rewrite(ports.storage, client, ports.held, &to_fetch, &none_deleted)?;
    let fetched = collect_btree_map(read.served);
    for cid in &to_fetch {
        let served = fetched.get(cid).ok_or_else(|| {
            SyncError::Protocol(format!("missing carried descendant projection '{cid}'"))
        })?;
        check_known_organization(ports.storage, ServedProjectionRef::from_wire(served))?;
        check_served_descendant_placement(
            served,
            cid,
            &inputs.author.organization_id,
            &state.authored_paths,
        )?;
    }
    let verified = verify_projections_batch_owned(ports, inputs, &to_fetch, fetched)?;
    let crypto = &PureRustBulkCrypto;
    let ctx = inputs.as_ctx(ports.signers);
    let checkpoints = ctx.load_checkpoints(ports.storage)?;
    check_unread_people_of_folders(
        to_fetch.iter().filter_map(|cid| verified.get(cid)),
        &inputs.author.signer_user_id,
        inputs.user_targets,
        &checkpoints,
    )?;
    for cid in &to_fetch {
        let served = verified.get(cid).ok_or_else(|| {
            SyncError::Protocol(format!("missing carried descendant projection '{cid}'"))
        })?;
        let rebased = served
            .try_rebased_on(&state.authored_paths)
            .ok_or_else(|| {
                SyncError::Protocol(format!(
                    "carried descendant '{cid}' does not sit below any planned rotation"
                ))
            })?;
        let rot_input =
            ctx.rotation_input(rebased.as_value(), None, &checkpoints, &state.temp_keks);
        let plan = build_container_rekey_plan(crypto, ports.rng, &rot_input)?;
        let verified_proj = VerifiedWriterProjection::from_rotation_plan(&plan);
        let _ = state
            .temp_keks
            .insert(plan.container_key_epoch_id.clone(), plan.container_kek);
        let _ = batch.carried_container_ids.insert(cid.clone());
        state.authored_paths.push(verified_proj);
        batch
            .mutations
            .push(PlannedContainerMutation::new(plan.head, plan.request));
    }
    Ok(())
}
