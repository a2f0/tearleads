//! Parameter types for group commits (`createGroup`, `deleteGroup`,
//! `addUserToGroup`, `removeUserFromGroup`, `setGrant`, `revokeGrant`).

use tearleads_engine::admin::group_commit::GroupCommitChange;
use tearleads_engine::admin::policy_journal::PrincipalMutationJournalScope;
use tearleads_engine::admin::policy_mutations::PrincipalSigner;
use tearleads_engine::sync::mutations::CallerUnwrapKeys;
use tearleads_engine::sync::recipient_checkpoints::RecipientCheckpoints;
use zeroize::Zeroizing;

use crate::sync::commands_sync_creds::SyncAuthorInputCore;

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
    /// organization's metadata container.
    Create { name: Zeroizing<String> },
    /// A new member, under the identity that this device has verified.
    AddUser { user_id: String },
    /// A change that can be authored as it is.
    Edit(GroupCommitChange),
}

/// One change to a group. The engine reads the policies and the keys of the people itself.
pub(crate) struct GroupCommitSpec {
    pub(crate) scope: PrincipalMutationJournalScope,
    pub(crate) group_id: String,
    pub(crate) read_model_cursor: Option<String>,
    pub(crate) change: RequestedGroupChange,
    /// The name by which the user chose the group, if the change is about one that they saw.
    pub(crate) chosen_group_name: Option<String>,
    pub(crate) author: SyncAuthorInputCore,
    /// The user's keys that the enrolled device holds which signs, and its own key. The
    /// session has the others.
    pub(crate) caller_keys: CallerUnwrapKeys,
}
