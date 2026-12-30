//! Staged carried-rekey upload, parent-first stale re-signing, and promotion
//! for interactive organization group policy commits (`commands_remote_org_remat`).

use serde_json::Value;
use tearleads_core::canonical::{StringSet, collect_btree_map};
use tearleads_engine::admin::granted_folders::query_folders_to_rewrite;
use tearleads_engine::admin::policy_journal::{AuthoredPrincipalMutation, JournalSubmitOutcome};
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_engine::sync::mutations::carried_rekey_stages::{
    parse_carried_rekey_stage_conflict, should_skip_stage_abandon,
};
use tearleads_engine::sync::mutations::carried_rekey_stages_policy::{
    PolicyStageDriver, StagedPolicySubmitOutcome, any_stale_manifest_head_changed,
    carried_rekey_stage_stale_error_with_citations, collect_missing_carried_entries,
    expand_policy_staged_resign_targets, extract_stage_stale_citations,
    partition_carried_mutations, run_staged_policy_commit,
};
use tearleads_engine::sync::mutations::{
    ContainerRotationPlanInput, build_container_rekey_plan, check_unread_people_of_folders,
    path_container_ids, rebase_on_deepest_ancestor,
};
use tearleads_engine::sync::{SyncError, check_known_organization};

use crate::host_bridge::{EngineHostCallbacks, FixedClock};
use crate::org::groups::commands_remote_org_groups::submit_group_commit;
use crate::org::groups::commands_remote_org_groups_parse::GroupCommitSpec;
use crate::org::groups::commands_remote_org_remat::{
    ContainerRewrite, set_carried_rekey_stage_id, set_container_mutations,
};
use crate::org::groups::commands_remote_org_remat_plan::{
    PlannedGroupBatch, RematBatchState, RematClientPorts, RematMutationInputs,
    verify_projections_batch_for_stage,
};
use crate::sync::sync_effects::StepHttpPort;

/// Partitions `batch` into inline direct grant mutations and staged carried
/// `(container_id, request)` entries while preserving parent-first order.
pub(crate) fn partition_group_batch_mutations(
    batch: &PlannedGroupBatch,
) -> (Vec<Value>, Vec<(String, Value)>) {
    partition_carried_mutations(&batch.heads, &batch.requests, &batch.carried_container_ids)
}

#[allow(clippy::too_many_arguments)]
fn resign_stale_group_entries<H: EngineHostCallbacks>(
    ports: &mut RematClientPorts<'_, '_, '_, '_, H>,
    inputs: &RematMutationInputs<'_>,
    state: &mut RematBatchState,
    batch: &mut PlannedGroupBatch,
    to_resign: &[String],
) -> Result<Vec<(String, Value)>, SyncError> {
    let none_deleted = StringSet::new();
    let read = query_folders_to_rewrite(
        ports.storage,
        ports.client.as_sync_client_mut(),
        ports.held,
        to_resign,
        &none_deleted,
    )?;
    let fetched = collect_btree_map(read.served);
    for cid in to_resign {
        let served = fetched.get(cid).ok_or_else(|| {
            SyncError::Protocol(format!("missing refreshed projection for stale '{cid}'"))
        })?;
        check_known_organization(ports.storage, served)?;
    }
    verify_projections_batch_for_stage(ports, inputs, to_resign, &fetched)?;
    let prev_req = |cid: &str| {
        batch
            .heads
            .iter()
            .zip(batch.requests.iter())
            .find(|(h, _)| h.container_id == cid)
            .map(|(_, req)| req)
    };
    if !any_stale_manifest_head_changed(to_resign, prev_req, &fetched) {
        let (principal_heads, user_ids) =
            extract_stage_stale_citations(to_resign.iter().filter_map(|cid| prev_req(cid)));
        return Err(carried_rekey_stage_stale_error_with_citations(
            "carried-rekey stage stale due to updated cited policy or user key",
            to_resign,
            &principal_heads,
            &user_ids,
        ));
    }
    let checkpoints = inputs
        .as_ctx(ports.signers)
        .load_checkpoints(ports.storage)?;
    check_unread_people_of_folders(
        to_resign.iter().filter_map(|cid| fetched.get(cid)),
        &inputs.author.signer_user_id,
        inputs.user_targets,
        &checkpoints,
    )?;

    let resign_set: StringSet = to_resign.iter().cloned().collect();
    let mut active_paths: Vec<Value> = state
        .authored_paths
        .iter()
        .filter(|proj| {
            path_container_ids(proj)
                .last()
                .is_none_or(|leaf| !resign_set.contains(leaf))
        })
        .cloned()
        .collect();
    let crypto = &PureRustBulkCrypto;
    let mut to_upload = Vec::with_capacity(to_resign.len());

    for (head, request) in batch.heads.iter_mut().zip(batch.requests.iter_mut()) {
        let cid = head.container_id.clone();
        if !resign_set.contains(&cid) {
            continue;
        }
        let served = fetched.get(&cid).ok_or_else(|| {
            SyncError::Protocol(format!("missing refreshed projection for stale '{cid}'"))
        })?;
        let rebased =
            rebase_on_deepest_ancestor(served, &active_paths).unwrap_or_else(|| served.clone());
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
        let _ = state
            .projections_by_id
            .insert(cid.clone(), plan.writer_projection.clone());
        active_paths.push(plan.writer_projection);
        *request = plan.request.clone();
        *head = plan.head;
        to_upload.push((cid, plan.request));
    }
    state.authored_paths = active_paths;
    Ok(to_upload)
}

struct GroupPolicyStageDriver<'a, 'b, 's, 'c, 'r, H: EngineHostCallbacks> {
    ports: &'a mut RematClientPorts<'b, 's, 'c, 'r, H>,
    inputs: &'a RematMutationInputs<'a>,
    rewrite: &'a mut ContainerRewrite,
    spec: &'a GroupCommitSpec,
    mutation: &'a mut AuthoredPrincipalMutation,
}

impl<'c, H: EngineHostCallbacks> PolicyStageDriver<'c>
    for GroupPolicyStageDriver<'_, '_, '_, 'c, '_, H>
{
    type Http = StepHttpPort;
    type Clock = FixedClock;
    type Outcome = JournalSubmitOutcome;

    fn sync_client_mut(&mut self) -> &mut SyncHttpClient<'c, Self::Http, Self::Clock> {
        self.ports.client.as_sync_client_mut()
    }

    fn resign_stale(
        &mut self,
        stale_ids: &[String],
    ) -> Result<Option<Vec<(String, Value)>>, SyncError> {
        let Some(to_resign) = expand_policy_staged_resign_targets(
            &self.rewrite.group_batch.heads,
            &self.rewrite.state.authored_paths,
            &self.rewrite.group_batch.carried_container_ids,
            stale_ids,
        )?
        else {
            return Ok(None);
        };
        resign_stale_group_entries(
            self.ports,
            self.inputs,
            &mut self.rewrite.state,
            &mut self.rewrite.group_batch,
            &to_resign,
        )
        .map(Some)
    }

    fn collect_missing(&self, missing_ids: &[String]) -> Option<Vec<(String, Value)>> {
        collect_missing_carried_entries(
            &self.rewrite.group_batch.heads,
            &self.rewrite.group_batch.requests,
            &self.rewrite.group_batch.carried_container_ids,
            missing_ids,
        )
    }

    fn submit(
        &mut self,
        stage_id: &str,
        inline_requests: &[Value],
    ) -> Result<StagedPolicySubmitOutcome<JournalSubmitOutcome>, SyncError> {
        set_container_mutations(self.mutation, "groupPolicy", inline_requests.to_vec())?;
        set_carried_rekey_stage_id(self.mutation, "groupPolicy", Some(stage_id))?;
        let outcome = submit_group_commit(
            self.ports.storage,
            self.ports.client,
            self.ports.rng,
            self.spec,
            self.mutation,
        )?;
        Ok(match outcome {
            JournalSubmitOutcome::Committed { .. } => StagedPolicySubmitOutcome::Committed(outcome),
            JournalSubmitOutcome::OutcomeUnknown { .. } => {
                StagedPolicySubmitOutcome::OutcomeUnknown(outcome)
            }
            JournalSubmitOutcome::InitialRefusal { ref error } => {
                let conflict = parse_carried_rekey_stage_conflict(error).ok().flatten();
                let skip_abandon = should_skip_stage_abandon(error);
                StagedPolicySubmitOutcome::InitialRefusal {
                    outcome,
                    conflict,
                    skip_abandon,
                }
            }
        })
    }
}

/// Uploads carried descendants of `rewrite.group_batch` through a
/// `principal_policy` carried-rekey stage, promotes via `submit_group_commit`,
/// recovers from `stale` / `incomplete` conflicts, and abandons the stage only
/// on definite refusal or pre-submit failure (never on `OutcomeUnknown`).
pub(crate) fn submit_staged_group_commit<H: EngineHostCallbacks>(
    ports: &mut RematClientPorts<'_, '_, '_, '_, H>,
    inputs: &RematMutationInputs<'_>,
    rewrite: &mut ContainerRewrite,
    spec: &GroupCommitSpec,
    mutation: &mut AuthoredPrincipalMutation,
) -> Result<JournalSubmitOutcome, SyncError> {
    let (inline_requests, carried_entries) = partition_group_batch_mutations(&rewrite.group_batch);
    let mut driver = GroupPolicyStageDriver {
        ports,
        inputs,
        rewrite,
        spec,
        mutation,
    };
    run_staged_policy_commit(
        &mut driver,
        &spec.scope.organization_id,
        &spec.group_id,
        &inline_requests,
        &carried_entries,
    )
}
