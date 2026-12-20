//! Projection batch fetching and container-mutation planning for the containers
//! a group commit rewrites.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::Value;
use tearleads_core::canonical::StringMap;
use tearleads_engine::admin::group_commit::MemberEnrolment;
use tearleads_engine::admin::http::AdminHttpClient;
use tearleads_engine::admin::policy_mutations::PrincipalGrantEntry;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::device_chain::SyncedUserDeviceChain;
use tearleads_engine::sync::mutations::{
    CallerUnwrapKeys, ContainerMutationAuthor, ContainerMutationContext, ContainerMutationPlanHead,
    ContainerRotationPlanInput, ContainerShareRecipient, GroupPrincipalPolicyRef,
    MAX_ROTATION_CONTAINER_REKEYS, UserEncryptionTarget, build_container_rekey_plan,
    build_container_revoke_plan, build_container_share_plan, check_unread_people_of_folders,
    is_missing_projection_signer, rebase_on_deepest_ancestor,
    speculative_projection_from_rotation_plan,
};
use tearleads_engine::sync::projections::query_container_writer_projections;
use tearleads_engine::sync::projections_wire::{
    DecodedContainerProjectionItem, HeldProjectionCitations,
};
use tearleads_engine::sync::recipient_checkpoints::RecipientCheckpoints;
use tearleads_engine::sync::step_projection_checkpoints::accept_container_projection;
use tearleads_engine::sync::{
    SyncError, TrustedUserChainHistory, WriterKeyMap, check_known_organization,
    warm_missing_projection_device_signers,
};
use zeroize::Zeroizing;

use crate::commands_remote_org_remat_targets::{GrantTargetOp, expand_and_sort_grant_targets};
use crate::host_bridge::{EngineHostCallbacks, FixedClock, HostRng, HostStoragePort};
use crate::sync_effects::StepHttpPort;

pub(crate) struct RematBatchState {
    pub(crate) projections_by_id: BTreeMap<String, Value>,
    pub(crate) authored_paths: Vec<Value>,
    pub(crate) rotated_container_ids: BTreeSet<String>,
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
    pub(crate) heads: Vec<ContainerMutationPlanHead>,
    pub(crate) requests: Vec<Value>,
}

/// What every container mutation of one commit is authored with.
pub(crate) struct RematMutationInputs<'a> {
    pub(crate) author: &'a ContainerMutationAuthor,
    pub(crate) user_targets: &'a StringMap<UserEncryptionTarget>,
    pub(crate) user_chain_histories: Option<&'a StringMap<TrustedUserChainHistory>>,
    pub(crate) caller_keys: &'a CallerUnwrapKeys,
    pub(crate) group_policies: &'a StringMap<GroupPrincipalPolicyRef>,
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
            signer_public_keys: signers,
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
    pub(crate) warmed_chains: &'a mut Vec<(Vec<u8>, SyncedUserDeviceChain)>,
}

fn fetch_raw_projections_batch(
    client: &mut AdminHttpClient<'_, StepHttpPort, FixedClock>,
    held: &mut HeldProjectionCitations,
    ids: &[String],
) -> Result<BTreeMap<String, Value>, SyncError> {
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
    for id in ids {
        if !out.contains_key(id) {
            return Err(SyncError::Protocol(format!(
                "container writer projection query omitted {id}"
            )));
        }
    }
    Ok(out)
}

#[allow(clippy::too_many_arguments)]
fn verify_projections_batch<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    client: &mut AdminHttpClient<'_, StepHttpPort, FixedClock>,
    ids: &[String],
    raw: &BTreeMap<String, Value>,
    signers: &mut WriterKeyMap,
    warmed_chains: &mut Vec<(Vec<u8>, SyncedUserDeviceChain)>,
    author: &ContainerMutationAuthor,
    group_policies: &StringMap<GroupPrincipalPolicyRef>,
    now_iso: &str,
) -> Result<(), SyncError> {
    let proj_refs: Vec<&Value> = ids.iter().filter_map(|id| raw.get(id)).collect();
    warm_missing_projection_device_signers(
        storage,
        client.as_sync_client_mut(),
        &proj_refs,
        None,
        signers,
        warmed_chains,
        now_iso,
    )?;
    let mut unread_signers = Vec::new();
    for id in ids {
        let projection = raw.get(id).ok_or_else(|| {
            SyncError::Protocol(format!("container writer projection query omitted {id}"))
        })?;
        match accept_container_projection(
            storage,
            projection,
            author,
            signers,
            group_policies,
            now_iso,
        ) {
            Ok(()) => {}
            Err(err) if is_missing_projection_signer(&err) => unread_signers.push(id.clone()),
            Err(err) => return Err(err),
        }
    }
    if !unread_signers.is_empty() {
        return Err(SyncError::SignersUnread(unread_signers));
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
#[inline(never)]
pub(crate) fn fetch_verified_projections_batch<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    client: &mut AdminHttpClient<'_, StepHttpPort, FixedClock>,
    held: &mut HeldProjectionCitations,
    ids: &[String],
    signers: &mut WriterKeyMap,
    warmed_chains: &mut Vec<(Vec<u8>, SyncedUserDeviceChain)>,
    author: &ContainerMutationAuthor,
    group_policies: &StringMap<GroupPrincipalPolicyRef>,
    now_iso: &str,
) -> Result<BTreeMap<String, Value>, SyncError> {
    let raw = fetch_raw_projections_batch(client, held, ids)?;
    verify_projections_batch(
        storage,
        client,
        ids,
        &raw,
        signers,
        warmed_chains,
        author,
        group_policies,
        now_iso,
    )?;
    Ok(raw)
}

pub(crate) fn speculative_share_projection(
    previous_projection: &Value,
    head: &ContainerMutationPlanHead,
) -> Result<Value, SyncError> {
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
    let mut heads = Vec::with_capacity(targets.len());
    let mut requests = Vec::with_capacity(targets.len());
    for (_, cid, op) in targets {
        let base_proj = state.projections_by_id.get(&cid).cloned().ok_or_else(|| {
            SyncError::Protocol(format!("missing projection for container '{cid}'"))
        })?;
        let proj =
            rebase_on_deepest_ancestor(&base_proj, &state.authored_paths).unwrap_or(base_proj);
        let is_revoked = target.revoked_container_id == Some(cid.as_str());
        let should_rotate =
            matches!(op, GrantTargetOp::IntermediateRekey) || is_revoked || target.key_rotated;
        if should_rotate {
            let rot_input = ContainerRotationPlanInput {
                projection: &proj,
                keyring_entries_override: None,
                author: ctx.author,
                caller_keys: ctx.caller_keys,
                user_targets: ctx.user_targets,
                group_policies: ctx.group_policies,
                checkpoints,
                known_keks: &state.temp_keks,
                signed_at: ctx.now_iso,
            };
            let plan = if is_revoked {
                build_container_revoke_plan(crypto, rng, &rot_input, "group", target.group_id)?
            } else {
                build_container_rekey_plan(crypto, rng, &rot_input)?
            };
            let _ = state
                .temp_keks
                .insert(plan.container_key_epoch_id.clone(), plan.container_kek);
            let _ = state.rotated_container_ids.insert(cid.clone());
            let _ = state
                .projections_by_id
                .insert(cid, plan.writer_projection.clone());
            state.authored_paths.push(plan.writer_projection);
            requests.push(plan.request);
            heads.push(plan.head);
        } else if let GrantTargetOp::Grant(access_level) = op {
            let plan = build_container_share_plan(
                crypto,
                rng,
                &proj,
                &ContainerShareRecipient::Group {
                    policy: policy_ref,
                    access_level,
                },
                ctx.author,
                ctx.caller_keys,
                ctx.group_policies,
                checkpoints,
                &state.temp_keks,
                ctx.now_iso,
            )?;
            let spec_proj = speculative_share_projection(&proj, &plan.head)?;
            let _ = state.projections_by_id.insert(cid, spec_proj.clone());
            state.authored_paths.push(spec_proj);
            requests.push(plan.request);
            heads.push(plan.head);
        }
    }
    Ok(PlannedGroupBatch { heads, requests })
}

#[inline(never)]
pub(crate) fn plan_member_policy_batch<H: EngineHostCallbacks>(
    rng: &mut HostRng<'_, H>,
    ctx: &ContainerMutationContext<'_>,
    checkpoints: &RecipientCheckpoints,
    state: &mut RematBatchState,
    member: &MemberEnrolment,
) -> Result<PlannedGroupBatch, SyncError> {
    // The server applies `memberPolicy` and its `containerMutations` before
    // `groupPolicy`, so they name the committed group by its head before the
    // commit.
    let before = &member.group_before_commit;
    let mut member_policies = ctx.group_policies.clone();
    let _ = member_policies.insert(before.principal_id.clone(), before.clone());
    let member_ctx = ContainerMutationContext {
        author: ctx.author,
        caller_keys: ctx.caller_keys,
        user_targets: ctx.user_targets,
        user_chain_histories: ctx.user_chain_histories,
        group_policies: &member_policies,
        signer_public_keys: ctx.signer_public_keys,
        now_iso: ctx.now_iso,
    };
    plan_group_grants_batch(
        rng,
        &member_ctx,
        checkpoints,
        state,
        &GrantBatchTarget {
            group_id: &member.group_id,
            grants: &member.grants,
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
    let mut existing: BTreeSet<String> = tearleads_core::canonical::collect_btree_set(
        batch.heads.iter().map(|h| h.container_id.clone()),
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
    if batch.heads.len() + to_fetch.len() > MAX_ROTATION_CONTAINER_REKEYS {
        return Err(SyncError::ContainerCarriedRekeyLimit);
    }
    if to_fetch.is_empty() {
        return Err(SyncError::Protocol(
            "server requested carried descendant rekeys that are already present".to_owned(),
        ));
    }
    // Fetch raw projections and validate known cross-org conflicts and placement under
    // planned rotations before warming signers, verifying signatures, or emitting SignersUnread.
    let fetched = fetch_raw_projections_batch(ports.client, ports.held, &to_fetch)?;
    let mut served_list = Vec::with_capacity(to_fetch.len());
    for cid in &to_fetch {
        let served = fetched.get(cid).ok_or_else(|| {
            SyncError::Protocol(format!("missing carried descendant projection '{cid}'"))
        })?;
        check_known_organization(ports.storage, served)?;
        let _ = rebase_on_deepest_ancestor(served, &state.authored_paths).ok_or_else(|| {
            SyncError::Protocol(format!(
                "carried descendant '{cid}' does not sit below any planned rotation"
            ))
        })?;
        served_list.push((cid, served));
    }
    verify_projections_batch(
        ports.storage,
        ports.client,
        &to_fetch,
        &fetched,
        ports.signers,
        ports.warmed_chains,
        inputs.author,
        inputs.group_policies,
        inputs.now_iso,
    )?;
    let crypto = &PureRustBulkCrypto;
    let checkpoints = inputs
        .as_ctx(ports.signers)
        .load_checkpoints(ports.storage)?;
    check_unread_people_of_folders(
        served_list.iter().map(|(_, served)| *served),
        &inputs.author.signer_user_id,
        inputs.user_targets,
        &checkpoints,
    )?;
    for (cid, served) in served_list {
        let rebased =
            rebase_on_deepest_ancestor(served, &state.authored_paths).ok_or_else(|| {
                SyncError::Protocol(format!(
                    "carried descendant '{cid}' does not sit below any planned rotation"
                ))
            })?;
        let plan = build_container_rekey_plan(
            crypto,
            ports.rng,
            &ContainerRotationPlanInput {
                projection: &rebased,
                keyring_entries_override: None,
                author: inputs.author,
                caller_keys: inputs.caller_keys,
                user_targets: inputs.user_targets,
                group_policies: inputs.group_policies,
                checkpoints: &checkpoints,
                known_keks: &state.temp_keks,
                signed_at: inputs.now_iso,
            },
        )?;
        let _ = state
            .temp_keks
            .insert(plan.container_key_epoch_id.clone(), plan.container_kek);
        state.authored_paths.push(plan.writer_projection);
        batch.requests.push(plan.request);
        batch.heads.push(plan.head);
    }
    Ok(())
}
