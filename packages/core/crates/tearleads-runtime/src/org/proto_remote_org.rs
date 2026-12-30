//! Typed Protobuf decoder for `RemoteOrgWorkflowRequest`.

use tearleads_client::repos::identity_pins::IdentityPinProvenance;
use tearleads_engine::admin::org_usage::PendingBlobDeletionsQuery;
use tearleads_engine::admin::policy_history::{PolicyHistoryRead, PolicyHistorySource};
use tearleads_engine::admin::policy_history_page_step::PolicyHistoryPageRead;
use tearleads_proto::engine::v1::{
    IdentityPinProvenance as ProtoPinProvenance, RemoteOrgWorkflowOperation,
    RemoteOrgWorkflowRequest,
};

use crate::auth::commands_remote_auth_parse::OwnedDeviceActor;
use crate::auth::proto_identity::InstalledRootIdentity;
use crate::auth::proto_remote_auth_shared::{
    decode_device_actor, decode_operation_enum, decode_org_profile_and_containers, opt_string,
    require_bytes, verify_root_matches_public_keys,
};
use crate::org::commands_remote_org_admission::FlushPersonalOrgRotationSpec;
use crate::org::commands_remote_org_local::{
    ImportVerifiedUserSpec, LeaveOrganizationSpec, OrgWorkflowSpec, PolicyJournalRecoverSpec,
    ProvisionOrganizationSpec,
};
use crate::org::commands_remote_org_parse::LeaveOrgPayload;
use crate::org::groups::proto_remote_org_groups::decode_group_commit;
use crate::org::proto_org_encode::{decode_journal_scope_proto, decode_pin_provenance};
use crate::org::proto_remote_org_shared::decode_principal_signer_proto;
use crate::proto_dispatch::{EngineProtoError, require_opt_non_empty};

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

/// Whether the request restores a store subscription, which replaces no organization.
#[cfg(feature = "billing")]
fn decode_native_restore(req: &RemoteOrgWorkflowRequest) -> Result<bool, EngineProtoError> {
    if req.native_subscription_restore && req.replaces_organization_id.is_some() {
        return Err(EngineProtoError::invalid_argument(
            "nativeSubscriptionRestore cannot be combined with replacesOrganizationId",
        ));
    }
    Ok(req.native_subscription_restore)
}

#[cfg(not(feature = "billing"))]
fn refuse_native_restore(req: &RemoteOrgWorkflowRequest) -> Result<(), EngineProtoError> {
    if req.native_subscription_restore {
        return Err(EngineProtoError::invalid_argument(
            "nativeSubscriptionRestore is unavailable in this build",
        ));
    }
    Ok(())
}

/// Finishes a replacement or a store restore. `provisionOrganization` creates organizations.
fn decode_create_org(req: &RemoteOrgWorkflowRequest) -> Result<OrgWorkflowSpec, EngineProtoError> {
    if !req.finalize_replacement {
        return Err(EngineProtoError::invalid_argument(
            "createOrganization requires 'finalizeReplacement'",
        ));
    }
    let replaces_organization_id = opt_string(
        req.replaces_organization_id.as_deref(),
        "replacesOrganizationId",
    )?;
    let signer_public_key = decode_opt_non_empty_bytes(
        req.replacement_signer_public_key.as_ref(),
        "replacementSignerPublicKey",
    )?;
    let user_id = require_opt_non_empty(req.user_id.as_deref(), "userId")?.to_owned();
    #[cfg(not(feature = "billing"))]
    refuse_native_restore(req)?;
    #[cfg(feature = "billing")]
    if decode_native_restore(req)? {
        return Ok(OrgWorkflowSpec::CompleteNativeSubscriptionRestore {
            user_id,
            organization_id: require_opt_non_empty(
                req.organization_id.as_deref(),
                "organizationId",
            )?
            .to_owned(),
        });
    }
    let replaces_organization_id = replaces_organization_id.ok_or_else(|| {
        EngineProtoError::invalid_argument("finalizeReplacement requires 'replacesOrganizationId'")
    })?;
    Ok(OrgWorkflowSpec::FinalizeOrganizationReplacement {
        replaces_organization_id,
        user_id,
        signer_public_key,
    })
}

#[inline(never)]
fn decode_provision_org(
    req: &RemoteOrgWorkflowRequest,
) -> Result<OrgWorkflowSpec, EngineProtoError> {
    #[cfg(not(feature = "billing"))]
    refuse_native_restore(req)?;
    #[cfg(feature = "billing")]
    let native_subscription_restore = decode_native_restore(req)?;
    let user_id = require_opt_non_empty(req.user_id.as_deref(), "userId")?.to_owned();
    let replaces_organization_id = opt_string(
        req.replaces_organization_id.as_deref(),
        "replacesOrganizationId",
    )?;
    let profile = decode_org_profile_and_containers(
        req.organization_profile_name.as_deref(),
        req.roster_profile_nickname.as_deref(),
        &req.system_containers,
    )?;
    Ok(OrgWorkflowSpec::ProvisionOrganization(Box::new(
        ProvisionOrganizationSpec {
            user_id,
            organization_profile_name: profile.organization_profile_name,
            roster_profile_nickname: profile.roster_profile_nickname,
            system_containers: profile.system_containers,
            replaces_organization_id,
            #[cfg(feature = "billing")]
            native_subscription_restore,
        },
    )))
}

#[inline(never)]
fn decode_leave_org(
    req: &RemoteOrgWorkflowRequest,
    open_root_identity: Option<&InstalledRootIdentity>,
) -> Result<OrgWorkflowSpec, EngineProtoError> {
    let organization_id =
        require_opt_non_empty(req.organization_id.as_deref(), "organizationId")?.to_owned();
    if req.withdraw == (req.signer.is_some() || req.actor.is_some()) {
        return Err(EngineProtoError::invalid_argument(
            "leaveOrganization requires exactly one mode: withdraw, or signer or actor",
        ));
    }
    let payload = if req.withdraw {
        LeaveOrgPayload::Withdraw
    } else if req.actor.is_some() {
        let actor = decode_device_actor(req.actor.as_ref(), open_root_identity)?;
        if req.signer.is_some() || !matches!(actor, OwnedDeviceActor::EnrolledDevice) {
            return Err(EngineProtoError::invalid_argument(
                "leaveOrganization takes a signer, or the enrolled device as its actor",
            ));
        }
        LeaveOrgPayload::SignWithEnrolledDevice {
            user_id: require_opt_non_empty(req.user_id.as_deref(), "userId")?.to_owned(),
        }
    } else {
        LeaveOrgPayload::Sign {
            signer: decode_principal_signer_proto(req.signer.as_ref(), open_root_identity)?,
        }
    };
    Ok(OrgWorkflowSpec::LeaveOrganization(Box::new(
        LeaveOrganizationSpec {
            organization_id,
            payload,
        },
    )))
}

#[inline(never)]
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
        signers: Vec::new(),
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

#[inline(never)]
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
    Ok(OrgWorkflowSpec::ImportVerifiedUser(Box::new(
        ImportVerifiedUserSpec {
            organization_id: opt_string(req.organization_id.as_deref(), "organizationId")?,
            user_id,
            provenance,
            expected_signing_key_fingerprint,
            expected_encapsulation_key_fingerprint,
            expected_bundle_fingerprint,
            use_cached_pin: req.use_cached_pin,
            pin_only: req.pin_only,
        },
    )))
}

fn decode_org_and_user_ids(
    req: &RemoteOrgWorkflowRequest,
) -> Result<(String, String), EngineProtoError> {
    Ok((
        require_opt_non_empty(req.organization_id.as_deref(), "organizationId")?.to_owned(),
        require_opt_non_empty(req.user_id.as_deref(), "userId")?.to_owned(),
    ))
}

fn decode_flush_personal_org_rotation(
    req: &RemoteOrgWorkflowRequest,
    open_root_identity: Option<&InstalledRootIdentity>,
) -> Result<OrgWorkflowSpec, EngineProtoError> {
    let (organization_id, user_id) = decode_org_and_user_ids(req)?;
    let root_signing_public_key =
        require_bytes(req.root_signing_public_key.as_ref(), "rootSigningPublicKey")?;
    let root_recovery_public_key = require_bytes(
        req.root_recovery_public_key.as_ref(),
        "rootRecoveryPublicKey",
    )?;
    let actor = match req.actor.as_ref() {
        Some(a) => decode_device_actor(Some(a), open_root_identity)?,
        None => OwnedDeviceActor::EnrolledDevice,
    };
    if let OwnedDeviceActor::Root(ref keys) = actor {
        verify_root_matches_public_keys(keys, &root_signing_public_key, &root_recovery_public_key)?;
    }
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
            root_signing_public_key,
            root_recovery_public_key,
            actor,
            explicit_current_key_epoch,
            include_all_members: req.include_all_members,
        },
    )))
}

fn decode_pending_blob_deletions(
    op: RemoteOrgWorkflowOperation,
    req: &RemoteOrgWorkflowRequest,
    organization_id: String,
) -> Result<OrgWorkflowSpec, EngineProtoError> {
    let query = PendingBlobDeletionsQuery {
        cursor: opt_string(req.cursor.as_deref(), "cursor")?,
        limit: req.limit,
    };
    Ok(
        if matches!(
            op,
            RemoteOrgWorkflowOperation::ListAccessiblePendingBlobDeletions
        ) {
            OrgWorkflowSpec::ListAccessiblePendingBlobDeletions {
                organization_id,
                query,
            }
        } else {
            OrgWorkflowSpec::ListPendingBlobDeletions {
                organization_id,
                query,
            }
        },
    )
}

/// Decodes a typed `RemoteOrgWorkflowRequest`.
pub(crate) fn decode_remote_org_workflow_request(
    req: &RemoteOrgWorkflowRequest,
    open_root_identity: Option<&InstalledRootIdentity>,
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
        RemoteOrgWorkflowOperation::ListPendingBlobDeletions
        | RemoteOrgWorkflowOperation::ListAccessiblePendingBlobDeletions => {
            decode_pending_blob_deletions(op, req, org_id()?)?
        }
        RemoteOrgWorkflowOperation::PolicyJournalRecover => {
            OrgWorkflowSpec::PolicyJournalRecover(Box::new(PolicyJournalRecoverSpec {
                scope: decode_journal_scope_proto(req.scope.as_ref())?,
                signing_public_key: require_bytes(
                    req.signing_public_key.as_ref(),
                    "signingPublicKey",
                )?,
                read_model_cursor: opt_string(req.read_model_cursor.as_deref(), "readModelCursor")?,
            }))
        }
        RemoteOrgWorkflowOperation::CreateOrganization => decode_create_org(req)?,
        RemoteOrgWorkflowOperation::ProvisionOrganization => decode_provision_org(req)?,
        RemoteOrgWorkflowOperation::LeaveOrganization => decode_leave_org(req, open_root_identity)?,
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
        | RemoteOrgWorkflowOperation::RevokeGrant => {
            decode_group_commit(req, op, open_root_identity)?
        }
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
        RemoteOrgWorkflowOperation::LoadPolicyHistoryPage => decode_load_policy_history_page(req)?,
        RemoteOrgWorkflowOperation::ImportVerifiedUser => decode_import_verified_user(req)?,
        RemoteOrgWorkflowOperation::FlushPersonalOrgRotation => {
            decode_flush_personal_org_rotation(req, open_root_identity)?
        }
    };
    Ok(DecodedRemoteOrgWorkflow::Spec(Box::new(spec)))
}
