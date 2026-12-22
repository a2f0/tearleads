//! Typed Protobuf decoder for `RemoteOrgWorkflowRequest`.

use tearleads_client::repos::identity_pins::IdentityPinProvenance;
use tearleads_engine::admin::org_usage::PendingBlobDeletionsQuery;
use tearleads_engine::admin::policy_history::{PolicyHistoryRead, PolicyHistorySource};
use tearleads_engine::admin::policy_history_page_step::PolicyHistoryPageRead;
use tearleads_proto::engine::v1::{
    IdentityPinProvenance as ProtoPinProvenance, RemoteOrgWorkflowOperation,
    RemoteOrgWorkflowRequest,
};

use crate::commands_remote_auth_parse::OwnedDeviceActor;
use crate::commands_remote_org_admission::{
    FlushPersonalOrgRotationSpec, VerifyRosterRecipientSpec,
};
use crate::commands_remote_org_local::OrgWorkflowSpec;
use crate::commands_remote_org_parse::LeaveOrgPayload;
use crate::proto_dispatch::{EngineProtoError, require_opt_non_empty};
use crate::proto_org_encode::{decode_journal_scope_proto, decode_pin_provenance};
use crate::proto_remote_auth_shared::{
    decode_device_actor, decode_operation_enum, decode_org_profile_and_containers, opt_string,
    require_bytes,
};
use crate::proto_remote_containers::{
    decode_json_object_str, decode_opt_json_object, decode_req_json_object,
};
use crate::proto_remote_org_groups::decode_group_commit;
use crate::proto_remote_org_shared::{
    decode_leave_members_head_proto, decode_policy_signers_proto, decode_principal_signer_proto,
};

/// Decoded `RemoteOrgWorkflowRequest` payload routed by `commands_remote`.
pub(crate) enum DecodedRemoteOrgWorkflow {
    SyncReadModel {
        organization_id: String,
        requester_user_id: String,
    },
    Spec(Box<OrgWorkflowSpec>),
}

fn decode_opt_non_empty_bytes(
    raw: Option<&Vec<u8>>,
    field: &str,
) -> Result<Option<Vec<u8>>, EngineProtoError> {
    match raw {
        None => Ok(None),
        Some(bytes) if bytes.is_empty() => Err(EngineProtoError::invalid_argument(format!(
            "optional field '{field}' must not be empty"
        ))),
        Some(bytes) => Ok(Some(bytes.clone())),
    }
}

fn decode_profile_document_id_update(
    req: &RemoteOrgWorkflowRequest,
) -> Result<Option<String>, EngineProtoError> {
    if req.clear_profile_document_id && req.profile_document_id.is_some() {
        return Err(EngineProtoError::invalid_argument(
            "cannot set both 'profileDocumentId' and 'clearProfileDocumentId'",
        ));
    }
    if req.clear_profile_document_id {
        Ok(None)
    } else if let Some(doc_id) = req.profile_document_id.as_deref() {
        Ok(Some(
            require_opt_non_empty(Some(doc_id), "profileDocumentId")?.to_owned(),
        ))
    } else {
        Err(EngineProtoError::invalid_argument(
            "missing 'profileDocumentId'",
        ))
    }
}

fn decode_create_org(req: &RemoteOrgWorkflowRequest) -> Result<OrgWorkflowSpec, EngineProtoError> {
    let replaces_organization_id = opt_string(
        req.replaces_organization_id.as_deref(),
        "replacesOrganizationId",
    )?;
    let replacement_signer_public_key = decode_opt_non_empty_bytes(
        req.replacement_signer_public_key.as_ref(),
        "replacementSignerPublicKey",
    )?;
    let user_id = require_opt_non_empty(req.user_id.as_deref(), "userId")?.to_owned();
    #[cfg(not(feature = "billing"))]
    if req.native_subscription_restore {
        return Err(EngineProtoError::invalid_argument(
            "nativeSubscriptionRestore is unavailable in this build",
        ));
    }
    #[cfg(feature = "billing")]
    if req.native_subscription_restore && replaces_organization_id.is_some() {
        return Err(EngineProtoError::invalid_argument(
            "nativeSubscriptionRestore cannot be combined with replacesOrganizationId",
        ));
    }
    if req.finalize_replacement {
        #[cfg(feature = "billing")]
        if req.native_subscription_restore {
            return Ok(OrgWorkflowSpec::CompleteNativeSubscriptionRestore {
                user_id,
                organization_id: require_opt_non_empty(
                    req.organization_id.as_deref(),
                    "organizationId",
                )?
                .to_owned(),
            });
        }
        let replaced = replaces_organization_id.ok_or_else(|| {
            EngineProtoError::invalid_argument(
                "finalizeReplacement requires 'replacesOrganizationId'",
            )
        })?;
        return Ok(OrgWorkflowSpec::FinalizeOrganizationReplacement {
            replaces_organization_id: replaced,
            user_id,
            signer_public_key: replacement_signer_public_key,
        });
    }
    Ok(OrgWorkflowSpec::CreateOrganization {
        user_id,
        organization_id: require_opt_non_empty(req.organization_id.as_deref(), "organizationId")?
            .to_owned(),
        root_container_id: require_opt_non_empty(
            req.root_container_id.as_deref(),
            "rootContainerId",
        )?
        .to_owned(),
        request_body: decode_req_json_object(req.request_body_json.as_deref(), "requestBody")?,
        creation_intent: opt_string(req.creation_intent.as_deref(), "creationIntent")?,
        replaces_organization_id,
        #[cfg(feature = "billing")]
        native_subscription_restore: req.native_subscription_restore,
        replacement_signer_public_key,
    })
}

fn decode_provision_org(
    req: &RemoteOrgWorkflowRequest,
) -> Result<OrgWorkflowSpec, EngineProtoError> {
    #[cfg(not(feature = "billing"))]
    if req.native_subscription_restore {
        return Err(EngineProtoError::invalid_argument(
            "nativeSubscriptionRestore is unavailable in this build",
        ));
    }
    let user_id = require_opt_non_empty(req.user_id.as_deref(), "userId")?.to_owned();
    let replaces_organization_id = opt_string(
        req.replaces_organization_id.as_deref(),
        "replacesOrganizationId",
    )?;
    #[cfg(feature = "billing")]
    if req.native_subscription_restore && replaces_organization_id.is_some() {
        return Err(EngineProtoError::invalid_argument(
            "nativeSubscriptionRestore cannot be combined with replacesOrganizationId",
        ));
    }
    let profile = decode_org_profile_and_containers(
        req.organization_profile_name.as_deref(),
        req.roster_profile_nickname.as_deref(),
        &req.system_containers,
    )?;
    Ok(OrgWorkflowSpec::ProvisionOrganization {
        user_id,
        organization_profile_name: profile.organization_profile_name,
        roster_profile_nickname: profile.roster_profile_nickname,
        system_containers: profile.system_containers,
        replaces_organization_id,
        #[cfg(feature = "billing")]
        native_subscription_restore: req.native_subscription_restore,
    })
}

fn decode_leave_org(req: &RemoteOrgWorkflowRequest) -> Result<OrgWorkflowSpec, EngineProtoError> {
    let organization_id =
        require_opt_non_empty(req.organization_id.as_deref(), "organizationId")?.to_owned();
    let has_sign_fields = req.members_head.is_some() || req.signer.is_some() || req.actor.is_some();
    let modes = usize::from(req.withdraw)
        + usize::from(req.leave_request_json.is_some())
        + usize::from(has_sign_fields);
    if modes != 1 {
        return Err(EngineProtoError::invalid_argument(
            "leaveOrganization requires exactly one mode: withdraw, leaveRequest, or membersHead with signer or actor",
        ));
    }
    let payload = if req.withdraw {
        LeaveOrgPayload::Withdraw
    } else if let Some(raw_leave) = req.leave_request_json.as_deref() {
        LeaveOrgPayload::PreSigned(decode_json_object_str(raw_leave, "leaveRequest")?)
    } else if req.actor.is_some() {
        let actor = decode_device_actor(req.actor.as_ref())?;
        if req.signer.is_some() || !matches!(actor, OwnedDeviceActor::EnrolledDevice) {
            return Err(EngineProtoError::invalid_argument(
                "leaveOrganization takes a signer, or the enrolled device as its actor",
            ));
        }
        LeaveOrgPayload::SignWithEnrolledDevice {
            members_head: decode_leave_members_head_proto(req.members_head.as_ref())?,
            user_id: require_opt_non_empty(req.user_id.as_deref(), "userId")?.to_owned(),
        }
    } else {
        LeaveOrgPayload::Sign {
            members_head: decode_leave_members_head_proto(req.members_head.as_ref())?,
            signer: decode_principal_signer_proto(req.signer.as_ref())?,
        }
    };
    Ok(OrgWorkflowSpec::LeaveOrganization {
        organization_id,
        payload,
    })
}

fn decode_load_policy_history(
    req: &RemoteOrgWorkflowRequest,
) -> Result<OrgWorkflowSpec, EngineProtoError> {
    Ok(OrgWorkflowSpec::LoadPolicyHistory {
        organization_id: require_opt_non_empty(req.organization_id.as_deref(), "organizationId")?
            .to_owned(),
        principal_type: require_opt_non_empty(req.principal_type.as_deref(), "principalType")?
            .to_owned(),
        principal_id: require_opt_non_empty(req.principal_id.as_deref(), "principalId")?.to_owned(),
        pinned_state_hash: opt_string(req.pinned_state_hash.as_deref(), "pinnedStateHash")?,
        grant: opt_string(req.grant.as_deref(), "grant")?,
        known_current_state: decode_opt_json_object(
            req.known_current_state_json.as_deref(),
            "knownCurrentState",
        )?,
        signers: decode_policy_signers_proto(&req.policy_signers)?,
        stage_id: opt_string(req.stage_id.as_deref(), "stageId")?,
    })
}

fn decode_load_policy_history_page(
    req: &RemoteOrgWorkflowRequest,
) -> Result<OrgWorkflowSpec, EngineProtoError> {
    let pinned_state_hash =
        require_opt_non_empty(req.pinned_state_hash.as_deref(), "pinnedStateHash")?;
    let history = PolicyHistoryRead {
        organization_id: require_opt_non_empty(req.organization_id.as_deref(), "organizationId")?
            .to_owned(),
        principal_type: require_opt_non_empty(req.principal_type.as_deref(), "principalType")?
            .to_owned(),
        principal_id: require_opt_non_empty(req.principal_id.as_deref(), "principalId")?.to_owned(),
        source: PolicyHistorySource::Principal {
            pinned_state_hash: Some(pinned_state_hash.to_owned()),
            stage_id: None,
        },
        signers: decode_policy_signers_proto(&req.policy_signers)?,
        external_authority: None,
        expected_references: Vec::new(),
        now_epoch_ms: 0,
    };
    Ok(OrgWorkflowSpec::LoadPolicyHistoryPage(Box::new(
        PolicyHistoryPageRead {
            history,
            before_version: req.before_version,
        },
    )))
}

fn decode_import_verified_user(
    req: &RemoteOrgWorkflowRequest,
) -> Result<OrgWorkflowSpec, EngineProtoError> {
    let provenance = if req.provenance == i32::from(ProtoPinProvenance::Unspecified) {
        IdentityPinProvenance::Observed
    } else {
        decode_pin_provenance(req.provenance)?
    };
    let user_id = require_opt_non_empty(req.user_id.as_deref(), "userId")?.to_owned();
    let expected_signing_key_fingerprint = opt_string(
        req.expected_signing_key_fingerprint.as_deref(),
        "expectedSigningKeyFingerprint",
    )?;
    let expected_encapsulation_key_fingerprint = opt_string(
        req.expected_encapsulation_key_fingerprint.as_deref(),
        "expectedEncapsulationKeyFingerprint",
    )?;
    let expected_bundle_fingerprint = opt_string(
        req.expected_bundle_fingerprint.as_deref(),
        "expectedBundleFingerprint",
    )?;
    Ok(OrgWorkflowSpec::ImportVerifiedUser {
        organization_id: opt_string(req.organization_id.as_deref(), "organizationId")?,
        user_id,
        provenance,
        expected_signing_key_fingerprint,
        expected_encapsulation_key_fingerprint,
        expected_bundle_fingerprint,
        use_cached_pin: req.use_cached_pin,
        pin_only: req.pin_only,
    })
}

fn decode_org_and_user_ids(
    req: &RemoteOrgWorkflowRequest,
) -> Result<(String, String), EngineProtoError> {
    Ok((
        require_opt_non_empty(req.organization_id.as_deref(), "organizationId")?.to_owned(),
        require_opt_non_empty(req.user_id.as_deref(), "userId")?.to_owned(),
    ))
}

fn decode_verify_roster_recipient(
    req: &RemoteOrgWorkflowRequest,
) -> Result<OrgWorkflowSpec, EngineProtoError> {
    let (organization_id, user_id) = decode_org_and_user_ids(req)?;
    Ok(OrgWorkflowSpec::VerifyRosterRecipient(Box::new(
        VerifyRosterRecipientSpec {
            organization_id,
            user_id,
            members_group_id: opt_string(req.members_group_id.as_deref(), "membersGroupId")?,
            members_state_hash: opt_string(req.members_state_hash.as_deref(), "membersStateHash")?,
            signers: decode_policy_signers_proto(&req.policy_signers)?,
        },
    )))
}

fn decode_flush_personal_org_rotation(
    req: &RemoteOrgWorkflowRequest,
) -> Result<OrgWorkflowSpec, EngineProtoError> {
    let (organization_id, user_id) = decode_org_and_user_ids(req)?;
    let actor = match req.actor.as_ref() {
        Some(a) => decode_device_actor(Some(a))?,
        None => OwnedDeviceActor::EnrolledDevice,
    };
    let explicit_current_key_epoch = match req.current_key_epoch {
        None => None,
        Some(0) => {
            return Err(EngineProtoError::invalid_argument(
                "'currentKeyEpoch' must be an integer >= 1",
            ));
        }
        Some(epoch) => Some(epoch),
    };
    Ok(OrgWorkflowSpec::FlushPersonalOrgRotation(Box::new(
        FlushPersonalOrgRotationSpec {
            organization_id,
            user_id,
            root_signing_public_key: require_bytes(
                req.root_signing_public_key.as_ref(),
                "rootSigningPublicKey",
            )?,
            root_recovery_public_key: require_bytes(
                req.root_recovery_public_key.as_ref(),
                "rootRecoveryPublicKey",
            )?,
            actor,
            explicit_current_key_epoch,
            include_all_members: req.include_all_members,
        },
    )))
}

/// Decodes a typed `RemoteOrgWorkflowRequest`.
pub(crate) fn decode_remote_org_workflow_request(
    req: &RemoteOrgWorkflowRequest,
) -> Result<DecodedRemoteOrgWorkflow, EngineProtoError> {
    let op: RemoteOrgWorkflowOperation =
        decode_operation_enum(req.operation, "RemoteOrgWorkflowRequest")?;
    let org_id = || {
        require_opt_non_empty(req.organization_id.as_deref(), "organizationId").map(str::to_owned)
    };
    let user_id = || require_opt_non_empty(req.user_id.as_deref(), "userId").map(str::to_owned);
    let requester_id = || {
        require_opt_non_empty(req.requester_user_id.as_deref(), "requesterUserId")
            .map(str::to_owned)
    };
    let spec = match op {
        RemoteOrgWorkflowOperation::Unspecified => {
            return Err(EngineProtoError::invalid_argument(
                "missing required 'operation' on RemoteOrgWorkflowRequest",
            ));
        }
        RemoteOrgWorkflowOperation::SyncReadModel => {
            return Ok(DecodedRemoteOrgWorkflow::SyncReadModel {
                organization_id: org_id()?,
                requester_user_id: requester_id()?,
            });
        }
        RemoteOrgWorkflowOperation::SyncDataUsage => OrgWorkflowSpec::SyncDataUsage {
            organization_id: org_id()?,
            requester_user_id: requester_id()?,
        },
        RemoteOrgWorkflowOperation::ListPendingBlobDeletions => {
            OrgWorkflowSpec::ListPendingBlobDeletions {
                organization_id: org_id()?,
                query: PendingBlobDeletionsQuery {
                    cursor: opt_string(req.cursor.as_deref(), "cursor")?,
                    limit: req.limit,
                },
            }
        }
        RemoteOrgWorkflowOperation::PolicyJournalRecover => OrgWorkflowSpec::PolicyJournalRecover {
            scope: decode_journal_scope_proto(req.scope.as_ref())?,
            signing_public_key: require_bytes(req.signing_public_key.as_ref(), "signingPublicKey")?,
            read_model_cursor: opt_string(req.read_model_cursor.as_deref(), "readModelCursor")?,
        },
        RemoteOrgWorkflowOperation::CreateOrganization => decode_create_org(req)?,
        RemoteOrgWorkflowOperation::ProvisionOrganization => decode_provision_org(req)?,
        RemoteOrgWorkflowOperation::LeaveOrganization => decode_leave_org(req)?,
        RemoteOrgWorkflowOperation::ListUserOrganizations => OrgWorkflowSpec::ListUserOrganizations,
        RemoteOrgWorkflowOperation::UpdateOrganizationMembership => {
            OrgWorkflowSpec::UpdateOrganizationMembership {
                organization_id: org_id()?,
                sync_paused: req.sync_paused.ok_or_else(|| {
                    EngineProtoError::invalid_argument("missing boolean 'syncPaused'")
                })?,
            }
        }
        RemoteOrgWorkflowOperation::CreateGroup
        | RemoteOrgWorkflowOperation::DeleteGroup
        | RemoteOrgWorkflowOperation::AddUserToGroup
        | RemoteOrgWorkflowOperation::RemoveUserFromGroup
        | RemoteOrgWorkflowOperation::SetGrant
        | RemoteOrgWorkflowOperation::RevokeGrant => decode_group_commit(req, op)?,
        RemoteOrgWorkflowOperation::UpdateOrgProfile => OrgWorkflowSpec::UpdateOrgProfile {
            organization_id: org_id()?,
            profile_document_id: decode_profile_document_id_update(req)?,
        },
        RemoteOrgWorkflowOperation::UpdateRosterEntry => OrgWorkflowSpec::UpdateRosterEntry {
            organization_id: org_id()?,
            user_id: user_id()?,
            profile_document_id: decode_profile_document_id_update(req)?,
        },
        RemoteOrgWorkflowOperation::SetRosterTwoFactorRequired => {
            OrgWorkflowSpec::SetRosterTwoFactorRequired {
                organization_id: org_id()?,
                user_id: user_id()?,
                required: req.required.ok_or_else(|| {
                    EngineProtoError::invalid_argument("missing required boolean 'required'")
                })?,
            }
        }
        RemoteOrgWorkflowOperation::LoadPolicyHistory => decode_load_policy_history(req)?,
        RemoteOrgWorkflowOperation::LoadPolicyHistoryPage => decode_load_policy_history_page(req)?,
        RemoteOrgWorkflowOperation::ImportVerifiedUser => decode_import_verified_user(req)?,
        RemoteOrgWorkflowOperation::VerifyRosterRecipient => decode_verify_roster_recipient(req)?,
        RemoteOrgWorkflowOperation::FlushPersonalOrgRotation => {
            decode_flush_personal_org_rotation(req)?
        }
    };
    Ok(DecodedRemoteOrgWorkflow::Spec(Box::new(spec)))
}
