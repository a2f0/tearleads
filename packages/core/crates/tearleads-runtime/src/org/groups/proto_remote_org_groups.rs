//! Typed Protobuf decoder for group commits (`createGroup`, `deleteGroup`,
//! `addUserToGroup`, `removeUserFromGroup`, `setGrant`, `revokeGrant`).

use tearleads_engine::admin::group_commit::GroupCommitChange;
use tearleads_engine::admin::policy_mutations::PrincipalGrantEntry;
use tearleads_engine::sync::mutations::CallerUnwrapKeys;
use tearleads_proto::engine::v1::{
    RemoteGroupCommit, RemoteOrgWorkflowOperation, RemoteOrgWorkflowRequest,
};
use zeroize::Zeroizing;

use crate::auth::proto_identity::InstalledRootIdentity;
use crate::auth::proto_remote_auth_shared::opt_string;
use crate::org::commands_remote_org_local::OrgWorkflowSpec;
use crate::org::groups::commands_remote_org_groups_parse::{GroupCommitSpec, RequestedGroupChange};
use crate::org::proto_org_encode::decode_journal_scope_proto;
use crate::proto_dispatch::{EngineProtoError, require_non_empty, require_opt_non_empty};
use crate::sync::proto_sync_creds::decode_author_proto;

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
            });
        }
        RemoteOrgWorkflowOperation::DeleteGroup => GroupCommitChange::Delete,
        RemoteOrgWorkflowOperation::AddUserToGroup => {
            return Ok(RequestedGroupChange::AddUser {
                user_id: text(&commit.user_id, "userId")?,
            });
        }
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
    open_root_identity: Option<&InstalledRootIdentity>,
) -> Result<OrgWorkflowSpec, EngineProtoError> {
    let commit = req
        .group_commit
        .as_ref()
        .ok_or_else(|| EngineProtoError::invalid_argument("missing required 'groupCommit'"))?;
    let change = decode_change(commit, operation)?;
    let scope = decode_journal_scope_proto(commit.scope.as_ref())?;
    let author = decode_author_proto(commit.author.as_ref(), open_root_identity)?;
    if author.identity() != (&scope.organization_id, &scope.user_id) {
        return Err(EngineProtoError::invalid_argument(
            "'groupCommit.author' does not match its journal scope",
        ));
    }
    Ok(OrgWorkflowSpec::GroupCommit(Box::new(GroupCommitSpec {
        scope,
        group_id: require_non_empty(&commit.group_id, "groupId")?.to_owned(),
        read_model_cursor: opt_string(commit.read_model_cursor.as_deref(), "readModelCursor")?,
        change,
        chosen_group_name: opt_string(commit.chosen_group_name.as_deref(), "chosenGroupName")?,
        author,
        caller_keys: CallerUnwrapKeys::default(),
    })))
}
