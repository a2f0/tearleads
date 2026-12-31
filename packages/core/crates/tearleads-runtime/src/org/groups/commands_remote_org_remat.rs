//! The container mutations a group commit carries: plans them, resubmits with
//! the descendants the server asks for, and stores the acknowledged ones.

use std::collections::BTreeMap;

use serde_json::Value;
use tearleads_core::canonical::{StringMap, StringSet};
use tearleads_engine::admin::granted_folders::{
    RenewAncestorPorts, renew_returned_ancestor, report_returned_folders,
};
use tearleads_engine::admin::group_commit::GrantedContainers;
use tearleads_engine::admin::policy_journal::{AuthoredPrincipalMutation, JournalSubmitOutcome};
use tearleads_engine::admin::policy_mutations::PrincipalGrantEntry;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::mutations::carried_rekey_stages_policy::{
    PlannedContainerMutation, should_stage_policy_mutations,
};
use tearleads_engine::sync::mutations::stale_levels::StaleLevels;
use tearleads_engine::sync::mutations::{
    ContainerMutationAck, ContainerMutationContext, ContainerMutationPlanHead,
    VerifiedWriterProjection, match_acknowledged_mutations_by_container_id,
    parse_descendant_rekeys_required, persist_acknowledged_container_mutations_atomically,
    recite_pinned_descendants_best_effort,
};
use tearleads_engine::sync::projections::deletion::ProvenDeletions;
use zeroize::Zeroizing;

use crate::containers::commands_remote_containers::path_container_ids;
use crate::host_bridge::EngineHostCallbacks;
use crate::org::groups::commands_remote_org_groups::submit_group_commit;
use crate::org::groups::commands_remote_org_groups_parse::GroupCommitSpec;
use crate::org::groups::commands_remote_org_remat_plan::{
    GrantBatchTarget, PlannedGroupBatch, RematBatchState, RematClientPorts, RematMutationInputs,
    append_carried_descendants, fetch_verified_projections_batch, plan_group_grants_batch,
    plan_member_policy_batch,
};
use crate::org::groups::commands_remote_org_remat_staged::{
    partition_group_batch_mutations, submit_staged_group_commit,
};

const MAX_CARRIED_REKEY_ROUNDS: usize = 4;

/// Every container mutation of one commit, with the keys it introduced.
pub(crate) struct ContainerRewrite {
    pub(crate) state: RematBatchState,
    pub(crate) member_heads: Vec<ContainerMutationPlanHead>,
    pub(crate) group_batch: PlannedGroupBatch,
    /// The folders that got a new key before the commit, with those above them.
    pub(crate) renewed: StringSet,
}

/// What a commit has to do with the folders that its groups can open.
pub(crate) enum RewritePlan {
    /// To send these changes.
    Ready(Box<ContainerRewrite>),
    /// To be signed again first, because the group can give up the grants of folders that
    /// were deleted.
    SignAgain {
        without_grant: StringSet,
        /// As in [`ContainerRewrite`].
        renewed: StringSet,
    },
}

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
    match_acknowledged_mutations_by_container_id(
        heads,
        tearleads_engine::sync::mutations::ContainerMutationAckSliceWire::from_wire(items),
        pointer,
    )
}

/// Puts a batch beside the policy it belongs to.
pub(crate) fn set_container_mutations(
    mutation: &mut AuthoredPrincipalMutation,
    policy_field: &str,
    requests: Vec<Value>,
) -> Result<(), SyncError> {
    let policy = match mutation {
        AuthoredPrincipalMutation::Compound { request, .. } => {
            request.get_mut(policy_field).and_then(Value::as_object_mut)
        }
        _ => None,
    };
    let Some(policy) = policy else {
        return Err(SyncError::Protocol(format!(
            "group commit has no {policy_field} for its container mutations"
        )));
    };
    let _ = policy.insert("containerMutations".to_owned(), Value::Array(requests));
    Ok(())
}

/// Sets or clears `carriedRekeyStageId` on the named policy object.
pub(crate) fn set_carried_rekey_stage_id(
    mutation: &mut AuthoredPrincipalMutation,
    policy_field: &str,
    stage_id: Option<&str>,
) -> Result<(), SyncError> {
    let policy = match mutation {
        AuthoredPrincipalMutation::Compound { request, .. } => {
            request.get_mut(policy_field).and_then(Value::as_object_mut)
        }
        _ => None,
    };
    let Some(policy) = policy else {
        return Err(SyncError::Protocol(format!(
            "group commit has no {policy_field} for carriedRekeyStageId"
        )));
    };
    match stage_id {
        Some(id) => {
            let _ = policy.insert(
                "carriedRekeyStageId".to_owned(),
                Value::String(id.to_owned()),
            );
        }
        None => {
            let _ = policy.remove("carriedRekeyStageId");
        }
    }
    Ok(())
}

/// Reads the folders that the commit rewrites. If an earlier key change left out one of
/// them, or a folder above it, that folder gets its new key first, in a request of its
/// own: the server takes one change of each folder in a commit, which is its grant here.
/// So do the folders below it, whose keys open with the key that it had.
///
/// Only those who have access before the commit get those keys. If this user may not give
/// the folder above a new one, a removal goes on without it: nothing is written below that
/// folder until somebody else has.
#[inline(never)]
fn read_folders_to_rewrite<H: EngineHostCallbacks>(
    ports: &mut RematClientPorts<'_, '_, '_, '_, H>,
    inputs: &RematMutationInputs<'_>,
    containers: &GrantedContainers,
    container_ids: &[String],
    known_keks: &mut StringMap<Zeroizing<[u8; 32]>>,
    renewed: &mut StringSet,
    proven: &mut ProvenDeletions,
) -> Result<BTreeMap<String, VerifiedWriterProjection>, SyncError> {
    let mut read = |ports: &mut RematClientPorts<'_, '_, '_, '_, H>| {
        let may_be_deleted = &containers.may_be_deleted;
        fetch_verified_projections_batch(
            ports,
            inputs,
            container_ids,
            may_be_deleted,
            containers.groups_now(),
            proven,
        )
    };
    let mut before = inputs.group_policies.clone();
    let member = containers.member.as_ref().map(|it| &it.before_commit);
    for group in std::iter::once(&containers.group_before_commit).chain(member) {
        let _ = before.insert(group.principal_id.clone(), group.clone());
    }
    let mut folders = read(ports)?;
    for id in container_ids {
        let Some(folder) = folders.get(id) else {
            continue;
        };
        // The commit gives some folders at the end of the path their new key itself, which
        // is wrapped for the folder above them. A revocation keeps the heads of any other
        // groups on the folder, so if one of those is newer the folder itself has to be
        // renewed first.
        let path = path_container_ids(folder.as_value());
        let keep_leaf = containers.revoked_container_id.as_deref() == Some(id.as_str())
            && StaleLevels::leaf_has_newer_group_key(
                ports.storage,
                tearleads_engine::sync::mutations::ContainerProjectionWire::from_wire(
                    folder.as_value(),
                ),
                &before,
                Some(containers.group_before_commit.principal_id.as_str()),
            )?;
        let index = if keep_leaf {
            path.len().checked_sub(1)
        } else {
            path.iter().rposition(|id| !containers.rotates(id))
        };
        let Some(index) = index else {
            continue;
        };
        let before_ctx = ContainerMutationContext {
            group_policies: &before,
            ..inputs.as_ctx(ports.signers)
        };
        if !renew_returned_ancestor(
            &mut RenewAncestorPorts {
                storage: ports.storage,
                client: ports.client.as_sync_client_mut(),
                crypto: &PureRustBulkCrypto,
                rng: ports.rng,
                held: ports.held,
            },
            folder,
            index,
            &before_ctx,
            known_keks,
        )? {
            continue;
        }
        renewed.extend(path.iter().cloned());
        // The folders below it have changed as well.
        folders = read(ports)?;
    }
    Ok(folders)
}

pub(crate) fn plan_container_rewrite<H: EngineHostCallbacks>(
    ports: &mut RematClientPorts<'_, '_, '_, '_, H>,
    inputs: &RematMutationInputs<'_>,
    group_id: &str,
    containers: &GrantedContainers,
    mutation: &mut AuthoredPrincipalMutation,
) -> Result<RewritePlan, SyncError> {
    let member_grants = containers.member.iter().flat_map(|m| &m.grants);
    let mut container_ids = Vec::new();
    for grant in member_grants.chain(&containers.grants) {
        if !container_ids.contains(&grant.container_id) {
            container_ids.push(grant.container_id.clone());
        }
    }
    let (mut temp_keks, mut renewed) = (StringMap::new(), StringSet::new());
    let mut proven = ProvenDeletions::default();
    let projections_by_id = read_folders_to_rewrite(
        ports,
        inputs,
        containers,
        &container_ids,
        &mut temp_keks,
        &mut renewed,
        &mut proven,
    )?;
    let mut without_grant = proven.without_grant;
    // Those of an enrolment in Members stay.
    without_grant.retain(|id| containers.grants.iter().any(|it| it.container_id == id));
    if !without_grant.is_empty() {
        return Ok(RewritePlan::SignAgain {
            without_grant,
            renewed,
        });
    }
    let member = containers.member.as_ref();
    let rotated = [
        containers.key_rotated.then_some(group_id),
        member.and_then(|m| m.key_rotated.then_some(m.group_id.as_str())),
    ];
    let rotated: Vec<&str> = rotated.into_iter().flatten().collect();
    report_returned_folders(
        ports.storage,
        projections_by_id.values(),
        inputs.group_policies,
        &rotated,
        ports.client.as_sync_client().api_origin(),
        inputs.now_iso,
    );
    let still_there = |grants: &[PrincipalGrantEntry]| -> Vec<PrincipalGrantEntry> {
        let served =
            |grant: &&PrincipalGrantEntry| projections_by_id.contains_key(&grant.container_id);
        grants.iter().filter(served).cloned().collect()
    };
    let group_grants = still_there(&containers.grants);
    let member_grants = containers.member.as_ref().map(|m| still_there(&m.grants));
    let ctx = inputs.as_ctx(ports.signers);
    let checkpoints = ctx.load_checkpoints(ports.storage)?;
    let mut state = RematBatchState {
        projections_by_id,
        authored_paths: Vec::new(),
        rotated_container_ids: StringSet::new(),
        temp_keks,
    };
    let member_heads = match containers.member.as_ref().zip(member_grants.as_deref()) {
        Some((member, grants)) => {
            let batch = plan_member_policy_batch(
                ports.rng,
                &ctx,
                &checkpoints,
                &mut state,
                &containers.group_before_commit,
                member,
                grants,
            )?;
            let (heads, requests) = PlannedContainerMutation::split_into(batch.mutations);
            set_container_mutations(mutation, "memberPolicy", requests)?;
            heads
        }
        None => Vec::new(),
    };
    let group_batch = plan_group_grants_batch(
        ports.rng,
        &ctx,
        &checkpoints,
        &mut state,
        &GrantBatchTarget {
            group_id,
            grants: &group_grants,
            key_rotated: containers.key_rotated,
            revoked_container_id: containers.revoked_container_id.as_deref(),
        },
    )?;
    Ok(RewritePlan::Ready(Box::new(ContainerRewrite {
        state,
        member_heads,
        group_batch,
        renewed,
    })))
}

/// Submits the commit, adding the descendants the server says it must carry.
/// `can_carry` is false beside a Members enrolment, whose batch they could
/// belong to instead.
pub(crate) fn submit_with_carried_retries<H: EngineHostCallbacks>(
    ports: &mut RematClientPorts<'_, '_, '_, '_, H>,
    inputs: &RematMutationInputs<'_>,
    rewrite: &mut ContainerRewrite,
    spec: &GroupCommitSpec,
    can_carry: bool,
    mutation: &mut AuthoredPrincipalMutation,
) -> Result<JournalSubmitOutcome, SyncError> {
    let mut round = 0_usize;
    loop {
        let (_, carried_entries) = partition_group_batch_mutations(&rewrite.group_batch);
        let outcome = if can_carry
            && should_stage_policy_mutations(&rewrite.group_batch.mutations, &carried_entries)
        {
            submit_staged_group_commit(ports, inputs, rewrite, spec, mutation)?
        } else {
            set_carried_rekey_stage_id(mutation, "groupPolicy", None)?;
            set_container_mutations(
                mutation,
                "groupPolicy",
                PlannedContainerMutation::requests_of(&rewrite.group_batch.mutations),
            )?;
            submit_group_commit(ports.storage, ports.client, ports.rng, spec, mutation)?
        };
        if let JournalSubmitOutcome::InitialRefusal { error } = &outcome
            && can_carry
            && round < MAX_CARRIED_REKEY_ROUNDS
            && let Ok(Some(required_ids)) = parse_descendant_rekeys_required(error)
        {
            append_carried_descendants(
                ports,
                inputs,
                &mut rewrite.state,
                &required_ids,
                &mut rewrite.group_batch,
            )?;
            round += 1;
            continue;
        }
        return Ok(outcome);
    }
}

/// Verifies and stores every acknowledged mutation, and returns the containers
/// whose cached projections are now out of date.
pub(crate) fn persist_container_rewrite<H: EngineHostCallbacks>(
    ports: &mut RematClientPorts<'_, '_, '_, '_, H>,
    inputs: &RematMutationInputs<'_>,
    rewrite: &ContainerRewrite,
    response: &Value,
) -> Result<StringSet, SyncError> {
    let member_heads = &rewrite.member_heads;
    let group_heads = PlannedContainerMutation::heads_of(&rewrite.group_batch.mutations);
    let member_acks = verify_ack_slice(response, "/memberPolicy/containerMutations", member_heads)?;
    let group_acks = verify_ack_slice(response, "/groupPolicy/containerMutations", &group_heads)?;
    let heads = member_heads.iter().chain(&group_heads);
    let pairs: Vec<(&ContainerMutationPlanHead, &ContainerMutationAck)> =
        heads.zip(member_acks.iter().chain(&group_acks)).collect();
    let mut evicted_container_ids = rewrite.renewed.clone();
    if !pairs.is_empty() {
        persist_acknowledged_container_mutations_atomically(ports.storage, &pairs, inputs.now_iso)?;
        let mut by_org: StringMap<Vec<String>> = StringMap::new();
        for (head, _) in &pairs {
            let _ = evicted_container_ids.insert(head.container_id.clone());
            if let Some(list) = by_org.get_or_insert_default(&head.organization_id) {
                list.push(head.container_id.clone());
            }
        }
        for (org_id, ancestor_ids) in by_org.into_sorted_vec() {
            let recited_ids = recite_pinned_descendants_best_effort(
                ports.storage,
                ports.client.as_sync_client_mut(),
                ports.rng,
                &org_id,
                &ancestor_ids,
                &inputs.as_ctx(ports.signers),
            )?;
            for cid in recited_ids {
                let _ = evicted_container_ids.insert(cid);
            }
        }
    }
    Ok(evicted_container_ids)
}
