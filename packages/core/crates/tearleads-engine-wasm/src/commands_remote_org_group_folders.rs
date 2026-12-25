//! A group commit that also rewrites the folders of the group.

use tearleads_client::repos::org_anchors::record_principal_grant_retirement;
use tearleads_core::canonical::{StringMap, StringSet};
use tearleads_engine::admin::group_commit::GrantedContainers;
use tearleads_engine::admin::http::AdminHttpClient;
use tearleads_engine::admin::policy_journal::{AuthoredPrincipalMutation, JournalSubmitOutcome};
use tearleads_engine::admin::policy_mutations::PrincipalHeadRef;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::executor::DefaultSyncLaneExecutor;
use tearleads_engine::sync::mutations::UserEncryptionTarget;
use tearleads_engine::sync::projections_wire::HeldProjectionCitations;

use crate::commands_remote_containers::{merge_group_policies, merge_signer_public_keys};
use crate::commands_remote_org_groups_parse::GroupCommitSpec;
use crate::commands_remote_org_remat::{
    RewritePlan, persist_container_rewrite, plan_container_rewrite, submit_with_carried_retries,
};
use crate::commands_remote_org_remat_plan::{RematClientPorts, RematMutationInputs};
use crate::host_bridge::{EngineHostCallbacks, FixedClock, HostRng, HostStoragePort};
use crate::sync_effects::StepHttpPort;

/// What became of a signed commit that rewrites folders.
pub(super) enum Submission {
    Sent(JournalSubmitOutcome),
    /// Nothing was sent. It has to be signed again without the grants of these folders,
    /// which were deleted.
    SignAgain(StringSet),
}

/// Submits a commit together with the containers it rewrites, and stores the
/// containers the server acknowledged.
#[allow(clippy::too_many_arguments)]
#[inline(never)]
pub(super) fn submit_with_containers<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    client: &mut AdminHttpClient<'_, StepHttpPort, FixedClock>,
    rng: &mut HostRng<'_, H>,
    held: &mut HeldProjectionCitations,
    executor: Option<&mut DefaultSyncLaneExecutor>,
    spec: &GroupCommitSpec,
    user_targets: &StringMap<UserEncryptionTarget>,
    containers: &GrantedContainers,
    mutation: &mut AuthoredPrincipalMutation,
    group_head: Option<&PrincipalHeadRef>,
    now_iso: &str,
) -> Result<Submission, SyncError> {
    let group_policies = merge_group_policies(
        &containers.group_policies,
        executor
            .as_deref()
            .map(DefaultSyncLaneExecutor::group_policies),
    );
    let mut signers = merge_signer_public_keys(
        &spec.signer_public_keys,
        executor
            .as_deref()
            .map(DefaultSyncLaneExecutor::signer_public_keys),
    );
    let mut warmed_chains = Vec::new();
    let inputs = RematMutationInputs {
        author: spec.author.loaded()?,
        user_targets,
        user_chain_histories: executor
            .as_deref()
            .map(DefaultSyncLaneExecutor::trusted_chain_histories),
        caller_keys: &containers.caller_keys,
        group_policies: &group_policies,
        now_iso,
    };
    let mut ports = RematClientPorts {
        storage,
        client,
        rng,
        held,
        signers: &mut signers,
        warmed_chains: &mut warmed_chains,
    };
    let plan = plan_container_rewrite(&mut ports, &inputs, &spec.group_id, containers, mutation)?;
    let mut rewrite = match plan {
        RewritePlan::Ready(rewrite) => rewrite,
        RewritePlan::SignAgain {
            without_grant,
            renewed,
        } => {
            if let Some(exec) = executor {
                exec.evict_container_projections(&renewed);
            }
            return Ok(Submission::SignAgain(without_grant));
        }
    };
    let outcome = submit_with_carried_retries(
        &mut ports,
        &inputs,
        &mut rewrite,
        spec,
        containers.member.is_none(),
        mutation,
    )?;
    let JournalSubmitOutcome::Committed { response } = &outcome else {
        return Ok(Submission::Sent(outcome));
    };
    let evicted = persist_container_rewrite(&mut ports, &inputs, &rewrite, response)?;
    if let (Some(container_id), Some(head)) = (&containers.revoked_container_id, group_head) {
        record_principal_grant_retirement(
            storage,
            &spec.scope.organization_id,
            container_id,
            &spec.group_id,
            &head.state_hash,
        )?;
    }
    if let Some(exec) = executor {
        for (root_sig, synced) in &warmed_chains {
            let _ = exec.register_synced_user_chain(root_sig, synced);
        }
        for (epoch_id, kek) in &rewrite.state.temp_keks {
            let _ = exec
                .known_container_keks_mut()
                .insert(epoch_id.clone(), kek.clone());
        }
        if !evicted.is_empty() {
            exec.evict_container_projections(&evicted);
        }
    }
    Ok(Submission::Sent(outcome))
}
