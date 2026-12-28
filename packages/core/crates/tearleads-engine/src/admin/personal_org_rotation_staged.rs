//! Staged carried-rekey upload, parent-first stale re-signing, and promotion
//! for [`super::personal_org_rotation_remat`].

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_core::canonical::StringSet;

use super::http::AdminHttpClient;
use super::personal_org_rotation::{PersonalOrgRotationActor, PersonalOrgRotationEffects};
use super::personal_org_rotation_rekey::{fetch_verified_projections, plan_rekeys_for_ids};
use super::personal_org_rotation_remat::{RekeyPlanState, build_rotation_journal_scope};
use super::policy_journal::{
    AuthoredPrincipalMutation, JournalSigningKeypair, JournalSubmitOutcome,
    PrincipalMutationJournalScope, submit_journaled_principal_mutation,
};
use crate::sync::SyncError;
use crate::sync::http::SyncHttpClient;
use crate::sync::mutations::carried_rekey_stages::{
    parse_carried_rekey_stage_conflict, should_skip_stage_abandon,
};
use crate::sync::mutations::carried_rekey_stages_policy::{
    PolicyStageDriver, StagedPolicySubmitOutcome, any_stale_manifest_head_changed,
    carried_rekey_stage_stale_error_with_citations, collect_missing_carried_entries,
    expand_policy_staged_resign_targets, extract_stage_stale_citations,
    partition_carried_mutations, run_staged_policy_commit, should_stage_policy_mutations,
};
use crate::sync::mutations::{
    ContainerMutationContext, ContainerRotationPlanInput, MAX_STAGED_CARRIED_REKEYS,
    build_container_rekey_plan, parse_descendant_rekeys_required, rebase_on_deepest_ancestor,
};
use crate::sync::projections::deletion::ProvenDeletions;
use crate::sync::projections_wire::HeldProjectionCitations;

const MAX_CARRIED_REKEY_ROUNDS: usize = 4;

#[allow(clippy::too_many_arguments)]
fn resign_stale_personal_entries<S, H, K, R, C>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held: &mut HeldProjectionCitations,
    ctx: &ContainerMutationContext<'_>,
    to_resign: &[String],
    plan_state: &mut RekeyPlanState,
) -> Result<Vec<(String, Value)>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    let none = StringSet::new();
    let refreshed = fetch_verified_projections(
        storage,
        client,
        crypto,
        rng,
        held,
        to_resign,
        &none,
        None,
        &mut ProvenDeletions::default(),
        ctx,
    )?;
    let prev_req = |cid: &str| {
        plan_state
            .heads
            .iter()
            .zip(plan_state.requests.iter())
            .find(|(h, _)| h.container_id == cid)
            .map(|(_, req)| req)
    };
    if !any_stale_manifest_head_changed(to_resign, prev_req, &refreshed) {
        let (principal_heads, user_ids) =
            extract_stage_stale_citations(to_resign.iter().filter_map(|cid| prev_req(cid)));
        return Err(carried_rekey_stage_stale_error_with_citations(
            "carried-rekey stage stale due to updated cited policy or user key",
            to_resign,
            &principal_heads,
            &user_ids,
        ));
    }
    let checkpoints = ctx.load_checkpoints(storage)?;
    let resign_set: StringSet = to_resign.iter().cloned().collect();
    let mut active_paths: Vec<Value> = Vec::with_capacity(plan_state.authored_paths.len());
    let mut to_upload = Vec::with_capacity(to_resign.len());

    for ((head, request), authored_path) in plan_state
        .heads
        .iter_mut()
        .zip(plan_state.requests.iter_mut())
        .zip(plan_state.authored_paths.iter_mut())
    {
        let cid = head.container_id.clone();
        if !resign_set.contains(&cid) {
            active_paths.push(authored_path.clone());
            continue;
        }
        let served = refreshed.get(&cid).ok_or_else(|| {
            SyncError::Protocol(format!("missing refreshed projection for stale {cid}"))
        })?;
        let rebased =
            rebase_on_deepest_ancestor(served, &active_paths).unwrap_or_else(|| served.clone());
        let plan = build_container_rekey_plan(
            crypto,
            rng,
            &ContainerRotationPlanInput {
                projection: &rebased,
                keyring_entries_override: None,
                author: ctx.author,
                caller_keys: ctx.caller_keys,
                user_targets: ctx.user_targets,
                group_policies: ctx.group_policies,
                checkpoints: &checkpoints,
                known_keks: &plan_state.temp_keks,
                signed_at: ctx.now_iso,
            },
        )?;
        let _ = plan_state
            .temp_keks
            .insert(plan.container_key_epoch_id.clone(), plan.container_kek);
        let _ = plan_state
            .projections_by_id
            .insert(cid.clone(), plan.writer_projection.clone());
        *authored_path = plan.writer_projection.clone();
        *request = plan.request.clone();
        *head = plan.head;
        active_paths.push(plan.writer_projection);
        to_upload.push((cid, plan.request));
    }
    Ok(to_upload)
}

struct PersonalPolicyStageDriver<
    'a,
    'c,
    S: ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: ?Sized,
    C: ?Sized,
> {
    storage: &'a mut S,
    client: &'a mut AdminHttpClient<'c, H, K>,
    crypto: &'a C,
    rng: &'a mut R,
    held: &'a mut HeldProjectionCitations,
    actor: &'a PersonalOrgRotationActor<'a>,
    scope: &'a PrincipalMutationJournalScope,
    group_id: &'a str,
    group_policy_req: &'a mut Value,
    org_policy_req: &'a Value,
    ctx: &'a ContainerMutationContext<'a>,
    plan_state: &'a mut RekeyPlanState,
    effects: &'a mut PersonalOrgRotationEffects,
}

impl<'c, S, H, K, R, C> PolicyStageDriver<'c> for PersonalPolicyStageDriver<'_, 'c, S, H, K, R, C>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    type Http = H;
    type Clock = K;
    type Outcome = JournalSubmitOutcome;

    fn sync_client_mut(&mut self) -> &mut SyncHttpClient<'c, H, K> {
        self.client.as_sync_client_mut()
    }

    fn resign_stale(
        &mut self,
        stale_ids: &[String],
    ) -> Result<Option<Vec<(String, Value)>>, SyncError> {
        let Some(to_resign) = expand_policy_staged_resign_targets(
            &self.plan_state.heads,
            &self.plan_state.authored_paths,
            &self.plan_state.carried_container_ids,
            stale_ids,
        )?
        else {
            return Ok(None);
        };
        resign_stale_personal_entries(
            self.storage,
            self.client,
            self.crypto,
            self.rng,
            self.held,
            self.ctx,
            &to_resign,
            self.plan_state,
        )
        .map(Some)
    }

    fn collect_missing(&self, missing_ids: &[String]) -> Option<Vec<(String, Value)>> {
        collect_missing_carried_entries(
            &self.plan_state.heads,
            &self.plan_state.requests,
            &self.plan_state.carried_container_ids,
            missing_ids,
        )
    }

    fn submit(
        &mut self,
        stage_id: &str,
        inline_requests: &[Value],
    ) -> Result<StagedPolicySubmitOutcome<JournalSubmitOutcome>, SyncError> {
        if let Some(gp_obj) = self.group_policy_req.as_object_mut() {
            let _ = gp_obj.insert(
                "containerMutations".to_owned(),
                Value::Array(inline_requests.to_vec()),
            );
            let _ = gp_obj.insert(
                "carriedRekeyStageId".to_owned(),
                Value::String(stage_id.to_owned()),
            );
        }
        let compound = crate::json_obj! {
            "groupPolicy": &*self.group_policy_req,
            "organizationPolicy": self.org_policy_req,
        };
        let outcome = submit_journaled_principal_mutation(
            self.storage,
            self.client,
            self.rng,
            self.scope,
            &AuthoredPrincipalMutation::Compound {
                group_id: self.group_id.to_owned(),
                request: compound.clone(),
            },
            JournalSigningKeypair {
                public_key: self.actor.signer_signing_public_key,
                secret_key: self.actor.signer_signing_secret_key,
            },
            None,
        )?;
        Ok(match outcome {
            JournalSubmitOutcome::Committed { ref response } => {
                self.effects
                    .committed_requests
                    .push((compound, response.clone()));
                StagedPolicySubmitOutcome::Committed(outcome)
            }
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

#[allow(clippy::too_many_arguments)]
fn submit_inline_personal_policy_commit<S, H, K, R>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    rng: &mut R,
    actor: &PersonalOrgRotationActor<'_>,
    scope: &PrincipalMutationJournalScope,
    group_id: &str,
    group_policy_req: &mut Value,
    org_policy_req: &Value,
    requests: &[Value],
    effects: &mut PersonalOrgRotationEffects,
) -> Result<JournalSubmitOutcome, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    if let Some(gp_obj) = group_policy_req.as_object_mut() {
        let _ = gp_obj.remove("carriedRekeyStageId");
        let _ = gp_obj.insert(
            "containerMutations".to_owned(),
            Value::Array(requests.to_vec()),
        );
    }
    let compound = crate::json_obj! {
        "groupPolicy": &*group_policy_req,
        "organizationPolicy": org_policy_req,
    };
    let outcome = submit_journaled_principal_mutation(
        storage,
        client,
        rng,
        scope,
        &AuthoredPrincipalMutation::Compound {
            group_id: group_id.to_owned(),
            request: compound.clone(),
        },
        JournalSigningKeypair {
            public_key: actor.signer_signing_public_key,
            secret_key: actor.signer_signing_secret_key,
        },
        None,
    )?;
    if let JournalSubmitOutcome::Committed { ref response } = outcome {
        effects
            .committed_requests
            .push((compound, response.clone()));
    }
    Ok(outcome)
}

#[allow(clippy::too_many_arguments)]
pub(super) fn submit_with_carried_rekeys<S, H, K, R, C>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held: &mut HeldProjectionCitations,
    actor: &PersonalOrgRotationActor<'_>,
    organization_id: &str,
    group_id: &str,
    mut group_policy_req: Value,
    org_policy_req: &Value,
    ctx: &ContainerMutationContext<'_>,
    plan_state: &mut RekeyPlanState,
    effects: &mut PersonalOrgRotationEffects,
) -> Result<Value, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    let scope =
        build_rotation_journal_scope(client.as_sync_client().api_origin(), organization_id, actor);
    let mut round = 0_usize;
    loop {
        let (inline_requests, carried_entries) = partition_carried_mutations(
            &plan_state.heads,
            &plan_state.requests,
            &plan_state.carried_container_ids,
        );
        let outcome = if should_stage_policy_mutations(&plan_state.requests, &carried_entries) {
            let mut driver = PersonalPolicyStageDriver {
                storage,
                client,
                crypto,
                rng,
                held,
                actor,
                scope: &scope,
                group_id,
                group_policy_req: &mut group_policy_req,
                org_policy_req,
                ctx,
                plan_state,
                effects,
            };
            run_staged_policy_commit(
                &mut driver,
                organization_id,
                group_id,
                &inline_requests,
                &carried_entries,
            )?
        } else {
            submit_inline_personal_policy_commit(
                storage,
                client,
                rng,
                actor,
                &scope,
                group_id,
                &mut group_policy_req,
                org_policy_req,
                &plan_state.requests,
                effects,
            )?
        };
        match outcome {
            JournalSubmitOutcome::Committed { response } => return Ok(response),
            JournalSubmitOutcome::InitialRefusal { error }
                if round < MAX_CARRIED_REKEY_ROUNDS
                    && let Ok(Some(required_ids)) = parse_descendant_rekeys_required(&error) =>
            {
                let missing: Vec<String> = required_ids
                    .into_iter()
                    .filter(|cid| !plan_state.heads.iter().any(|h| h.container_id == *cid))
                    .collect();
                if missing.is_empty()
                    || plan_state
                        .carried_container_ids
                        .len()
                        .saturating_add(missing.len())
                        > MAX_STAGED_CARRIED_REKEYS
                {
                    return Err(error);
                }
                let none = StringSet::new();
                let fetched = fetch_verified_projections(
                    storage,
                    client,
                    crypto,
                    rng,
                    held,
                    &missing,
                    &none,
                    None,
                    &mut ProvenDeletions::default(),
                    ctx,
                )?;
                plan_state.projections_by_id.extend(fetched);
                plan_rekeys_for_ids(storage, crypto, rng, ctx, &missing, plan_state)?;
                plan_state.carried_container_ids.extend(missing);
                round += 1;
            }
            JournalSubmitOutcome::InitialRefusal { error }
            | JournalSubmitOutcome::OutcomeUnknown { error } => return Err(error),
        }
    }
}

#[cfg(test)]
#[path = "personal_org_rotation_staged_tests.rs"]
mod tests;
