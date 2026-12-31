//! Parameter types and parsers for `remoteContainerMutation` (secrets zeroized on drop).

use std::fmt;

#[cfg(test)]
use serde_json::Value;
#[cfg(test)]
use tearleads_engine::sync::mutations::ContainerMutationAuthor;

#[cfg(test)]
use crate::commands::req_str;
#[cfg(test)]
use crate::remote::remote_tape::{req_b64_bytes, req_b64_secret};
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

impl fmt::Debug for ContainerMutationSpec {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ContainerMutationSpec")
            .field("operation", &self.operation_name())
            .field("author", &self.author)
            .finish_non_exhaustive()
    }
}

#[cfg(test)]
#[inline(never)]
pub(crate) fn parse_author(
    params: &Value,
) -> Result<ContainerMutationAuthor, (&'static str, String)> {
    let obj = params
        .get("author")
        .ok_or_else(|| crate::cmd_errors::err_msg("invalid_params", "missing 'author' object"))?;
    Ok(ContainerMutationAuthor {
        organization_id: req_str(obj, "organizationId")?.to_owned(),
        signer_user_id: req_str(obj, "signerUserId")?.to_owned(),
        signer_device_id: req_str(obj, "signerDeviceId")?.to_owned(),
        signer_public_key: req_b64_bytes(obj, "signerPublicKeyBase64")?,
        signer_secret_key: req_b64_secret(obj, "signerSecretKeyBase64")?,
    })
}

/// Parses and validates `remoteContainerMutation` command parameters.
#[cfg(test)]
pub(crate) fn parse_container_mutation_spec(
    params: &Value,
) -> Result<ContainerMutationSpec, (&'static str, String)> {
    let op = match req_str(params, "operation")? {
        "share" => ContainerMutationOp::ShareWithPerson {
            container_id: req_str(params, "containerId")?.to_owned(),
            user_id: req_str(params, "subjectId")?.to_owned(),
            access_level: req_str(params, "accessLevel")?.to_owned(),
            read_model_cursor: None,
        },
        "revoke" => ContainerMutationOp::Revoke {
            container_id: req_str(params, "containerId")?.to_owned(),
            user_id: req_str(params, "subjectId")?.to_owned(),
        },
        other => {
            return Err((
                "invalid_params",
                format!("unknown remoteContainerMutation operation '{other}'"),
            ));
        }
    };
    Ok(ContainerMutationSpec {
        author: crate::sync::commands_sync_creds::parse_author_input_json(params)?,
        op,
    })
}
