//! Parameter types and test parsers for group commits (`createGroup`,
//! `deleteGroup`, `addUserToGroup`, `removeUserFromGroup`, `setGrant`,
//! `revokeGrant`).

use serde_json::Value;
use tearleads_core::canonical::StringMap;
use tearleads_engine::admin::group_commit::GroupCommitChange;
use tearleads_engine::admin::policy_journal::PrincipalMutationJournalScope;
#[cfg(test)]
use tearleads_engine::admin::policy_mutations::PrincipalGrantEntry;
use tearleads_engine::admin::policy_mutations::PrincipalSigner;
use tearleads_engine::sync::WriterKeyMap;
use tearleads_engine::sync::mutations::{CallerUnwrapKeys, UserEncryptionTarget};
use tearleads_engine::sync::recipient_checkpoints::RecipientCheckpoints;
use zeroize::Zeroizing;

#[cfg(test)]
use crate::commands::{opt_str, req_str};
#[cfg(test)]
use crate::commands_remote_containers_parse::{
    parse_caller_keys, parse_signer_public_keys, parse_user_targets,
};
#[cfg(test)]
use crate::commands_remote_org_local::{OrgWorkflowSpec, parse_journal_scope};
use crate::commands_sync_creds::SyncAuthorInputCore;
#[cfg(test)]
use crate::remote_tape::{req_b64_bytes, req_b64_secret};

pub(crate) struct OwnedPrincipalSigner {
    pub(crate) user_id: String,
    pub(crate) device_id: String,
    pub(crate) signing_public_key: Vec<u8>,
    pub(crate) signing_secret_key: Zeroizing<Vec<u8>>,
}

impl OwnedPrincipalSigner {
    pub(crate) fn borrow(&self, checkpoints: RecipientCheckpoints) -> PrincipalSigner<'_> {
        PrincipalSigner {
            user_id: &self.user_id,
            device_id: &self.device_id,
            signing_public_key: &self.signing_public_key,
            signing_secret_key: &self.signing_secret_key,
            checkpoints,
        }
    }
}

/// What a group commit asks for.
#[cfg_attr(test, derive(Debug, PartialEq))]
pub(crate) enum RequestedGroupChange {
    /// A new group, whose name is still to be sealed with the current key of the
    /// organization's metadata container. The engine asks the server for the container if
    /// the page has not brought it.
    Create {
        name: Zeroizing<String>,
        metadata_projection: Option<Value>,
    },
    /// A new member, under the identity that this device has verified.
    AddUser { user_id: String },
    /// A change that can be authored as it is.
    Edit(GroupCommitChange),
}

/// One change to a group, and what the caller brings to author it with.
pub(crate) struct GroupCommitSpec {
    pub(crate) scope: PrincipalMutationJournalScope,
    pub(crate) group_id: String,
    pub(crate) read_model_cursor: Option<String>,
    /// The state of the organization to build on. Without one, the engine reads it, and the
    /// keys of the people as well.
    pub(crate) organization_state_hash: Option<String>,
    pub(crate) change: RequestedGroupChange,
    /// The name by which the user chose the group, if the engine has to check it.
    pub(crate) chosen_group_name: Option<String>,
    pub(crate) author: SyncAuthorInputCore,
    pub(crate) caller_keys: CallerUnwrapKeys,
    pub(crate) user_targets: StringMap<UserEncryptionTarget>,
    pub(crate) signer_public_keys: WriterKeyMap,
}

#[cfg(test)]
#[inline(never)]
pub(crate) fn req_u64_field(val: &Value, field: &str) -> Result<u64, (&'static str, String)> {
    val.get(field).and_then(Value::as_u64).ok_or_else(|| {
        (
            "invalid_params",
            format!("missing required non-negative integer '{field}'"),
        )
    })
}

#[cfg(test)]
#[inline(never)]
pub(crate) fn req_obj_field<'a>(
    val: &'a Value,
    field: &str,
) -> Result<&'a Value, (&'static str, String)> {
    val.get(field).filter(|v| v.is_object()).ok_or_else(|| {
        (
            "invalid_params",
            format!("missing required JSON object '{field}'"),
        )
    })
}

#[cfg(test)]
#[inline(never)]
pub(crate) fn parse_owned_signer(
    val: &Value,
) -> Result<OwnedPrincipalSigner, (&'static str, String)> {
    let s = req_obj_field(val, "signer")?;
    Ok(OwnedPrincipalSigner {
        user_id: req_str(s, "userId")?.to_owned(),
        device_id: req_str(s, "deviceId")?.to_owned(),
        signing_public_key: req_b64_bytes(s, "signingPublicKeyBase64")?,
        signing_secret_key: req_b64_secret(s, "signingSecretKeyBase64")?,
    })
}

#[cfg(test)]
pub(crate) fn parse_group_commit_spec(
    operation: &str,
    params: &Value,
) -> Result<OrgWorkflowSpec, (&'static str, String)> {
    let text = |field| req_str(params, field).map(str::to_owned);
    let change = match operation {
        "createGroup" => RequestedGroupChange::Create {
            name: Zeroizing::new(text("name")?),
            metadata_projection: params.get("metadataProjection").cloned(),
        },
        "deleteGroup" => RequestedGroupChange::Edit(GroupCommitChange::Delete),
        "addUserToGroup" => RequestedGroupChange::AddUser {
            user_id: text("userId")?,
        },
        "removeUserFromGroup" => RequestedGroupChange::Edit(GroupCommitChange::RemoveUser {
            user_id: text("userId")?,
        }),
        "setGrant" => {
            RequestedGroupChange::Edit(GroupCommitChange::SetGrant(PrincipalGrantEntry {
                container_id: text("containerId")?,
                access_level: text("accessLevel")?,
            }))
        }
        _ => RequestedGroupChange::Edit(GroupCommitChange::RevokeGrant {
            container_id: text("containerId")?,
        }),
    };
    Ok(OrgWorkflowSpec::GroupCommit(Box::new(GroupCommitSpec {
        scope: parse_journal_scope(params)?,
        group_id: text("groupId")?,
        read_model_cursor: opt_str(params, "readModelCursor")?.map(str::to_owned),
        organization_state_hash: opt_str(params, "organizationStateHash")?.map(str::to_owned),
        change,
        chosen_group_name: opt_str(params, "chosenGroupName")?.map(str::to_owned),
        author: crate::commands_sync_creds::parse_author_input_json(params)?,
        caller_keys: parse_caller_keys(params)?,
        user_targets: parse_user_targets(params)?,
        signer_public_keys: parse_signer_public_keys(params)?,
    })))
}
