//! Parameter parsers for non-group extended `remoteOrgWorkflow` operations
//! (`createOrganization`, `leaveOrganization`, `listUserOrganizations`,
//! `updateOrgProfile`, `updateRosterEntry`,
//! `setRosterTwoFactorRequired`, `loadPolicyHistory`, `importVerifiedUser`).

use serde_json::Value;
#[cfg(test)]
use tearleads_client::repos::identity_pins::IdentityPinProvenance;
#[cfg(test)]
use tearleads_core::hash::sha256_bytes;
use tearleads_engine::admin::org_leave::OrganizationLeaveMembersHead;
#[cfg(test)]
use tearleads_engine::admin::policy_history::{PolicyHistoryRead, PolicyHistorySource};
#[cfg(test)]
use tearleads_engine::admin::policy_history_page_step::PolicyHistoryPageRead;
#[cfg(test)]
use tearleads_engine::sync::hex_lower;
#[cfg(test)]
use tearleads_engine::sync::principal_sync::PrincipalPolicySignerKey;

#[cfg(test)]
use crate::commands::{opt_bool, opt_str, req_str};
use crate::commands_remote_org_groups_parse::OwnedPrincipalSigner;
#[cfg(test)]
use crate::commands_remote_org_groups_parse::{
    parse_group_commit_spec, parse_owned_signer, req_obj_field, req_u64_field,
};
#[cfg(test)]
use crate::commands_remote_org_local::OrgWorkflowSpec;
#[cfg(test)]
use crate::remote_tape::req_b64_bytes;

pub(crate) enum LeaveOrgPayload {
    Withdraw,
    PreSigned(Value),
    Sign {
        members_head: OrganizationLeaveMembersHead,
        signer: OwnedPrincipalSigner,
    },
    SignWithEnrolledDevice {
        members_head: OrganizationLeaveMembersHead,
        user_id: String,
    },
}

#[cfg(test)]
#[inline(never)]
pub(crate) fn parse_extended_org_workflow_spec(
    operation: &str,
    params: &Value,
) -> Result<OrgWorkflowSpec, (&'static str, String)> {
    match operation {
        "createGroup"
        | "deleteGroup"
        | "addUserToGroup"
        | "removeUserFromGroup"
        | "setGrant"
        | "revokeGrant" => parse_group_commit_spec(operation, params),
        "createOrganization" => parse_create_org(params),
        "provisionOrganization" => parse_provision_org(params),
        "leaveOrganization" => parse_leave_org(params),
        "listUserOrganizations" => Ok(OrgWorkflowSpec::ListUserOrganizations),
        "updateOrganizationMembership" => {
            let sync_paused = params
                .get("syncPaused")
                .and_then(Value::as_bool)
                .ok_or_else(|| {
                    crate::cmd_errors::err_msg("invalid_params", "missing boolean 'syncPaused'")
                })?;
            Ok(OrgWorkflowSpec::UpdateOrganizationMembership {
                organization_id: req_str(params, "organizationId")?.to_owned(),
                sync_paused,
            })
        }
        "updateOrgProfile" => {
            if params.get("profileDocumentId").is_none() {
                return Err(crate::cmd_errors::err_msg(
                    "invalid_params",
                    "missing 'profileDocumentId'",
                ));
            }
            Ok(OrgWorkflowSpec::UpdateOrgProfile {
                organization_id: req_str(params, "organizationId")?.to_owned(),
                profile_document_id: opt_str(params, "profileDocumentId")?.map(str::to_owned),
            })
        }
        "updateRosterEntry" => {
            if params.get("profileDocumentId").is_none() {
                return Err(crate::cmd_errors::err_msg(
                    "invalid_params",
                    "missing 'profileDocumentId'",
                ));
            }
            Ok(OrgWorkflowSpec::UpdateRosterEntry {
                organization_id: req_str(params, "organizationId")?.to_owned(),
                user_id: req_str(params, "userId")?.to_owned(),
                profile_document_id: opt_str(params, "profileDocumentId")?.map(str::to_owned),
            })
        }
        "setRosterTwoFactorRequired" => {
            let required = params
                .get("required")
                .and_then(Value::as_bool)
                .ok_or_else(|| {
                    (
                        "invalid_params",
                        "missing required boolean 'required'".to_owned(),
                    )
                })?;
            Ok(OrgWorkflowSpec::SetRosterTwoFactorRequired {
                organization_id: req_str(params, "organizationId")?.to_owned(),
                user_id: req_str(params, "userId")?.to_owned(),
                required,
            })
        }
        "loadPolicyHistory" => parse_load_policy_history(params),
        "loadPolicyHistoryPage" => parse_load_policy_history_page(params),
        "importVerifiedUser" => parse_import_verified_user(params),
        "verifyRosterRecipient" => {
            crate::commands_remote_org_admission::parse_verify_roster_recipient_spec(params)
        }
        "flushPersonalOrgRotation" => {
            crate::commands_remote_org_admission::parse_flush_personal_org_rotation_spec(params)
        }
        other => Err((
            "invalid_params",
            format!("unknown remoteOrgWorkflow operation '{other}'"),
        )),
    }
}

#[cfg(test)]
#[inline(never)]
fn parse_import_verified_user(params: &Value) -> Result<OrgWorkflowSpec, (&'static str, String)> {
    let prov_raw = opt_str(params, "provenance")?.unwrap_or("observed");
    let provenance = IdentityPinProvenance::parse(prov_raw).ok_or_else(|| {
        (
            "invalid_params",
            format!("unsupported provenance '{prov_raw}'"),
        )
    })?;
    Ok(OrgWorkflowSpec::ImportVerifiedUser {
        organization_id: opt_str(params, "organizationId")?.map(str::to_owned),
        user_id: req_str(params, "userId")?.to_owned(),
        provenance,
        expected_signing_key_fingerprint: opt_str(params, "expectedSigningKeyFingerprint")?
            .map(str::to_owned),
        expected_encapsulation_key_fingerprint: opt_str(
            params,
            "expectedEncapsulationKeyFingerprint",
        )?
        .map(str::to_owned),
        expected_bundle_fingerprint: opt_str(params, "expectedBundleFingerprint")?
            .map(str::to_owned),
        use_cached_pin: opt_bool(params, "useCachedPin", false)?,
        pin_only: opt_bool(params, "pinOnly", false)?,
    })
}

#[cfg(test)]
#[inline(never)]
fn parse_provision_org(params: &Value) -> Result<OrgWorkflowSpec, (&'static str, String)> {
    let native_subscription_restore = opt_bool(params, "nativeSubscriptionRestore", false)?;
    #[cfg(not(feature = "billing"))]
    if native_subscription_restore {
        return Err((
            "invalid_params",
            "nativeSubscriptionRestore is unavailable in this build".to_owned(),
        ));
    }
    let replaces_organization_id = opt_str(params, "replacesOrganizationId")?.map(str::to_owned);
    #[cfg(feature = "billing")]
    if native_subscription_restore && replaces_organization_id.is_some() {
        return Err((
            "invalid_params",
            "nativeSubscriptionRestore cannot be combined with replacesOrganizationId".to_owned(),
        ));
    }
    Ok(OrgWorkflowSpec::ProvisionOrganization {
        user_id: req_str(params, "userId")?.to_owned(),
        organization_profile_name: opt_str(params, "organizationProfileName")?.map(str::to_owned),
        roster_profile_nickname: opt_str(params, "rosterProfileNickname")?.map(str::to_owned),
        system_containers: crate::commands_remote_auth_parse::parse_system_containers(params)?,
        replaces_organization_id,
        #[cfg(feature = "billing")]
        native_subscription_restore,
    })
}

#[cfg(test)]
#[inline(never)]
fn parse_create_org(params: &Value) -> Result<OrgWorkflowSpec, (&'static str, String)> {
    let finalize_replacement = opt_bool(params, "finalizeReplacement", false)?;
    let native_subscription_restore = opt_bool(params, "nativeSubscriptionRestore", false)?;
    #[cfg(not(feature = "billing"))]
    if native_subscription_restore {
        return Err((
            "invalid_params",
            "nativeSubscriptionRestore is unavailable in this build".to_owned(),
        ));
    }
    let replaces_organization_id = opt_str(params, "replacesOrganizationId")?.map(str::to_owned);
    #[cfg(feature = "billing")]
    if native_subscription_restore && replaces_organization_id.is_some() {
        return Err((
            "invalid_params",
            "nativeSubscriptionRestore cannot be combined with replacesOrganizationId".to_owned(),
        ));
    }
    let replacement_signer_public_key = if params
        .get("replacementSignerPublicKeyBase64")
        .is_some_and(|v| !v.is_null())
    {
        Some(req_b64_bytes(params, "replacementSignerPublicKeyBase64")?)
    } else {
        None
    };
    if finalize_replacement {
        #[cfg(feature = "billing")]
        if native_subscription_restore {
            return Ok(OrgWorkflowSpec::CompleteNativeSubscriptionRestore {
                user_id: req_str(params, "userId")?.to_owned(),
                organization_id: req_str(params, "organizationId")?.to_owned(),
            });
        }
        let replaced = replaces_organization_id.ok_or_else(|| {
            (
                "invalid_params",
                "finalizeReplacement requires 'replacesOrganizationId'".to_owned(),
            )
        })?;
        return Ok(OrgWorkflowSpec::FinalizeOrganizationReplacement {
            replaces_organization_id: replaced,
            user_id: req_str(params, "userId")?.to_owned(),
            signer_public_key: replacement_signer_public_key,
        });
    }
    Ok(OrgWorkflowSpec::CreateOrganization {
        user_id: req_str(params, "userId")?.to_owned(),
        organization_id: req_str(params, "organizationId")?.to_owned(),
        root_container_id: req_str(params, "rootContainerId")?.to_owned(),
        request_body: req_obj_field(params, "requestBody")?.clone(),
        creation_intent: opt_str(params, "creationIntent")?.map(str::to_owned),
        replaces_organization_id,
        #[cfg(feature = "billing")]
        native_subscription_restore,
        replacement_signer_public_key,
    })
}

#[cfg(test)]
#[inline(never)]
fn parse_leave_org(params: &Value) -> Result<OrgWorkflowSpec, (&'static str, String)> {
    let organization_id = req_str(params, "organizationId")?.to_owned();
    let payload = if opt_bool(params, "withdraw", false)? {
        LeaveOrgPayload::Withdraw
    } else if let Some(req_val) = params.get("leaveRequest").filter(|v| v.is_object()) {
        LeaveOrgPayload::PreSigned(req_val.clone())
    } else {
        let mh = req_obj_field(params, "membersHead")?;
        let members_head = OrganizationLeaveMembersHead {
            principal_id: req_str(mh, "principalId")?.to_owned(),
            version: req_u64_field(mh, "version")?,
            key_epoch: req_u64_field(mh, "keyEpoch")?,
            state_hash: req_str(mh, "stateHash")?.to_owned(),
            key_fingerprint: req_str(mh, "keyFingerprint")?.to_owned(),
        };
        if params.get("actor").is_some() {
            LeaveOrgPayload::SignWithEnrolledDevice {
                members_head,
                user_id: req_str(params, "userId")?.to_owned(),
            }
        } else {
            LeaveOrgPayload::Sign {
                members_head,
                signer: parse_owned_signer(params)?,
            }
        }
    };
    Ok(OrgWorkflowSpec::LeaveOrganization {
        organization_id,
        payload,
    })
}

#[cfg(test)]
pub(crate) fn parse_policy_signers_array(
    signers_arr: &[Value],
) -> Result<Vec<PrincipalPolicySignerKey>, (&'static str, String)> {
    let mut signers = Vec::with_capacity(signers_arr.len());
    for item in signers_arr {
        let pk_field = if item.get("signingPublicKeyBase64").is_some() {
            "signingPublicKeyBase64"
        } else {
            "publicKeyBase64"
        };
        let user_id = req_str(item, "userId")?.to_owned();
        let signing_public_key = req_b64_bytes(item, pk_field)?;
        let derived_fp = hex_lower(&sha256_bytes(&signing_public_key));
        if let Some(provided_fp) = opt_str(item, "signingKeyFingerprint")?
            && !provided_fp.eq_ignore_ascii_case(&derived_fp)
        {
            return Err((
                "invalid_params",
                format!(
                    "signer '{user_id}' signingKeyFingerprint '{provided_fp}' does not match {pk_field}"
                ),
            ));
        }
        signers.push(PrincipalPolicySignerKey {
            user_id,
            signing_key_fingerprint: derived_fp,
            signing_public_key,
        });
    }
    Ok(signers)
}

#[cfg(test)]
#[inline(never)]
fn parse_load_policy_history_page(
    params: &Value,
) -> Result<OrgWorkflowSpec, (&'static str, String)> {
    let OrgWorkflowSpec::LoadPolicyHistory {
        organization_id,
        principal_type,
        principal_id,
        pinned_state_hash,
        signers,
        ..
    } = parse_load_policy_history(params)?
    else {
        return Err(crate::cmd_errors::err_msg(
            "invalid_params",
            "not a history",
        ));
    };
    Ok(OrgWorkflowSpec::LoadPolicyHistoryPage(Box::new(
        PolicyHistoryPageRead {
            history: PolicyHistoryRead {
                organization_id,
                principal_type,
                principal_id,
                source: PolicyHistorySource::Principal {
                    pinned_state_hash,
                    stage_id: None,
                },
                signers,
                external_authority: None,
                expected_references: Vec::new(),
                now_epoch_ms: 0,
            },
            before_version: params.get("beforeVersion").and_then(Value::as_u64),
        },
    )))
}

#[cfg(test)]
#[inline(never)]
fn parse_load_policy_history(params: &Value) -> Result<OrgWorkflowSpec, (&'static str, String)> {
    let signers_arr = params
        .get("signers")
        .and_then(Value::as_array)
        .ok_or_else(|| crate::cmd_errors::err_msg("invalid_params", "missing 'signers' array"))?;
    let signers = parse_policy_signers_array(signers_arr)?;
    Ok(OrgWorkflowSpec::LoadPolicyHistory {
        organization_id: req_str(params, "organizationId")?.to_owned(),
        principal_type: req_str(params, "principalType")?.to_owned(),
        principal_id: req_str(params, "principalId")?.to_owned(),
        pinned_state_hash: opt_str(params, "pinnedStateHash")?.map(str::to_owned),
        grant: opt_str(params, "grant")?.map(str::to_owned),
        known_current_state: params
            .get("knownCurrentState")
            .filter(|v| v.is_object())
            .cloned(),
        signers,
        stage_id: opt_str(params, "stageId")?.map(str::to_owned),
    })
}
