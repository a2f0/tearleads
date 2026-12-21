//! Step-driven remote organization mutation & query workflow executors for
//! `createOrganization`, `leaveOrganization`, `listUserOrganizations`,
//! `updateOrgProfile`, `updateRosterEntry`,
//! `setRosterTwoFactorRequired`, `loadPolicyHistory`, and `importVerifiedUser`
//! (delegating group commits to `commands_remote_org_groups`).

use serde_json::Value;
use tearleads_engine::admin::http::AdminHttpClient;
#[cfg(feature = "billing")]
use tearleads_engine::admin::org_create::remove_native_restore_provisioning_attempt;
use tearleads_engine::admin::org_create::{
    CreateOrganizationOutcome, CreateOrganizationResponse, CreateOrganizationSubmitRequest,
    finalize_organization_replacement, submit_organization_creation,
};
use tearleads_engine::admin::org_grants::{
    OrganizationMembership, OrganizationRosterUser, file_organization_leave_request,
    list_organization_memberships, set_organization_roster_two_factor,
    sign_organization_leave_request, update_organization_membership, update_organization_profile,
    update_organization_roster_profile, withdraw_organization_leave_request,
};
use tearleads_engine::admin::org_leave::OrganizationLeaveRequest;
use tearleads_engine::auth::register::{ProvisionOrganizationInput, provision_organization};
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::json_obj;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::executor::DefaultSyncLaneExecutor;
use tearleads_engine::sync::projections_wire::HeldProjectionCitations;
use tearleads_engine::sync::recipient_checkpoints::RecipientCheckpoints;

use crate::commands_remote_org_admission::exec_verify_roster_recipient;
use crate::commands_remote_org_groups::execute_group_commit;
use crate::commands_remote_org_local::OrgWorkflowSpec;
use crate::commands_remote_org_parse::LeaveOrgPayload;
use crate::commands_remote_org_stored_key::{keep_verified_key_state, stored_key};
use crate::commands_remote_rotation_marker::exec_settled_personal_org_rotation;
use crate::host_bridge::{EngineHostCallbacks, FixedClock, HostRng, HostStoragePort};
use crate::sync_effects::StepHttpPort;

#[inline(never)]
fn encode_create_org_response(resp: &CreateOrganizationResponse) -> Value {
    json_obj! {
        "organizationId": &resp.organization_id,
        "userId": &resp.user_id,
        "rootContainerId": &resp.root_container_id,
        "rootMetadataDocumentId": &resp.root_metadata_document_id,
        "rootMetadataAccessEpoch": resp.root_metadata_access_epoch,
        "rootMetadataAccessStateHash": &resp.root_metadata_access_state_hash,
        "rootBundleDigest": &resp.root_bundle_digest,
        "organizationMetadataContainerId": &resp.organization_metadata_container_id,
        "raw": &resp.raw,
    }
}

#[inline(never)]
fn encode_membership(m: &OrganizationMembership) -> Value {
    json_obj! {
        "organizationId": &m.organization_id,
        "isPersonalOrganizationOwner": m.is_personal_organization_owner,
        "syncPaused": m.sync_paused,
        "leaveRequestedAt": &m.leave_requested_at,
    }
}

#[inline(never)]
fn encode_roster_user(u: &OrganizationRosterUser) -> Value {
    json_obj! {
        "userId": &u.user_id,
        "status": &u.status,
        "isPersonalOrganizationOwner": u.is_personal_organization_owner,
        "isSelf": u.is_self,
        "twoFactorRequired": u.two_factor_required,
        "signingKeyFingerprint": &u.signing_key_fingerprint,
        "encapsulationKeyFingerprint": &u.encapsulation_key_fingerprint,
        "profileDocumentId": &u.profile_document_id,
        "leaveRequest": u.leave_request.as_ref().map(OrganizationLeaveRequest::to_json),
        "createdAt": &u.created_at,
        "joinedAt": &u.joined_at,
        "updatedAt": &u.updated_at,
        "disabledAt": &u.disabled_at,
        "disabledByUserId": &u.disabled_by_user_id,
    }
}

#[inline(never)]
fn exec_provision_org<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    client: &mut AdminHttpClient<'_, StepHttpPort, FixedClock>,
    rng: &mut HostRng<'_, H>,
    executor: Option<&mut DefaultSyncLaneExecutor>,
    spec: &OrgWorkflowSpec,
    now_iso: &str,
) -> Result<(Value, Vec<&'static str>), SyncError> {
    let OrgWorkflowSpec::ProvisionOrganization {
        user_id,
        organization_profile_name,
        roster_profile_nickname,
        system_containers,
        replaces_organization_id,
        #[cfg(feature = "billing")]
        native_subscription_restore,
    } = spec
    else {
        return Err(SyncError::Protocol(
            "expected ProvisionOrganization spec".to_owned(),
        ));
    };
    let key_before = stored_key(storage, client, user_id)?;
    let provisioned = match provision_organization(
        storage,
        client,
        &PureRustBulkCrypto,
        rng,
        &ProvisionOrganizationInput {
            user_id,
            organization_profile_name: organization_profile_name.as_deref(),
            roster_profile_nickname: roster_profile_nickname.as_deref(),
            system_containers,
            replaces_organization_id: replaces_organization_id.as_deref(),
            #[cfg(feature = "billing")]
            native_subscription_restore: *native_subscription_restore,
            now_iso,
        },
    ) {
        Ok(provisioned) => provisioned,
        // Return `Ok` with `outcome: "failed"` on HTTP or transport failure so
        // `run_in_remote_savepoint` commits the durable `organization_provisioning_attempts`
        // row for deterministic retry.
        Err(SyncError::HttpStatus {
            status,
            code,
            message,
            ..
        }) => {
            return Ok((
                json_obj! {
                    "outcome": "failed",
                    "status": status,
                    "code": code,
                    "error": message,
                },
                Vec::new(),
            ));
        }
        Err(SyncError::Port(err)) => {
            return Ok((
                json_obj! {
                    "outcome": "failed",
                    "error": err.to_string(),
                },
                Vec::new(),
            ));
        }
        // `Ok` again, to keep what the client has just verified: that this device
        // was removed, or that its key is old.
        Err(err) => {
            return keep_verified_key_state(storage, client, user_id, &key_before, err, now_iso);
        }
    };
    if !provisioned.adopted_replacement
        && let Some(exec) = executor
    {
        provisioned.primed.apply_to_executor(exec);
    }
    Ok((
        json_obj! {
            "outcome": "created",
            "organizationId": provisioned.organization_id,
            "userId": provisioned.user_id,
            "rootContainerId": provisioned.root_container_id,
            "rootMetadataDocumentId": provisioned.root_metadata_document_id,
            "organizationMetadataContainerId": provisioned.organization_metadata_container_id,
            "rosterProfileContainerId": provisioned.roster_profile_container_id,
            "rootBundleDigest": provisioned.root_bundle_digest,
            "adoptedReplacement": provisioned.adopted_replacement,
            "raw": provisioned.raw,
        },
        vec!["org-manager", "explorer", "system-monitor"],
    ))
}

#[inline(never)]
fn exec_org_grant_or_roster(
    client: &mut AdminHttpClient<'_, StepHttpPort, FixedClock>,
    spec: &OrgWorkflowSpec,
) -> Result<(Value, Vec<&'static str>), SyncError> {
    match spec {
        OrgWorkflowSpec::ListUserOrganizations => {
            let list = list_organization_memberships(client)?;
            let items: Vec<Value> = list.memberships.iter().map(encode_membership).collect();
            Ok((
                json_obj! { "memberships": items, "revision": list.revision },
                Vec::new(),
            ))
        }
        OrgWorkflowSpec::UpdateOrganizationMembership {
            organization_id,
            sync_paused,
        } => {
            let membership = update_organization_membership(client, organization_id, *sync_paused)?;
            Ok((
                json_obj! { "membership": encode_membership(&membership) },
                vec!["org-manager", "system-monitor", "runtime"],
            ))
        }
        OrgWorkflowSpec::UpdateOrgProfile {
            organization_id,
            profile_document_id,
        } => {
            let binding = update_organization_profile(
                client,
                organization_id,
                profile_document_id.as_deref(),
            )?;
            Ok((
                json_obj! {
                    "organizationId": binding.organization_id,
                    "profileDocumentId": binding.profile_document_id,
                },
                vec!["org-manager", "system-monitor"],
            ))
        }
        OrgWorkflowSpec::UpdateRosterEntry {
            organization_id,
            user_id,
            profile_document_id,
        } => {
            let roster = update_organization_roster_profile(
                client,
                organization_id,
                user_id,
                profile_document_id.as_deref(),
            )?;
            Ok((
                json_obj! { "rosterUser": encode_roster_user(&roster) },
                vec!["org-manager", "system-monitor"],
            ))
        }
        OrgWorkflowSpec::SetRosterTwoFactorRequired {
            organization_id,
            user_id,
            required,
        } => {
            let roster =
                set_organization_roster_two_factor(client, organization_id, user_id, *required)?;
            Ok((
                json_obj! { "rosterUser": encode_roster_user(&roster) },
                vec!["org-manager", "system-monitor"],
            ))
        }
        _ => Err(SyncError::Protocol(
            "expected org grant/roster workflow spec".to_owned(),
        )),
    }
}

#[allow(clippy::too_many_arguments)]
#[inline(never)]
pub(crate) fn execute_extended_org_workflow<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    client: &mut AdminHttpClient<'_, StepHttpPort, FixedClock>,
    rng: &mut HostRng<'_, H>,
    held: &mut HeldProjectionCitations,
    executor: Option<&mut DefaultSyncLaneExecutor>,
    spec: &OrgWorkflowSpec,
    now_ms: u64,
    now_iso: &str,
) -> Result<(Value, Vec<&'static str>), SyncError> {
    match spec {
        OrgWorkflowSpec::GroupCommit(inner) => {
            execute_group_commit(storage, client, rng, held, executor, inner, now_iso)
        }
        OrgWorkflowSpec::CreateOrganization { .. }
        | OrgWorkflowSpec::FinalizeOrganizationReplacement { .. } => {
            exec_org_creation(storage, client, held, executor, spec, now_iso)
        }
        #[cfg(feature = "billing")]
        OrgWorkflowSpec::CompleteNativeSubscriptionRestore {
            user_id,
            organization_id,
        } => exec_complete_native_restore(storage, client, user_id, organization_id),
        OrgWorkflowSpec::ProvisionOrganization { .. } => {
            exec_provision_org(storage, client, rng, executor, spec, now_iso)
        }
        OrgWorkflowSpec::LeaveOrganization {
            organization_id,
            payload,
        } => exec_leave_org(storage, client, rng, organization_id, payload, now_iso),
        OrgWorkflowSpec::ListUserOrganizations
        | OrgWorkflowSpec::UpdateOrganizationMembership { .. }
        | OrgWorkflowSpec::UpdateOrgProfile { .. }
        | OrgWorkflowSpec::UpdateRosterEntry { .. }
        | OrgWorkflowSpec::SetRosterTwoFactorRequired { .. } => {
            exec_org_grant_or_roster(client, spec)
        }
        OrgWorkflowSpec::LoadPolicyHistory { .. }
        | OrgWorkflowSpec::LoadPolicyHistoryPage(_)
        | OrgWorkflowSpec::ImportVerifiedUser { .. } => Err(SyncError::Protocol(
            "verified reads do not run as replayed workflows".to_owned(),
        )),
        OrgWorkflowSpec::VerifyRosterRecipient(inner) => {
            exec_verify_roster_recipient(storage, client, inner, now_iso)
        }
        OrgWorkflowSpec::FlushPersonalOrgRotation(inner) => exec_settled_personal_org_rotation(
            storage, client, rng, held, executor, inner, now_ms, now_iso,
        ),
        _ => Err(SyncError::Protocol(
            "unexpected org workflow variant in extended handler".to_owned(),
        )),
    }
}

#[inline(never)]
fn exec_org_creation<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    client: &mut AdminHttpClient<'_, StepHttpPort, FixedClock>,
    held: &mut HeldProjectionCitations,
    executor: Option<&mut DefaultSyncLaneExecutor>,
    spec: &OrgWorkflowSpec,
    now_iso: &str,
) -> Result<(Value, Vec<&'static str>), SyncError> {
    match spec {
        OrgWorkflowSpec::CreateOrganization {
            user_id,
            organization_id,
            root_container_id,
            request_body,
            creation_intent,
            replaces_organization_id,
            #[cfg(feature = "billing")]
            native_subscription_restore,
            replacement_signer_public_key,
        } => {
            let outcome = submit_organization_creation(
                storage,
                client,
                &CreateOrganizationSubmitRequest {
                    user_id: user_id.clone(),
                    organization_id: organization_id.clone(),
                    root_container_id: root_container_id.clone(),
                    request_body: request_body.clone(),
                    creation_intent: creation_intent.clone(),
                    replaces_organization_id: replaces_organization_id.clone(),
                    #[cfg(feature = "billing")]
                    native_subscription_restore: *native_subscription_restore,
                    replacement_signer_public_key: replacement_signer_public_key.clone(),
                    now_iso: now_iso.to_owned(),
                },
            )?;
            let (data, slices) = match outcome {
                CreateOrganizationOutcome::Created {
                    response,
                    adopted_replacement,
                } => {
                    let mut obj = encode_create_org_response(&response);
                    if let Some(m) = obj.as_object_mut() {
                        m.insert("outcome".to_owned(), Value::String("created".to_owned()));
                        m.insert(
                            "adoptedReplacement".to_owned(),
                            Value::Bool(adopted_replacement),
                        );
                    }
                    (obj, vec!["org-manager", "explorer", "system-monitor"])
                }
                CreateOrganizationOutcome::StaleUserKeyEpoch => {
                    (json_obj! { "outcome": "stale_user_key_epoch" }, Vec::new())
                }
                CreateOrganizationOutcome::CreationPurged => {
                    (json_obj! { "outcome": "creation_purged" }, Vec::new())
                }
            };
            Ok((data, slices))
        }
        OrgWorkflowSpec::FinalizeOrganizationReplacement {
            replaces_organization_id,
            user_id,
            signer_public_key,
        } => {
            let resolved_signer_pk = signer_public_key
                .as_deref()
                .or_else(|| {
                    executor
                        .as_deref()
                        .map(|exec| exec.author().signer_public_key.as_slice())
                })
                .unwrap_or(&[]);
            let resp = finalize_organization_replacement(
                storage,
                client,
                replaces_organization_id,
                user_id,
                resolved_signer_pk,
                now_iso,
            )?;
            *held = HeldProjectionCitations::default();
            if let Some(exec) = executor {
                exec.clear_prefetched_doc_caches();
            }
            let mut obj = encode_create_org_response(&resp);
            if let Some(m) = obj.as_object_mut() {
                m.insert("outcome".to_owned(), Value::String("finalized".to_owned()));
            }
            Ok((obj, vec!["org-manager", "explorer", "system-monitor"]))
        }
        _ => Err(SyncError::Protocol("expected org creation spec".to_owned())),
    }
}

#[cfg(feature = "billing")]
#[inline(never)]
fn exec_complete_native_restore<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    client: &AdminHttpClient<'_, StepHttpPort, FixedClock>,
    user_id: &str,
    organization_id: &str,
) -> Result<(Value, Vec<&'static str>), SyncError> {
    if client
        .as_sync_client()
        .session()
        .map(|s| s.user_id.as_str())
        != Some(user_id)
    {
        return Err(SyncError::Protocol(
            "authenticated session user does not match nativeSubscriptionRestore userId".to_owned(),
        ));
    }
    let removed = remove_native_restore_provisioning_attempt(storage, user_id, organization_id)?;
    Ok((
        json_obj! {
            "outcome": "finalized",
            "organizationId": organization_id,
            "removed": removed,
        },
        Vec::new(),
    ))
}

#[inline(never)]
fn exec_leave_org<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    client: &mut AdminHttpClient<'_, StepHttpPort, FixedClock>,
    rng: &mut HostRng<'_, H>,
    organization_id: &str,
    payload: &LeaveOrgPayload,
    now_iso: &str,
) -> Result<(Value, Vec<&'static str>), SyncError> {
    match payload {
        LeaveOrgPayload::Withdraw => {
            let membership = withdraw_organization_leave_request(client, organization_id)?;
            Ok((
                json_obj! { "outcome": "withdrawn", "membership": encode_membership(&membership) },
                vec!["org-manager", "system-monitor"],
            ))
        }
        LeaveOrgPayload::PreSigned(raw) => {
            let req = OrganizationLeaveRequest::from_json(raw)?;
            let membership = file_organization_leave_request(client, &req)?;
            Ok((
                json_obj! {
                    "outcome": "filed",
                    "membership": encode_membership(&membership),
                    "leaveRequest": req.to_json(),
                },
                vec!["org-manager", "system-monitor"],
            ))
        }
        LeaveOrgPayload::SignWithEnrolledDevice { .. } => Err(SyncError::protocol(
            "the enrolled device's signing key was not loaded",
        )),
        LeaveOrgPayload::Sign {
            members_head,
            signer,
        } => {
            let borrowed = signer.borrow(RecipientCheckpoints::load(storage)?);
            let signed = sign_organization_leave_request(
                rng,
                &borrowed,
                organization_id,
                now_iso,
                members_head,
            )?;
            let membership = file_organization_leave_request(client, &signed)?;
            Ok((
                json_obj! {
                    "outcome": "filed",
                    "membership": encode_membership(&membership),
                    "leaveRequest": signed.to_json(),
                },
                vec!["org-manager", "system-monitor"],
            ))
        }
    }
}
