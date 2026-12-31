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

use crate::containers::commands_remote_containers::merge_group_policies;
use crate::host_bridge::{EngineHostCallbacks, FixedClock, HostRng, HostStoragePort};
use crate::org::groups::commands_remote_org_groups_parse::GroupCommitSpec;
use crate::org::groups::commands_remote_org_remat::{
    RewritePlan, persist_container_rewrite, plan_container_rewrite, submit_with_carried_retries,
};
use crate::org::groups::commands_remote_org_remat_plan::{RematClientPorts, RematMutationInputs};
use crate::sync::sync_effects::StepHttpPort;

/// What became of a signed commit that rewrites folders.
pub(super) enum Submission {
    Sent(JournalSubmitOutcome),
    /// Nothing was sent. It has to be signed again without the grants of these folders,
    /// which were deleted.
    SignAgain(StringSet),
}

pub(super) struct GroupCommitPorts<'a, 's, 'c, 'r, H: EngineHostCallbacks> {
    pub(super) storage: &'a mut HostStoragePort<'s, H>,
    pub(super) client: &'a mut AdminHttpClient<'c, StepHttpPort, FixedClock>,
    pub(super) rng: &'a mut HostRng<'r, H>,
    pub(super) held: &'a mut HeldProjectionCitations,
    pub(super) exec: &'a mut DefaultSyncLaneExecutor,
}

pub(super) struct GroupCommitContainers<'a> {
    pub(super) user_targets: &'a StringMap<UserEncryptionTarget>,
    pub(super) containers: &'a GrantedContainers,
    pub(super) group_head: Option<&'a PrincipalHeadRef>,
}

/// Submits a commit together with the containers it rewrites, and stores the
/// containers the server acknowledged.
#[inline(never)]
pub(super) fn submit_with_containers<H: EngineHostCallbacks>(
    ports: &mut GroupCommitPorts<'_, '_, '_, '_, H>,
    spec: &GroupCommitSpec,
    rewrite_ctx: &GroupCommitContainers<'_>,
    mutation: &mut AuthoredPrincipalMutation,
    now_iso: &str,
) -> Result<Submission, SyncError> {
    let containers = rewrite_ctx.containers;
    let org_id = Some(spec.scope.organization_id.as_str());
    let group_policies = merge_group_policies(
        &containers.group_policies,
        Some(ports.exec.group_policies()),
    );
    let mut signers = ports.exec.signers_for_org(org_id).into_owned();
    let user_chain_histories = ports.exec.chain_histories_for_org(org_id).into_owned();
    let mut warmed_chains = Vec::new();
    let signed_access_sink = std::cell::RefCell::default();
    let res = (|| -> Result<Submission, SyncError> {
        let inputs = RematMutationInputs {
            author: spec.author.loaded()?,
            user_targets: rewrite_ctx.user_targets,
            user_chain_histories: Some(&user_chain_histories),
            caller_keys: &containers.caller_keys,
            group_policies: &group_policies,
            signed_access_sink: &signed_access_sink,
            now_iso,
        };
        let mut remat_ports = RematClientPorts {
            storage: ports.storage,
            client: ports.client,
            rng: ports.rng,
            held: ports.held,
            signers: &mut signers,
            warmed_chains: &mut warmed_chains,
        };
        let mut rewrite = match plan_container_rewrite(
            &mut remat_ports,
            &inputs,
            &spec.group_id,
            containers,
            mutation,
        )? {
            RewritePlan::Ready(rewrite) => *rewrite,
            RewritePlan::SignAgain {
                without_grant,
                renewed,
            } => {
                ports.exec.evict_container_projections(&renewed);
                return Ok(Submission::SignAgain(without_grant));
            }
        };
        let outcome = submit_with_carried_retries(
            &mut remat_ports,
            &inputs,
            &mut rewrite,
            spec,
            containers.member.is_none(),
            mutation,
        )?;
        let JournalSubmitOutcome::Committed { response } = &outcome else {
            return Ok(Submission::Sent(outcome));
        };
        let evicted = persist_container_rewrite(&mut remat_ports, &inputs, &rewrite, response)?;
        if let (Some(container_id), Some(head)) =
            (&containers.revoked_container_id, rewrite_ctx.group_head)
        {
            record_principal_grant_retirement(
                ports.storage,
                &spec.scope.organization_id,
                container_id,
                &spec.group_id,
                &head.state_hash,
            )?;
        }
        for (scope_org, root_sig, synced) in &warmed_chains {
            let _ = match scope_org.as_deref() {
                Some(org) => ports
                    .exec
                    .register_org_synced_user_chain(org, root_sig, synced),
                None => ports.exec.register_synced_user_chain(root_sig, synced),
            };
        }
        for (epoch_id, kek) in &rewrite.state.temp_keks {
            let _ = ports
                .exec
                .known_container_keks_mut()
                .insert(epoch_id.clone(), kek.clone());
        }
        if !evicted.is_empty() {
            ports.exec.evict_container_projections(&evicted);
        }
        Ok(Submission::Sent(outcome))
    })();
    ports
        .exec
        .record_signed_access_side_effects(signed_access_sink.into_inner());
    res
}
