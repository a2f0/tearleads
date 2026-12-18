//! Batched container-grant rematerialization and ack persistence for journaled
//! `remoteOrgWorkflow` group policy commits (`addUserToGroup`,
//! `removeUserFromGroup`, and group-grant revocation).

use std::collections::BTreeSet;

use serde_json::{Value, json};
use tearleads_client::repos::org_anchors::record_principal_grant_retirement;
use tearleads_engine::admin::http::AdminHttpClient;
use tearleads_engine::admin::org_read_model::apply_committed_read_model_delta;
use tearleads_engine::admin::policy_journal::{
    AuthoredPrincipalMutation, JournalSigningKeypair, JournalSubmitOutcome,
    submit_journaled_principal_mutation,
};
use tearleads_engine::sync::device_chain::SyncedUserDeviceChain;
use tearleads_engine::sync::executor::DefaultSyncLaneExecutor;
use tearleads_engine::sync::mutations::{
    ContainerMutationAck, ContainerMutationContext, ContainerMutationPlanHead,
    parse_and_verify_container_mutation_ack, parse_descendant_rekeys_required,
    persist_acknowledged_container_mutations_atomically, recite_held_pinned_descendants,
};
use tearleads_engine::sync::projections_wire::HeldProjectionCitations;
use tearleads_engine::sync::{SyncError, WriterKeyMap};

use crate::commands_remote_containers::{
    merge_caller_keys, merge_group_policies, merge_signer_public_keys,
};
use crate::commands_remote_org_groups_parse::JournalSubmissionSpec;
pub(crate) use crate::commands_remote_org_remat_plan::GroupCommitRematSpec;
#[cfg(test)]
pub(crate) use crate::commands_remote_org_remat_plan::parse_opt_group_remat;
use crate::commands_remote_org_remat_plan::{
    GrantBatchTarget, PlannedGroupBatch, RematBatchState, RematClientPorts, RematMutationInputs,
    append_carried_descendants, fetch_verified_projections_batch, plan_group_grants_batch,
    plan_member_policy_batch,
};
use crate::commands_remote_org_rewrap::{
    persist_committed_group_policy_bundles, warm_executor_from_committed_group_policies,
};
use crate::host_bridge::{EngineHostCallbacks, FixedClock, HostRng, HostStoragePort};
use crate::remote_tape::encode_sync_error_payload;
use crate::sync_effects::StepHttpPort;

const MAX_CARRIED_REKEY_ROUNDS: usize = 4;

fn verify_ack_slice(
    response: &Value,
    pointer: &str,
    heads: &[ContainerMutationPlanHead],
) -> Result<Vec<ContainerMutationAck>, SyncError> {
    if heads.is_empty() {
        return Ok(Vec::new());
    }
    let items = response
        .pointer(pointer)
        .and_then(Value::as_array)
        .ok_or_else(|| {
            SyncError::Protocol(format!(
                "group policy commit omitted {pointer} for {} planned mutations",
                heads.len()
            ))
        })?;
    if items.len() != heads.len() {
        return Err(SyncError::Protocol(format!(
            "group policy commit returned {} acks at {pointer} for {} planned mutations",
            items.len(),
            heads.len()
        )));
    }
    heads
        .iter()
        .zip(items.iter())
        .map(|(head, ack_json)| parse_and_verify_container_mutation_ack(head, ack_json))
        .collect()
}

/// Applies an optional committed `readModel` delta returned by a group/principal
/// mutation into local `organization_read_model_*` tables.
pub(crate) fn apply_optional_committed_read_model<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    journal: &JournalSubmissionSpec,
    response: &Value,
    now_iso: &str,
) -> Result<bool, SyncError> {
    let (Some(cursor), Some(rm)) = (
        journal.read_model_cursor.as_deref(),
        response.get("readModel").filter(|v| !v.is_null()),
    ) else {
        return Ok(false);
    };
    Ok(apply_committed_read_model_delta(
        storage,
        &journal.scope.organization_id,
        &journal.scope.user_id,
        cursor,
        rm,
        now_iso,
    )?
    .is_some())
}

struct RematExecPorts<'a, 's, 'c, 'r, H: EngineHostCallbacks> {
    storage: &'a mut HostStoragePort<'s, H>,
    client: &'a mut AdminHttpClient<'c, StepHttpPort, FixedClock>,
    rng: &'a mut HostRng<'r, H>,
    held: &'a mut HeldProjectionCitations,
    signers: &'a mut WriterKeyMap,
    warmed_chains: &'a mut Vec<(Vec<u8>, SyncedUserDeviceChain)>,
}

struct CommittedGroupBatch<'a> {
    member_heads: &'a [ContainerMutationPlanHead],
    group_heads: &'a [ContainerMutationPlanHead],
    request: &'a Value,
    response: Value,
    temp_keks: &'a tearleads_core::canonical::StringMap<zeroize::Zeroizing<[u8; 32]>>,
}

struct PreparedRematBatches {
    state: RematBatchState,
    member_heads: Vec<ContainerMutationPlanHead>,
    group_batch: PlannedGroupBatch,
}

fn prepare_remat_batches<H: EngineHostCallbacks>(
    ports: &mut RematExecPorts<'_, '_, '_, '_, H>,
    inputs: &RematMutationInputs<'_>,
    journal_group_id: &str,
    request: &mut Value,
) -> Result<PreparedRematBatches, SyncError> {
    let remat = inputs.remat;
    let mut unique_ids = Vec::new();
    let mut seen_ids = BTreeSet::new();
    for g in remat.member_grants.iter().chain(remat.group_grants.iter()) {
        if seen_ids.insert(g.container_id.clone()) {
            unique_ids.push(g.container_id.clone());
        }
    }
    let projections_by_id = fetch_verified_projections_batch(
        ports.storage,
        ports.client,
        ports.held,
        &unique_ids,
        ports.signers,
        ports.warmed_chains,
        inputs.group_policies,
        inputs.now_iso,
    )?;
    let ctx = inputs.as_ctx(ports.signers);
    let mut state = RematBatchState {
        projections_by_id,
        authored_paths: Vec::new(),
        rotated_container_ids: BTreeSet::new(),
        temp_keks: remat.known_keks.clone(),
    };
    let has_member_policy = request.get("memberPolicy").is_some_and(Value::is_object);
    let member_batch = if has_member_policy {
        plan_member_policy_batch(
            ports.rng,
            &ctx,
            &mut state,
            journal_group_id,
            request,
            remat,
        )?
    } else {
        PlannedGroupBatch {
            heads: Vec::new(),
            requests: Vec::new(),
        }
    };
    let group_batch = plan_group_grants_batch(
        ports.rng,
        &ctx,
        &mut state,
        &GrantBatchTarget {
            group_id: journal_group_id,
            grants: &remat.group_grants,
            key_rotated: remat.group_key_rotated,
            revoked_container_id: remat.revoked_container_id.as_deref(),
        },
    )?;
    if has_member_policy
        && let Some(mp) = request
            .get_mut("memberPolicy")
            .and_then(Value::as_object_mut)
    {
        let _ = mp.insert(
            "containerMutations".to_owned(),
            Value::Array(member_batch.requests),
        );
    }
    Ok(PreparedRematBatches {
        state,
        member_heads: member_batch.heads,
        group_batch,
    })
}

fn submit_with_carried_retries<H: EngineHostCallbacks>(
    ports: &mut RematExecPorts<'_, '_, '_, '_, H>,
    inputs: &RematMutationInputs<'_>,
    state: &mut RematBatchState,
    journal: &JournalSubmissionSpec,
    request: &mut Value,
    group_batch: &mut PlannedGroupBatch,
) -> Result<JournalSubmitOutcome, SyncError> {
    let has_member_policy = request.get("memberPolicy").is_some_and(Value::is_object);
    let mut round = 0_usize;
    loop {
        if let Some(gp) = request
            .get_mut("groupPolicy")
            .and_then(Value::as_object_mut)
        {
            let _ = gp.insert(
                "containerMutations".to_owned(),
                Value::Array(group_batch.requests.clone()),
            );
        }
        let mutation = AuthoredPrincipalMutation::Compound {
            group_id: journal.group_id.clone(),
            request: request.clone(),
        };
        let step_outcome = submit_journaled_principal_mutation(
            ports.storage,
            ports.client,
            ports.rng,
            &journal.scope,
            &mutation,
            JournalSigningKeypair {
                public_key: &journal.signing_public_key,
                secret_key: &journal.signing_secret_key,
            },
            journal.read_model_cursor.as_deref(),
        )?;
        if let JournalSubmitOutcome::InitialRefusal { ref error } = step_outcome
            && !has_member_policy
            && round < MAX_CARRIED_REKEY_ROUNDS
            && let Ok(Some(required_ids)) = parse_descendant_rekeys_required(error)
        {
            let mut client_ports = RematClientPorts {
                storage: ports.storage,
                client: ports.client,
                rng: ports.rng,
                held: ports.held,
                signers: ports.signers,
                warmed_chains: ports.warmed_chains,
            };
            append_carried_descendants(
                &mut client_ports,
                inputs,
                state,
                &required_ids,
                group_batch,
            )?;
            round += 1;
            continue;
        }
        return Ok(step_outcome);
    }
}

fn persist_committed_container_acks<H: EngineHostCallbacks>(
    ports: &mut RematExecPorts<'_, '_, '_, '_, H>,
    ctx: &ContainerMutationContext<'_>,
    member_heads: &[ContainerMutationPlanHead],
    group_heads: &[ContainerMutationPlanHead],
    response: &Value,
) -> Result<BTreeSet<String>, SyncError> {
    let member_acks = verify_ack_slice(response, "/memberPolicy/containerMutations", member_heads)?;
    let group_acks = verify_ack_slice(response, "/groupPolicy/containerMutations", group_heads)?;
    let mut pairs: Vec<(&ContainerMutationPlanHead, &ContainerMutationAck)> =
        Vec::with_capacity(member_heads.len() + group_heads.len());
    for (h, a) in member_heads.iter().zip(member_acks.iter()) {
        pairs.push((h, a));
    }
    for (h, a) in group_heads.iter().zip(group_acks.iter()) {
        pairs.push((h, a));
    }
    let mut evicted_container_ids = BTreeSet::new();
    if !pairs.is_empty() {
        persist_acknowledged_container_mutations_atomically(ports.storage, &pairs, ctx.now_iso)?;
        let mut by_org: tearleads_core::canonical::StringMap<Vec<String>> =
            tearleads_core::canonical::StringMap::new();
        for (head, _) in &pairs {
            let _ = evicted_container_ids.insert(head.container_id.clone());
            if let Some(list) = by_org.get_or_insert_default(&head.organization_id) {
                list.push(head.container_id.clone());
            }
        }
        for (org_id, ancestor_ids) in by_org.into_sorted_vec() {
            let recited_ids = recite_held_pinned_descendants(
                ports.storage,
                ports.client.as_sync_client_mut(),
                ports.rng,
                &org_id,
                &ancestor_ids,
                ctx,
            )?;
            for cid in recited_ids {
                let _ = evicted_container_ids.insert(cid);
            }
        }
    }
    Ok(evicted_container_ids)
}

fn finalize_committed_group_commit<H: EngineHostCallbacks>(
    ports: &mut RematExecPorts<'_, '_, '_, '_, H>,
    executor: Option<&mut DefaultSyncLaneExecutor>,
    ctx: &ContainerMutationContext<'_>,
    journal: &JournalSubmissionSpec,
    remat: &GroupCommitRematSpec,
    committed: &CommittedGroupBatch<'_>,
) -> Result<(Value, Vec<&'static str>), SyncError> {
    let evicted_container_ids = persist_committed_container_acks(
        ports,
        ctx,
        committed.member_heads,
        committed.group_heads,
        &committed.response,
    )?;
    if let (Some(cid), Some(pin)) = (
        remat.revoked_container_id.as_deref(),
        remat.retirement_pin.as_ref(),
    ) {
        record_principal_grant_retirement(
            ports.storage,
            &pin.organization_id,
            cid,
            &pin.principal_id,
            &pin.policy_state_hash,
        )?;
    }
    let read_model_applied = apply_optional_committed_read_model(
        ports.storage,
        journal,
        &committed.response,
        ctx.now_iso,
    )?;
    persist_committed_group_policy_bundles(
        ports.storage,
        &journal.scope.organization_id,
        committed.request,
        &committed.response,
        ctx.now_iso,
    );
    if let Some(exec) = executor {
        for (root_sig, synced) in ports.warmed_chains.iter() {
            let _ = exec.register_synced_user_chain(root_sig, synced);
        }
        for (ep, kek) in committed.temp_keks {
            let _ = exec
                .known_container_keks_mut()
                .insert(ep.clone(), kek.clone());
        }
        if !evicted_container_ids.is_empty() {
            exec.evict_container_projections(&evicted_container_ids);
        }
        warm_executor_from_committed_group_policies(
            exec,
            Some(&remat.caller_keys),
            committed.request,
            &committed.response,
        );
    }
    Ok((
        json!({
            "outcome": "committed",
            "groupId": journal.group_id,
            "response": committed.response,
            "readModelApplied": read_model_applied,
        }),
        vec!["org-manager", "explorer", "system-monitor"],
    ))
}

fn encode_journal_error_outcome(
    outcome_label: &str,
    group_id: &str,
    error: &SyncError,
    may_have_committed: bool,
) -> Value {
    let mut obj = encode_sync_error_payload(error, may_have_committed);
    if let Some(m) = obj.as_object_mut() {
        m.insert(
            "outcome".to_owned(),
            Value::String(outcome_label.to_owned()),
        );
        m.insert("groupId".to_owned(), Value::String(group_id.to_owned()));
    }
    obj
}

/// Plans `containerMutations` (for optional `memberPolicy` + `groupPolicy`),
/// submits through `principal_mutation_journal` with carried-descendant retry,
/// verifies & persists acknowledged container mutations + optional grant
/// retirement pin + optional `readModel` delta.
#[allow(clippy::too_many_arguments)]
#[inline(never)]
pub(crate) fn execute_rematerialized_group_commit<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    client: &mut AdminHttpClient<'_, StepHttpPort, FixedClock>,
    rng: &mut HostRng<'_, H>,
    held: &mut HeldProjectionCitations,
    executor: Option<&mut DefaultSyncLaneExecutor>,
    journal: &JournalSubmissionSpec,
    mut request: Value,
    remat: &GroupCommitRematSpec,
    now_iso: &str,
) -> Result<(Value, Vec<&'static str>), SyncError> {
    let merged_keys = merge_caller_keys(
        &remat.caller_keys,
        executor
            .as_deref()
            .map(DefaultSyncLaneExecutor::caller_keys),
    );
    let merged_policies = merge_group_policies(
        &remat.group_policies,
        executor
            .as_deref()
            .map(DefaultSyncLaneExecutor::group_policies),
    );
    let mut merged_signers = merge_signer_public_keys(
        &remat.signer_public_keys,
        executor
            .as_deref()
            .map(DefaultSyncLaneExecutor::signer_public_keys),
    );
    let mut warmed_chains = Vec::new();
    let inputs = RematMutationInputs {
        caller_keys: &merged_keys,
        group_policies: &merged_policies,
        remat,
        now_iso,
    };
    let mut ports = RematExecPorts {
        storage,
        client,
        rng,
        held,
        signers: &mut merged_signers,
        warmed_chains: &mut warmed_chains,
    };
    let mut prepared = prepare_remat_batches(&mut ports, &inputs, &journal.group_id, &mut request)?;
    let outcome = submit_with_carried_retries(
        &mut ports,
        &inputs,
        &mut prepared.state,
        journal,
        &mut request,
        &mut prepared.group_batch,
    )?;

    match outcome {
        JournalSubmitOutcome::Committed { response } => {
            let final_signers = ports.signers.clone();
            let ctx = inputs.as_ctx(&final_signers);
            finalize_committed_group_commit(
                &mut ports,
                executor,
                &ctx,
                journal,
                remat,
                &CommittedGroupBatch {
                    member_heads: &prepared.member_heads,
                    group_heads: &prepared.group_batch.heads,
                    request: &request,
                    response,
                    temp_keks: &prepared.state.temp_keks,
                },
            )
        }
        JournalSubmitOutcome::InitialRefusal { error } => Ok((
            encode_journal_error_outcome("initial_refusal", &journal.group_id, &error, false),
            Vec::new(),
        )),
        JournalSubmitOutcome::OutcomeUnknown { error } => Ok((
            encode_journal_error_outcome("outcome_unknown", &journal.group_id, &error, true),
            vec!["org-manager", "system-monitor"],
        )),
    }
}
