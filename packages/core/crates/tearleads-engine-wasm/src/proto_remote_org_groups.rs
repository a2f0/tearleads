//! Typed Protobuf decoder for group commits (`createGroup`, `deleteGroup`,
//! `addUserToGroup`, `removeUserFromGroup`, `setGrant`, `revokeGrant`).

use tearleads_engine::admin::group_commit::GroupCommitChange;
use tearleads_engine::admin::policy_mutations::PrincipalGrantEntry;
use tearleads_proto::engine::v1::{
    RemoteGroupCommit, RemoteOrgWorkflowOperation, RemoteOrgWorkflowRequest,
};
use zeroize::Zeroizing;

use crate::commands_remote_org_groups_parse::{GroupCommitSpec, RequestedGroupChange};
use crate::commands_remote_org_local::OrgWorkflowSpec;
use crate::proto_dispatch::{EngineProtoError, require_non_empty, require_opt_non_empty};
use crate::proto_org_encode::decode_journal_scope_proto;
use crate::proto_remote_auth_shared::opt_string;
use crate::proto_remote_containers::decode_req_json_object;
use crate::proto_sync_creds::{
    decode_author_proto, decode_caller_keys_proto, decode_signer_public_keys_proto,
    decode_user_targets_proto,
};

fn decode_change(
    commit: &RemoteGroupCommit,
    operation: RemoteOrgWorkflowOperation,
) -> Result<RequestedGroupChange, EngineProtoError> {
    let text = |raw: &Option<String>, field: &str| {
        require_opt_non_empty(raw.as_deref(), field).map(str::to_owned)
    };
    Ok(RequestedGroupChange::Edit(match operation {
        RemoteOrgWorkflowOperation::CreateGroup => {
            return Ok(RequestedGroupChange::Create {
                name: Zeroizing::new(text(&commit.name, "name")?),
                metadata_projection: decode_req_json_object(
                    commit.metadata_projection_json.as_deref(),
                    "metadataProjectionJson",
                )?,
            });
        }
        RemoteOrgWorkflowOperation::DeleteGroup => GroupCommitChange::Delete,
        RemoteOrgWorkflowOperation::AddUserToGroup => GroupCommitChange::AddUser {
            user_id: text(&commit.user_id, "userId")?,
            identity_bundle_fingerprint: text(
                &commit.identity_bundle_fingerprint,
                "identityBundleFingerprint",
            )?,
        },
        RemoteOrgWorkflowOperation::RemoveUserFromGroup => GroupCommitChange::RemoveUser {
            user_id: text(&commit.user_id, "userId")?,
        },
        RemoteOrgWorkflowOperation::SetGrant => GroupCommitChange::SetGrant(PrincipalGrantEntry {
            container_id: text(&commit.container_id, "containerId")?,
            access_level: text(&commit.access_level, "accessLevel")?,
        }),
        RemoteOrgWorkflowOperation::RevokeGrant => GroupCommitChange::RevokeGrant {
            container_id: text(&commit.container_id, "containerId")?,
        },
        _ => {
            return Err(EngineProtoError::invalid_argument(
                "'groupCommit' does not apply to this operation",
            ));
        }
    }))
}

pub(crate) fn decode_group_commit(
    req: &RemoteOrgWorkflowRequest,
    operation: RemoteOrgWorkflowOperation,
) -> Result<OrgWorkflowSpec, EngineProtoError> {
    let commit = req
        .group_commit
        .as_ref()
        .ok_or_else(|| EngineProtoError::invalid_argument("missing required 'groupCommit'"))?;
    let change = decode_change(commit, operation)?;
    let scope = decode_journal_scope_proto(commit.scope.as_ref())?;
    let author = decode_author_proto(commit.author.as_ref())?;
    if author.identity() != (&scope.organization_id, &scope.user_id) {
        return Err(EngineProtoError::invalid_argument(
            "'groupCommit.author' does not match its journal scope",
        ));
    }
    Ok(OrgWorkflowSpec::GroupCommit(Box::new(GroupCommitSpec {
        scope,
        group_id: require_non_empty(&commit.group_id, "groupId")?.to_owned(),
        read_model_cursor: opt_string(commit.read_model_cursor.as_deref(), "readModelCursor")?,
        organization_state_hash: opt_string(
            commit.organization_state_hash.as_deref(),
            "organizationStateHash",
        )?,
        change,
        chosen_group_name: opt_string(commit.chosen_group_name.as_deref(), "chosenGroupName")?,
        author,
        caller_keys: decode_caller_keys_proto(commit.caller_keys.as_ref()),
        user_targets: decode_user_targets_proto(&commit.user_targets)?,
        signer_public_keys: decode_signer_public_keys_proto(&commit.signer_public_keys)?,
    })))
}
