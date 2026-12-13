//! Step-driven remote organization mutation & query workflow executors for
//! `createOrganization`, `leaveOrganization`, `listUserOrganizations`,
//! `revokeGrant`, `updateOrgProfile`, `updateRosterEntry`,
//! `setRosterTwoFactorRequired`, `loadPolicyHistory`, and `importVerifiedUser`
//! (delegating group journal mutations to `commands_remote_org_groups`).

use serde_json::{Value, json};
use tearleads_engine::admin::http::AdminHttpClient;
use tearleads_engine::admin::org_create::{
    CreateOrganizationOutcome, CreateOrganizationResponse, CreateOrganizationSubmitRequest,
    finalize_organization_replacement, submit_organization_creation,
};
use tearleads_engine::admin::org_grants::{
    OrganizationMembership, OrganizationRosterUser, PrincipalGrantRetirementPin,
    file_organization_leave_request, list_organization_memberships, revoke_container_grant,
    set_organization_roster_two_factor, sign_organization_leave_request,
    update_organization_profile, update_organization_roster_profile,
    withdraw_organization_leave_request,
};
use tearleads_engine::admin::org_leave::OrganizationLeaveRequest;
use tearleads_engine::admin::policy_history::{
    PrincipalHistoryFetchRequest, ProjectionHistoryFetchRequest,
    fetch_and_verify_principal_policy_history, fetch_and_verify_projection_policy_history,
};
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::auth::fetch_and_pin_user_identity;

use crate::commands_remote_org_groups::execute_org_group_workflow;
use crate::commands_remote_org_local::OrgWorkflowSpec;
use crate::commands_remote_org_parse::LeaveOrgPayload;
use crate::host_bridge::{EngineHostCallbacks, FixedClock, HostRng, HostStoragePort};
use crate::sync_effects::StepHttpPort;

#[inline(never)]
fn encode_create_org_response(resp: &CreateOrganizationResponse) -> Value {
    json!({
        "organizationId": resp.organization_id,
        "userId": resp.user_id,
        "rootContainerId": resp.root_container_id,
        "rootMetadataDocumentId": resp.root_metadata_document_id,
        "rootMetadataAccessEpoch": resp.root_metadata_access_epoch,
        "rootMetadataAccessStateHash": resp.root_metadata_access_state_hash,
        "rootBundleDigest": resp.root_bundle_digest,
        "organizationMetadataContainerId": resp.organization_metadata_container_id,
        "raw": resp.raw,
    })
}

#[inline(never)]
fn encode_membership(m: &OrganizationMembership) -> Value {
    json!({
        "organizationId": m.organization_id,
        "isPersonalOrganizationOwner": m.is_personal_organization_owner,
        "syncPaused": m.sync_paused,
        "leaveRequestedAt": m.leave_requested_at,
    })
}

#[inline(never)]
fn encode_roster_user(u: &OrganizationRosterUser) -> Value {
    json!({
        "userId": u.user_id,
        "status": u.status,
        "isPersonalOrganizationOwner": u.is_personal_organization_owner,
        "isSelf": u.is_self,
        "twoFactorRequired": u.two_factor_required,
        "signingKeyFingerprint": u.signing_key_fingerprint,
        "encapsulationKeyFingerprint": u.encapsulation_key_fingerprint,
        "profileDocumentId": u.profile_document_id,
        "leaveRequest": u.leave_request.as_ref().map(OrganizationLeaveRequest::to_json),
        "createdAt": u.created_at,
        "joinedAt": u.joined_at,
        "updatedAt": u.updated_at,
        "disabledAt": u.disabled_at,
        "disabledByUserId": u.disabled_by_user_id,
    })
}

#[inline(never)]
pub(crate) fn execute_extended_org_workflow<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    client: &mut AdminHttpClient<'_, StepHttpPort, FixedClock>,
    rng: &mut HostRng<'_, H>,
    spec: &OrgWorkflowSpec,
    now_ms: u64,
    now_iso: &str,
) -> Result<(Value, Vec<&'static str>), SyncError> {
    match spec {
        OrgWorkflowSpec::CreateGroup { .. }
        | OrgWorkflowSpec::DeleteGroup { .. }
        | OrgWorkflowSpec::AddUserToGroup { .. }
        | OrgWorkflowSpec::RemoveUserFromGroup { .. } => {
            execute_org_group_workflow(storage, client, rng, spec, now_iso)
        }
        OrgWorkflowSpec::CreateOrganization { .. }
        | OrgWorkflowSpec::FinalizeOrganizationReplacement { .. } => {
            exec_org_creation(storage, client, spec, now_iso)
        }
        OrgWorkflowSpec::LeaveOrganization {
            organization_id,
            payload,
        } => exec_leave_org(client, rng, organization_id, payload, now_iso),
        OrgWorkflowSpec::ListUserOrganizations => {
            let list = list_organization_memberships(client)?;
            let items: Vec<Value> = list.memberships.iter().map(encode_membership).collect();
            Ok((
                json!({ "memberships": items, "revision": list.revision }),
                Vec::new(),
            ))
        }
        OrgWorkflowSpec::RevokeGrant {
            container_id,
            request,
            retirement_pin,
        } => {
            let pin = retirement_pin
                .as_ref()
                .map(|p| PrincipalGrantRetirementPin {
                    organization_id: &p.organization_id,
                    principal_id: &p.principal_id,
                    policy_state_hash: &p.policy_state_hash,
                });
            let response = revoke_container_grant(storage, client, container_id, request, pin)?;
            Ok((
                json!({
                    "containerId": container_id,
                    "response": response,
                    "retirementPinned": pin.is_some(),
                }),
                vec!["org-manager", "explorer", "system-monitor"],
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
                json!({
                    "organizationId": binding.organization_id,
                    "profileDocumentId": binding.profile_document_id,
                }),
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
                json!({ "rosterUser": encode_roster_user(&roster) }),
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
                json!({ "rosterUser": encode_roster_user(&roster) }),
                vec!["org-manager", "system-monitor"],
            ))
        }
        OrgWorkflowSpec::LoadPolicyHistory { .. } => {
            exec_load_policy_history(storage, client, spec, now_ms, now_iso)
        }
        OrgWorkflowSpec::ImportVerifiedUser { .. } => {
            exec_import_verified_user(storage, client, spec, now_iso)
        }
        _ => Err(SyncError::Protocol(
            "unexpected org workflow variant in extended handler".to_owned(),
        )),
    }
}

#[inline(never)]
fn exec_org_creation<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    client: &mut AdminHttpClient<'_, StepHttpPort, FixedClock>,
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
                    (json!({ "outcome": "stale_user_key_epoch" }), Vec::new())
                }
                CreateOrganizationOutcome::CreationPurged => {
                    (json!({ "outcome": "creation_purged" }), Vec::new())
                }
            };
            Ok((data, slices))
        }
        OrgWorkflowSpec::FinalizeOrganizationReplacement {
            replaces_organization_id,
            user_id,
            signer_public_key,
        } => {
            let resp = finalize_organization_replacement(
                storage,
                client,
                replaces_organization_id,
                user_id,
                signer_public_key,
                now_iso,
            )?;
            let mut obj = encode_create_org_response(&resp);
            if let Some(m) = obj.as_object_mut() {
                m.insert("outcome".to_owned(), Value::String("finalized".to_owned()));
            }
            Ok((obj, vec!["org-manager", "explorer", "system-monitor"]))
        }
        _ => Err(SyncError::Protocol("expected org creation spec".to_owned())),
    }
}

#[inline(never)]
fn exec_leave_org<H: EngineHostCallbacks>(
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
                json!({ "outcome": "withdrawn", "membership": encode_membership(&membership) }),
                vec!["org-manager", "system-monitor"],
            ))
        }
        LeaveOrgPayload::PreSigned(raw) => {
            let req = OrganizationLeaveRequest::from_json(raw)?;
            let membership = file_organization_leave_request(client, &req)?;
            Ok((
                json!({
                    "outcome": "filed",
                    "membership": encode_membership(&membership),
                    "leaveRequest": req.to_json(),
                }),
                vec!["org-manager", "system-monitor"],
            ))
        }
        LeaveOrgPayload::Sign {
            members_head,
            signer,
        } => {
            let borrowed = signer.borrow();
            let signed = sign_organization_leave_request(
                rng,
                &borrowed,
                organization_id,
                now_iso,
                members_head,
            )?;
            let membership = file_organization_leave_request(client, &signed)?;
            Ok((
                json!({
                    "outcome": "filed",
                    "membership": encode_membership(&membership),
                    "leaveRequest": signed.to_json(),
                }),
                vec!["org-manager", "system-monitor"],
            ))
        }
    }
}

#[inline(never)]
fn exec_load_policy_history<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    client: &mut AdminHttpClient<'_, StepHttpPort, FixedClock>,
    spec: &OrgWorkflowSpec,
    now_ms: u64,
    now_iso: &str,
) -> Result<(Value, Vec<&'static str>), SyncError> {
    let OrgWorkflowSpec::LoadPolicyHistory {
        organization_id,
        principal_type,
        principal_id,
        pinned_state_hash,
        grant,
        known_current_state,
        signers,
        external_authority,
        expected_references,
        stage_id,
    } = spec
    else {
        return Err(SyncError::Protocol(
            "expected LoadPolicyHistory spec".to_owned(),
        ));
    };
    let now_epoch_ms = i64::try_from(now_ms).unwrap_or(i64::MAX);
    let summary = if let Some(grant_token) = grant.as_deref() {
        fetch_and_verify_projection_policy_history(
            storage,
            client,
            &ProjectionHistoryFetchRequest {
                organization_id,
                principal_type,
                principal_id,
                grant: grant_token,
                known_current_state: known_current_state.as_ref(),
                signers,
                external_authority: external_authority.as_ref(),
                expected_references,
                now_iso,
                now_epoch_ms,
            },
        )?
    } else {
        fetch_and_verify_principal_policy_history(
            storage,
            client,
            &PrincipalHistoryFetchRequest {
                organization_id,
                principal_type,
                principal_id,
                pinned_state_hash: pinned_state_hash.as_deref(),
                signers,
                external_authority: external_authority.as_ref(),
                expected_references,
                now_iso,
                now_epoch_ms,
                stage_id: stage_id.as_deref(),
            },
        )?
    };
    Ok((
        json!({
            "scopeId": summary.scope_id,
            "head": summary.head.to_json(),
            "indexRootHash": summary.index_root_hash,
            "treeSize": summary.tree_size,
            "pagesFetched": summary.pages_fetched,
        }),
        vec!["org-manager", "system-monitor"],
    ))
}

#[inline(never)]
fn exec_import_verified_user<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    client: &mut AdminHttpClient<'_, StepHttpPort, FixedClock>,
    spec: &OrgWorkflowSpec,
    now_iso: &str,
) -> Result<(Value, Vec<&'static str>), SyncError> {
    let OrgWorkflowSpec::ImportVerifiedUser {
        user_id,
        provenance,
        expected_signing_key_fingerprint,
        expected_encapsulation_key_fingerprint,
    } = spec
    else {
        return Err(SyncError::Protocol(
            "expected ImportVerifiedUser spec".to_owned(),
        ));
    };
    let pin = fetch_and_pin_user_identity(
        storage,
        client.as_sync_client_mut(),
        user_id,
        *provenance,
        now_iso,
    )?;
    if let Some(expected) = expected_signing_key_fingerprint.as_deref()
        && pin.signing_key_fingerprint != expected
    {
        return Err(SyncError::Crypto(
            "fetched user signingKeyFingerprint does not match expected fingerprint".to_owned(),
        ));
    }
    if let Some(expected) = expected_encapsulation_key_fingerprint.as_deref()
        && pin.encapsulation_key_fingerprint != expected
    {
        return Err(SyncError::Crypto(
            "fetched user encapsulationKeyFingerprint does not match expected fingerprint"
                .to_owned(),
        ));
    }
    Ok((
        json!({
            "identityTrustDomain": pin.identity_trust_domain,
            "userId": pin.user_id,
            "signingPublicKey": pin.signing_public_key,
            "signingKeyFingerprint": pin.signing_key_fingerprint,
            "encapsulationPublicKey": pin.encapsulation_public_key,
            "encapsulationKeyFingerprint": pin.encapsulation_key_fingerprint,
            "provenance": pin.provenance.as_str(),
            "firstSeenAt": pin.first_seen_at,
        }),
        vec!["contacts", "org-manager"],
    ))
}
