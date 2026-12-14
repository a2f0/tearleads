//! Group & principal-policy mutation executors (`createGroup`, `deleteGroup`,
//! `addUserToGroup`, `removeUserFromGroup`) backed by the write-ahead
//! `principal_mutation_journal`.

use serde_json::{Value, json};
use tearleads_engine::admin::http::AdminHttpClient;
use tearleads_engine::admin::policy_journal::{
    AuthoredPrincipalMutation, JournalSigningKeypair, JournalSubmitOutcome,
    submit_journaled_principal_mutation,
};
use tearleads_engine::admin::policy_mutations::{
    AddGroupMemberInput, GroupPolicyUpdateContext, InitialGroupPolicyInput, RemoveGroupMemberInput,
    build_add_group_member_policy, build_initial_group_policy, build_remove_group_member_policy,
};
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::executor::DefaultSyncLaneExecutor;
use tearleads_engine::sync::projections_wire::HeldProjectionCitations;

use crate::commands_remote_org_groups_parse::{
    AddGroupMemberPayload, GroupCreatePayload, JournalSubmissionSpec, RemoveGroupMemberPayload,
};
use crate::commands_remote_org_local::OrgWorkflowSpec;
use crate::commands_remote_org_remat::{
    apply_optional_committed_read_model, execute_rematerialized_group_commit,
};
use crate::commands_remote_org_rewrap::{
    persist_committed_group_policy_bundles, warm_executor_from_committed_group_policies,
};
use crate::host_bridge::{EngineHostCallbacks, FixedClock, HostRng, HostStoragePort};
use crate::remote_tape::encode_sync_error_payload;
use crate::sync_effects::StepHttpPort;

#[allow(clippy::too_many_arguments)]
#[inline(never)]
fn submit_and_encode_journal<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    client: &mut AdminHttpClient<'_, StepHttpPort, FixedClock>,
    rng: &mut HostRng<'_, H>,
    executor: Option<&mut DefaultSyncLaneExecutor>,
    journal: &JournalSubmissionSpec,
    mutation: &AuthoredPrincipalMutation,
    warm_request: Option<&Value>,
    now_iso: &str,
) -> Result<(Value, Vec<&'static str>), SyncError> {
    let outcome = submit_journaled_principal_mutation(
        storage,
        client,
        rng,
        &journal.scope,
        mutation,
        JournalSigningKeypair {
            public_key: &journal.signing_public_key,
            secret_key: &journal.signing_secret_key,
        },
        journal.read_model_cursor.as_deref(),
    )?;
    let (data, slices) = match outcome {
        JournalSubmitOutcome::Committed { response } => {
            if let Some(req) = warm_request {
                persist_committed_group_policy_bundles(
                    storage,
                    &journal.scope.organization_id,
                    req,
                    &response,
                    now_iso,
                );
                if let Some(exec) = executor {
                    warm_executor_from_committed_group_policies(exec, None, req, &response);
                }
            }
            let read_model_applied =
                apply_optional_committed_read_model(storage, journal, &response, now_iso)?;
            (
                json!({
                    "outcome": "committed",
                    "groupId": journal.group_id,
                    "response": response,
                    "readModelApplied": read_model_applied,
                }),
                vec!["org-manager", "explorer", "system-monitor"],
            )
        }
        JournalSubmitOutcome::InitialRefusal { error } => {
            let mut obj = encode_sync_error_payload(&error, false);
            if let Some(m) = obj.as_object_mut() {
                m.insert(
                    "outcome".to_owned(),
                    Value::String("initial_refusal".to_owned()),
                );
                m.insert(
                    "groupId".to_owned(),
                    Value::String(journal.group_id.clone()),
                );
            }
            (obj, Vec::new())
        }
        JournalSubmitOutcome::OutcomeUnknown { error } => {
            let mut obj = encode_sync_error_payload(&error, true);
            if let Some(m) = obj.as_object_mut() {
                m.insert(
                    "outcome".to_owned(),
                    Value::String("outcome_unknown".to_owned()),
                );
                m.insert(
                    "groupId".to_owned(),
                    Value::String(journal.group_id.clone()),
                );
            }
            (obj, vec!["org-manager", "system-monitor"])
        }
    };
    Ok((data, slices))
}

fn wrap_compound_policy(group_policy: Value, organization_policy: Option<&Value>) -> Value {
    let mut map = serde_json::Map::new();
    map.insert("groupPolicy".to_owned(), group_policy);
    if let Some(op) = organization_policy {
        map.insert("organizationPolicy".to_owned(), op.clone());
    }
    Value::Object(map)
}

#[allow(clippy::too_many_arguments)]
#[inline(never)]
pub(crate) fn execute_org_group_workflow<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    client: &mut AdminHttpClient<'_, StepHttpPort, FixedClock>,
    rng: &mut HostRng<'_, H>,
    held: &mut HeldProjectionCitations,
    executor: Option<&mut DefaultSyncLaneExecutor>,
    spec: &OrgWorkflowSpec,
    now_iso: &str,
) -> Result<(Value, Vec<&'static str>), SyncError> {
    match spec {
        OrgWorkflowSpec::CreateGroup { journal, payload } => {
            let request = build_create_group_request(rng, &journal.group_id, payload, now_iso)?;
            let mutation = AuthoredPrincipalMutation::GroupCreate {
                group_id: journal.group_id.clone(),
                request: request.clone(),
            };
            submit_and_encode_journal(
                storage,
                client,
                rng,
                executor,
                journal,
                &mutation,
                Some(&request),
                now_iso,
            )
        }
        OrgWorkflowSpec::DeleteGroup { journal, request } => {
            let mutation = AuthoredPrincipalMutation::GroupDelete {
                group_id: journal.group_id.clone(),
                request: request.clone(),
            };
            submit_and_encode_journal(
                storage, client, rng, executor, journal, &mutation, None, now_iso,
            )
        }
        OrgWorkflowSpec::AddUserToGroup {
            journal,
            payload,
            rematerialize,
        } => {
            let request = build_add_member_request(rng, payload, now_iso)?;
            if let Some(remat) = rematerialize.as_deref() {
                return execute_rematerialized_group_commit(
                    storage, client, rng, held, executor, journal, request, remat, now_iso,
                );
            }
            let mutation = AuthoredPrincipalMutation::Compound {
                group_id: journal.group_id.clone(),
                request: request.clone(),
            };
            submit_and_encode_journal(
                storage,
                client,
                rng,
                executor,
                journal,
                &mutation,
                Some(&request),
                now_iso,
            )
        }
        OrgWorkflowSpec::RemoveUserFromGroup {
            journal,
            payload,
            rematerialize,
        } => {
            let request = build_remove_member_request(rng, payload, now_iso)?;
            if let Some(remat) = rematerialize.as_deref() {
                return execute_rematerialized_group_commit(
                    storage, client, rng, held, executor, journal, request, remat, now_iso,
                );
            }
            let mutation = AuthoredPrincipalMutation::Compound {
                group_id: journal.group_id.clone(),
                request: request.clone(),
            };
            submit_and_encode_journal(
                storage,
                client,
                rng,
                executor,
                journal,
                &mutation,
                Some(&request),
                now_iso,
            )
        }
        _ => Err(SyncError::Protocol(
            "unexpected org workflow variant in group handler".to_owned(),
        )),
    }
}

#[inline(never)]
fn build_create_group_request<H: EngineHostCallbacks>(
    rng: &mut HostRng<'_, H>,
    group_id: &str,
    payload: &GroupCreatePayload,
    now_iso: &str,
) -> Result<Value, SyncError> {
    match payload {
        GroupCreatePayload::PreAuthored(req) => Ok(req.clone()),
        GroupCreatePayload::Author(a) => {
            let borrowed = a.signer.borrow();
            let signed = build_initial_group_policy(
                rng,
                &borrowed,
                &InitialGroupPolicyInput {
                    group_id,
                    payload_ciphertext: &a.payload_ciphertext,
                    initial_projection: &a.initial_projection,
                    initial_member_targets: &a.initial_member_targets,
                    initial_grants: &a.initial_grants,
                    external_authority: a.external_authority.as_ref(),
                    signed_at: now_iso,
                },
            )?;
            let mut map = serde_json::Map::new();
            map.insert("groupId".to_owned(), Value::String(group_id.to_owned()));
            if let Some(n) = &a.name {
                map.insert("name".to_owned(), Value::String(n.clone()));
            }
            map.insert("initialGroupPolicy".to_owned(), signed.request_json);
            if let Some(op) = &a.organization_policy {
                map.insert("organizationPolicy".to_owned(), op.clone());
            }
            Ok(Value::Object(map))
        }
    }
}

#[inline(never)]
fn build_add_member_request<H: EngineHostCallbacks>(
    rng: &mut HostRng<'_, H>,
    payload: &AddGroupMemberPayload,
    now_iso: &str,
) -> Result<Value, SyncError> {
    match payload {
        AddGroupMemberPayload::PreAuthored(req) => Ok(req.clone()),
        AddGroupMemberPayload::Author(a) => {
            let borrowed = a.signer.borrow();
            let signed = build_add_group_member_policy(
                rng,
                &borrowed,
                &AddGroupMemberInput {
                    context: GroupPolicyUpdateContext {
                        current: &a.current,
                        external_authority: a.external_authority.as_ref(),
                        signed_at: now_iso,
                        container_mutations: a.container_mutations.as_deref(),
                    },
                    target_member: &a.target_member,
                    target_encryption: &a.target_encryption,
                    current_member_targets: &a.current_member_targets,
                    signer_encryption_secret_key: a
                        .signer_encryption_secret_key
                        .as_deref()
                        .map(Vec::as_slice),
                },
            )?;
            Ok(wrap_compound_policy(
                signed.request_json,
                a.organization_policy.as_ref(),
            ))
        }
    }
}

#[inline(never)]
fn build_remove_member_request<H: EngineHostCallbacks>(
    rng: &mut HostRng<'_, H>,
    payload: &RemoveGroupMemberPayload,
    now_iso: &str,
) -> Result<Value, SyncError> {
    match payload {
        RemoveGroupMemberPayload::PreAuthored(req) => Ok(req.clone()),
        RemoveGroupMemberPayload::Author(a) => {
            let borrowed = a.signer.borrow();
            let signed = build_remove_group_member_policy(
                rng,
                &borrowed,
                &RemoveGroupMemberInput {
                    context: GroupPolicyUpdateContext {
                        current: &a.current,
                        external_authority: a.external_authority.as_ref(),
                        signed_at: now_iso,
                        container_mutations: a.container_mutations.as_deref(),
                    },
                    removed_user_id: &a.removed_user_id,
                    remaining_member_targets: &a.remaining_member_targets,
                },
            )?;
            Ok(wrap_compound_policy(
                signed.request_json,
                a.organization_policy.as_ref(),
            ))
        }
    }
}
