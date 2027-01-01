//! Parameter types for `remoteContainerMutation` (secrets zeroized on drop).

use crate::sync::commands_sync_creds::SyncAuthorInputCore;

/// Specific container mutation operation parameters.
pub(crate) enum ContainerMutationOp {
    /// Gives a person access to the folder by name. The engine reads both itself, and checks
    /// that the organization vouches for the person.
    ShareWithPerson {
        container_id: String,
        user_id: String,
        access_level: String,
        /// Up to where this device has read the organization. See
        /// [`ContainerMutationSpec::keep_read_model_cursor`].
        read_model_cursor: Option<String>,
    },
    /// Gives a group access to the folder. Only a change of the group asks for this.
    ShareWithGroup {
        container_id: String,
        group_id: String,
        access_level: String,
        read_model_cursor: Option<String>,
    },
    /// Takes away the access that a person has to the folder by name. The engine reads the
    /// folder itself. A group loses its access with a change of the group.
    Revoke {
        container_id: String,
        user_id: String,
    },
}

/// Parsed `remoteContainerMutation` specification (all secret material zeroized on drop).
pub(crate) struct ContainerMutationSpec {
    pub(crate) author: SyncAuthorInputCore,
    pub(crate) op: ContainerMutationOp,
}

impl ContainerMutationSpec {
    pub(crate) const fn operation_name(&self) -> &'static str {
        self.operation().wire_name()
    }
}

tearleads_core::debug_fields! { |it| ContainerMutationSpec {
    operation = it.operation_name(), author, ..
} }
