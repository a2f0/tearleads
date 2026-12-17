//! Typed Protobuf decoders for group-mutation `RemoteOrgWorkflowRequest` ops
//! (`createGroup`, `addUserToGroup`, `removeUserFromGroup`).

use serde_json::Value;
use tearleads_engine::admin::policy_mutations::{MemberEncryptionTarget, PrincipalHeadRef};
use tearleads_proto::engine::v1::RemoteOrgWorkflowRequest;
use zeroize::Zeroizing;

use crate::commands_remote_org_groups_parse::{
    AddGroupMemberAuthorSpec, AddGroupMemberPayload, GroupCreateAuthorSpec, GroupCreatePayload,
    JournalSubmissionSpec, OwnedPrincipalSigner, RemoveGroupMemberAuthorSpec,
    RemoveGroupMemberPayload,
};
use crate::commands_remote_org_local::OrgWorkflowSpec;
use crate::commands_remote_org_remat_plan::GroupCommitRematSpec;
use crate::proto_dispatch::{EngineProtoError, require_opt_non_empty};
use crate::proto_remote_auth_shared::opt_string;
use crate::proto_remote_containers::{decode_json_object_str, decode_opt_json_object};
use crate::proto_remote_org_shared::{
    decode_current_snapshot_proto, decode_grant_list_proto, decode_journal_submission_proto,
    decode_member_target_proto, decode_opt_group_remat_proto, decode_principal_head_ref_proto,
    decode_principal_signer_proto, decode_projection_entry_proto,
};

pub(crate) fn decode_opt_non_empty_bytes(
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

struct GroupAuthorCommon {
    member_targets: Vec<MemberEncryptionTarget>,
    external_authority: Option<PrincipalHeadRef>,
    container_mutations: Option<Vec<Value>>,
    signer: OwnedPrincipalSigner,
    organization_policy: Option<Value>,
}

fn decode_group_author_common(
    req: &RemoteOrgWorkflowRequest,
    with_container_mutations: bool,
) -> Result<GroupAuthorCommon, EngineProtoError> {
    let container_mutations = if with_container_mutations
        && (req.has_container_mutations || !req.container_mutations_json.is_empty())
    {
        Some(
            req.container_mutations_json
                .iter()
                .map(|raw| decode_json_object_str(raw, "containerMutations"))
                .collect::<Result<Vec<_>, _>>()?,
        )
    } else {
        None
    };
    Ok(GroupAuthorCommon {
        member_targets: req
            .member_targets
            .iter()
            .map(decode_member_target_proto)
            .collect::<Result<Vec<_>, _>>()?,
        external_authority: req
            .external_authority_head
            .as_ref()
            .map(|h| decode_principal_head_ref_proto(h, "externalAuthority"))
            .transpose()?,
        container_mutations,
        signer: decode_principal_signer_proto(req.signer.as_ref())?,
        organization_policy: decode_opt_json_object(
            req.organization_policy_json.as_deref(),
            "organizationPolicy",
        )?,
    })
}

pub(crate) fn decode_create_group(
    req: &RemoteOrgWorkflowRequest,
) -> Result<OrgWorkflowSpec, EngineProtoError> {
    let journal = decode_journal_submission_proto(req.journal.as_ref())?;
    let payload = if let Some(raw_req) = req.request_json.as_deref() {
        GroupCreatePayload::PreAuthored(decode_json_object_str(raw_req, "request")?)
    } else {
        let common = decode_group_author_common(req, false)?;
        GroupCreatePayload::Author(Box::new(GroupCreateAuthorSpec {
            name: opt_string(req.name.as_deref(), "name")?,
            payload_ciphertext: require_opt_non_empty(
                req.payload_ciphertext.as_deref(),
                "payloadCiphertext",
            )?
            .to_owned(),
            initial_projection: req
                .initial_projection
                .iter()
                .map(decode_projection_entry_proto)
                .collect::<Result<Vec<_>, _>>()?,
            initial_member_targets: common.member_targets,
            initial_grants: decode_grant_list_proto(&req.initial_grants)?,
            external_authority: common.external_authority,
            signer: common.signer,
            organization_policy: common.organization_policy,
        }))
    };
    Ok(OrgWorkflowSpec::CreateGroup {
        journal,
        payload: Box::new(payload),
    })
}

fn decode_journal_and_remat(
    req: &RemoteOrgWorkflowRequest,
) -> Result<(JournalSubmissionSpec, Option<Box<GroupCommitRematSpec>>), EngineProtoError> {
    Ok((
        decode_journal_submission_proto(req.journal.as_ref())?,
        decode_opt_group_remat_proto(req.rematerialize.as_ref())?,
    ))
}

pub(crate) fn decode_add_user_to_group(
    req: &RemoteOrgWorkflowRequest,
) -> Result<OrgWorkflowSpec, EngineProtoError> {
    let (journal, rematerialize) = decode_journal_and_remat(req)?;
    let payload = if let Some(raw_req) = req.request_json.as_deref() {
        AddGroupMemberPayload::PreAuthored(decode_json_object_str(raw_req, "request")?)
    } else {
        let target_member = decode_projection_entry_proto(
            req.target_member
                .as_ref()
                .ok_or_else(|| EngineProtoError::invalid_argument("missing 'targetMember'"))?,
        )?;
        let target_encryption =
            decode_member_target_proto(req.target_encryption.as_ref().ok_or_else(|| {
                EngineProtoError::invalid_argument("missing 'targetEncryption'")
            })?)?;
        let signer_encryption_secret_key = decode_opt_non_empty_bytes(
            req.signer_encryption_secret_key.as_ref(),
            "signerEncryptionSecretKey",
        )?
        .map(Zeroizing::new);
        let common = decode_group_author_common(req, true)?;
        AddGroupMemberPayload::Author(Box::new(AddGroupMemberAuthorSpec {
            current: decode_current_snapshot_proto(req.current.as_ref())?,
            target_member,
            target_encryption,
            current_member_targets: common.member_targets,
            signer_encryption_secret_key,
            external_authority: common.external_authority,
            container_mutations: common.container_mutations,
            signer: common.signer,
            organization_policy: common.organization_policy,
        }))
    };
    Ok(OrgWorkflowSpec::AddUserToGroup {
        journal,
        payload: Box::new(payload),
        rematerialize,
    })
}

pub(crate) fn decode_remove_user_from_group(
    req: &RemoteOrgWorkflowRequest,
) -> Result<OrgWorkflowSpec, EngineProtoError> {
    let (journal, rematerialize) = decode_journal_and_remat(req)?;
    let payload = if let Some(raw_req) = req.request_json.as_deref() {
        RemoveGroupMemberPayload::PreAuthored(decode_json_object_str(raw_req, "request")?)
    } else {
        let current = decode_current_snapshot_proto(req.current.as_ref())?;
        let removed_user_id =
            require_opt_non_empty(req.removed_user_id.as_deref(), "removedUserId")?.to_owned();
        let GroupAuthorCommon {
            member_targets: remaining_member_targets,
            external_authority,
            container_mutations,
            signer,
            organization_policy,
        } = decode_group_author_common(req, true)?;
        RemoveGroupMemberPayload::Author(Box::new(RemoveGroupMemberAuthorSpec {
            current,
            removed_user_id,
            remaining_member_targets,
            external_authority,
            container_mutations,
            signer,
            organization_policy,
        }))
    };
    Ok(OrgWorkflowSpec::RemoveUserFromGroup {
        journal,
        payload: Box::new(payload),
        rematerialize,
    })
}
