//! Spec parsing, projection batch fetching, and container-mutation planning for
//! group policy rematerialization commits.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::Value;
use tearleads_engine::admin::http::AdminHttpClient;
use tearleads_engine::admin::policy_mutations::PrincipalGrantEntry;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::device_chain::SyncedUserDeviceChain;
use tearleads_engine::sync::mutations::{
    CallerUnwrapKeys, ContainerMutationAuthor, ContainerMutationContext, ContainerMutationPlanHead,
    ContainerRotationPlanInput, ContainerShareRecipient, GroupPrincipalPolicyRef,
    MAX_ROTATION_CONTAINER_REKEYS, UserEncryptionTarget, build_container_rekey_plan,
    build_container_revoke_plan, build_container_share_plan, rebase_on_deepest_ancestor,
    speculative_projection_from_rotation_plan, verify_container_writer_projection,
};
use tearleads_engine::sync::projections::query_container_writer_projections;
use tearleads_engine::sync::projections_wire::{
    DecodedContainerProjectionItem, HeldProjectionCitations,
};
use tearleads_engine::sync::{SyncError, WriterKeyMap, warm_missing_projection_device_signers};
use zeroize::Zeroizing;

#[cfg(test)]
use crate::commands::{opt_bool, opt_str, req_str};
#[cfg(test)]
use crate::commands_remote_containers_parse::{
    parse_author, parse_caller_keys, parse_group_policies, parse_group_policy_ref,
    parse_known_keks, parse_signer_public_keys, parse_user_targets,
};
use crate::commands_remote_org_parse::OwnedRetirementPin;
use crate::commands_remote_org_remat_targets::{GrantTargetOp, expand_and_sort_grant_targets};
use crate::host_bridge::{EngineHostCallbacks, FixedClock, HostRng, HostStoragePort};
use crate::sync_effects::StepHttpPort;

/// Optional container-grant rematerialization spec attached to a pre-authored
/// compound group policy commit.
pub(crate) struct GroupCommitRematSpec {
    pub(crate) author: ContainerMutationAuthor,
    pub(crate) caller_keys: CallerUnwrapKeys,
    pub(crate) user_targets: tearleads_core::canonical::StringMap<UserEncryptionTarget>,
    pub(crate) group_policies: tearleads_core::canonical::StringMap<GroupPrincipalPolicyRef>,
    pub(crate) signer_public_keys: tearleads_engine::sync::WriterKeyMap,
    pub(crate) known_keks: tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
    pub(crate) group_grants: Vec<PrincipalGrantEntry>,
    pub(crate) group_key_rotated: bool,
    pub(crate) revoked_container_id: Option<String>,
    pub(crate) member_group_id: Option<String>,
    pub(crate) member_grants: Vec<PrincipalGrantEntry>,
    pub(crate) member_key_rotated: bool,
    pub(crate) pre_commit_group_policy: Option<GroupPrincipalPolicyRef>,
    pub(crate) retirement_pin: Option<OwnedRetirementPin>,
}

pub(crate) struct RematBatchState {
    pub(crate) projections_by_id: BTreeMap<String, Value>,
    pub(crate) authored_paths: Vec<Value>,
    pub(crate) rotated_container_ids: BTreeSet<String>,
    pub(crate) temp_keks: tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
}

pub(crate) struct GrantBatchTarget<'a> {
    pub(crate) group_id: &'a str,
    pub(crate) grants: &'a [PrincipalGrantEntry],
    pub(crate) key_rotated: bool,
    pub(crate) revoked_container_id: Option<&'a str>,
}

pub(crate) struct PlannedGroupBatch {
    pub(crate) heads: Vec<ContainerMutationPlanHead>,
    pub(crate) requests: Vec<Value>,
}

pub(crate) struct RematMutationInputs<'a> {
    pub(crate) caller_keys: &'a CallerUnwrapKeys,
    pub(crate) group_policies: &'a tearleads_core::canonical::StringMap<GroupPrincipalPolicyRef>,
    pub(crate) remat: &'a GroupCommitRematSpec,
    pub(crate) now_iso: &'a str,
}

impl RematMutationInputs<'_> {
    pub(crate) fn as_ctx<'b>(&'b self, signers: &'b WriterKeyMap) -> ContainerMutationContext<'b> {
        ContainerMutationContext {
            author: &self.remat.author,
            caller_keys: self.caller_keys,
            user_targets: &self.remat.user_targets,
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

#[cfg(test)]
fn parse_grant_list(
    obj: &Value,
    field: &str,
) -> Result<Vec<PrincipalGrantEntry>, (&'static str, String)> {
    let Some(arr) = obj.get(field).and_then(Value::as_array) else {
        return Ok(Vec::new());
    };
    arr.iter()
        .map(|g| {
            Ok(PrincipalGrantEntry {
                container_id: req_str(g, "containerId")?.to_owned(),
                access_level: req_str(g, "accessLevel")?.to_owned(),
            })
        })
        .collect()
}

/// Parses an optional `rematerialize` block on a group commit request.
#[cfg(test)]
#[inline(never)]
pub(crate) fn parse_opt_group_remat(
    params: &Value,
) -> Result<Option<GroupCommitRematSpec>, (&'static str, String)> {
    let Some(rem) = params.get("rematerialize").filter(|v| v.is_object()) else {
        return Ok(None);
    };
    let retirement_pin = match rem.get("retirementPin") {
        None | Some(Value::Null) => None,
        Some(pin) => Some(OwnedRetirementPin {
            organization_id: req_str(pin, "organizationId")?.to_owned(),
            principal_id: req_str(pin, "principalId")?.to_owned(),
            policy_state_hash: req_str(pin, "policyStateHash")?.to_owned(),
        }),
    };
    let pre_commit_group_policy = match rem.get("preCommitGroupPolicy") {
        None | Some(Value::Null) => None,
        Some(policy_val) => Some(parse_group_policy_ref(policy_val)?),
    };
    Ok(Some(GroupCommitRematSpec {
        author: parse_author(rem)?,
        caller_keys: parse_caller_keys(rem)?,
        user_targets: parse_user_targets(rem)?,
        group_policies: parse_group_policies(rem)?,
        signer_public_keys: parse_signer_public_keys(rem)?,
        known_keks: parse_known_keks(rem)?,
        group_grants: parse_grant_list(rem, "groupGrants")?,
        group_key_rotated: opt_bool(rem, "groupKeyRotated", false)?,
        revoked_container_id: opt_str(rem, "revokedContainerId")?.map(str::to_owned),
        member_group_id: opt_str(rem, "memberGroupId")?.map(str::to_owned),
        member_grants: parse_grant_list(rem, "memberGrants")?,
        member_key_rotated: opt_bool(rem, "memberKeyRotated", false)?,
        pre_commit_group_policy,
        retirement_pin,
    }))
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
    group_policies: &tearleads_core::canonical::StringMap<GroupPrincipalPolicyRef>,
    now_iso: &str,
) -> Result<BTreeMap<String, Value>, SyncError> {
    if ids.is_empty() {
        return Ok(BTreeMap::new());
    }
    let batch = query_container_writer_projections(client.as_sync_client_mut(), ids, false, held)?;
    let mut raw_projs = Vec::new();
    for item in batch.results {
        match item {
            DecodedContainerProjectionItem::Projection {
                container_id,
                projection,
                ..
            } => raw_projs.push((container_id, projection)),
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
    let proj_refs: Vec<&Value> = raw_projs.iter().map(|(_, p)| p).collect();
    warm_missing_projection_device_signers(
        storage,
        client.as_sync_client_mut(),
        &proj_refs,
        signers,
        warmed_chains,
        now_iso,
    )?;
    let mut out = BTreeMap::new();
    for (container_id, projection) in raw_projs {
        verify_container_writer_projection(&projection, &[], signers, group_policies)?;
        let _ = out.insert(container_id, projection);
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

fn speculative_share_projection(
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
    state: &mut RematBatchState,
    target: &GrantBatchTarget<'_>,
) -> Result<PlannedGroupBatch, SyncError> {
    if target.grants.is_empty() {
        return Ok(PlannedGroupBatch {
            heads: Vec::new(),
            requests: Vec::new(),
        });
    }
    let policy_ref = ctx.group_policies.get(target.group_id).ok_or_else(|| {
        SyncError::Protocol(format!(
            "missing groupPolicy for rematerialized group '{}'",
            target.group_id
        ))
    })?;
    let targets = expand_and_sort_grant_targets(target, state)?;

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
    state: &mut RematBatchState,
    journal_group_id: &str,
    request: &Value,
    remat: &GroupCommitRematSpec,
) -> Result<PlannedGroupBatch, SyncError> {
    let Some(mg_id) = remat.member_group_id.as_deref() else {
        return Ok(PlannedGroupBatch {
            heads: Vec::new(),
            requests: Vec::new(),
        });
    };
    // In `commitOrganizationGroupPolicy`, `memberPolicy` (and its
    // `containerMutations`) executes BEFORE `groupPolicy` is applied.
    // Reference `journal_group_id` at its pre-commit head so the API
    // sees a live principal head while committing `memberPolicy`.
    let mut member_policies = ctx.group_policies.clone();
    if let Some(pre_group) = remat.pre_commit_group_policy.as_ref() {
        let _ = member_policies.insert(pre_group.principal_id.clone(), pre_group.clone());
    } else if !remat.group_key_rotated
        && let Some(prev_hash) = request
            .pointer("/groupPolicy/state/previousStateHash")
            .and_then(Value::as_str)
        && let Some(post_ref) = ctx.group_policies.get(journal_group_id)
        && post_ref.state_hash != prev_hash
        && let Some(prev_head) = post_ref
            .historical_heads
            .iter()
            .find(|h| h.state_hash == prev_hash)
    {
        let remaining_hist = post_ref
            .historical_heads
            .iter()
            .filter(|h| h.state_hash != prev_hash)
            .cloned()
            .collect();
        let _ = member_policies.insert(
            journal_group_id.to_owned(),
            GroupPrincipalPolicyRef {
                principal_id: post_ref.principal_id.clone(),
                version: prev_head.version,
                key_epoch: prev_head.key_epoch,
                state_hash: prev_head.state_hash.clone(),
                key_fingerprint: prev_head.key_fingerprint.clone(),
                encapsulation_public_key_b64: post_ref.encapsulation_public_key_b64.clone(),
                member_user_ids: prev_head.member_user_ids.clone(),
                historical_heads: remaining_hist,
            },
        );
    }
    let member_ctx = ContainerMutationContext {
        author: ctx.author,
        caller_keys: ctx.caller_keys,
        user_targets: ctx.user_targets,
        group_policies: &member_policies,
        signer_public_keys: ctx.signer_public_keys,
        now_iso: ctx.now_iso,
    };
    plan_group_grants_batch(
        rng,
        &member_ctx,
        state,
        &GrantBatchTarget {
            group_id: mg_id,
            grants: &remat.member_grants,
            key_rotated: remat.member_key_rotated,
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
    let fetched = fetch_verified_projections_batch(
        ports.storage,
        ports.client,
        ports.held,
        &to_fetch,
        ports.signers,
        ports.warmed_chains,
        inputs.group_policies,
        inputs.now_iso,
    )?;
    let crypto = &PureRustBulkCrypto;
    for cid in &to_fetch {
        let served = fetched.get(cid).ok_or_else(|| {
            SyncError::Protocol(format!("missing carried descendant projection '{cid}'"))
        })?;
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
                author: &inputs.remat.author,
                caller_keys: inputs.caller_keys,
                user_targets: &inputs.remat.user_targets,
                group_policies: inputs.group_policies,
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
