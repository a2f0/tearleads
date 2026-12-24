//! Parameter types and parsers for `remoteContainerMutation` (secrets zeroized on drop).

use std::fmt;

use serde_json::Value;
#[cfg(test)]
use tearleads_core::keying::base64::decode_canonical_base64;
#[cfg(test)]
use tearleads_engine::sync::document_sync_wire::WriterKeyIdentity;
use tearleads_engine::sync::mutations::{
    CallerUnwrapKeys, GroupPrincipalPolicyRef, UserEncryptionTarget,
};
#[cfg(test)]
use tearleads_engine::sync::mutations::{ContainerMutationAuthor, HistoricalGroupPrincipalHead};
use zeroize::Zeroizing;

#[cfg(test)]
use crate::commands::{opt_str, req_str};
use crate::commands_sync_creds::SyncAuthorInputCore;
#[cfg(test)]
use crate::remote_tape::{req_b64_bytes, req_b64_secret};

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
    /// Gives a group access to the folder.
    ShareWithGroup {
        container_id: String,
        /// The folder, if the page has read it.
        folder: Option<Value>,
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
    pub(crate) caller_keys: CallerUnwrapKeys,
    pub(crate) user_targets: tearleads_core::canonical::StringMap<UserEncryptionTarget>,
    pub(crate) group_policies: tearleads_core::canonical::StringMap<GroupPrincipalPolicyRef>,
    pub(crate) signer_public_keys: tearleads_engine::sync::WriterKeyMap,
    pub(crate) known_keks: tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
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
type SecretBytesMap = tearleads_core::canonical::StringMap<Zeroizing<Vec<u8>>>;
#[cfg(test)]
type KekMap = tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>;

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

#[cfg(test)]
fn parse_secret_map(obj: &Value, field: &str) -> Result<SecretBytesMap, (&'static str, String)> {
    let mut out = tearleads_core::canonical::StringMap::new();
    let Some(map) = obj.get(field).and_then(Value::as_object) else {
        return Ok(out);
    };
    for (key, val) in map {
        let b64 = val.as_str().ok_or_else(|| {
            (
                "invalid_params",
                format!("callerKeys.{field} values must be base64 strings"),
            )
        })?;
        let decoded = decode_canonical_base64(b64).ok_or_else(|| {
            (
                "invalid_params",
                format!("invalid base64 secret key for '{key}'"),
            )
        })?;
        out.insert(key.clone(), Zeroizing::new(decoded));
    }
    Ok(out)
}

#[cfg(test)]
#[inline(never)]
pub(crate) fn parse_caller_keys(
    params: &Value,
) -> Result<CallerUnwrapKeys, (&'static str, String)> {
    let Some(obj) = params.get("callerKeys").filter(|v| !v.is_null()) else {
        return Ok(CallerUnwrapKeys::default());
    };
    Ok(CallerUnwrapKeys {
        user_secret_keys_by_fingerprint: parse_secret_map(obj, "userSecretKeysByFingerprint")?,
        group_secret_keys_by_epoch_id: parse_secret_map(obj, "groupSecretKeysByEpochId")?,
    })
}

#[cfg(test)]
fn parse_string_vec(val: &Value, field: &str) -> Result<Vec<String>, (&'static str, String)> {
    let arr = val.get(field).and_then(Value::as_array).ok_or_else(|| {
        (
            "invalid_params",
            format!("'{field}' must be a string array"),
        )
    })?;
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let s = item.as_str().filter(|s| !s.is_empty()).ok_or_else(|| {
            (
                "invalid_params",
                format!("'{field}' items must be non-empty strings"),
            )
        })?;
        out.push(s.to_owned());
    }
    Ok(out)
}

#[cfg(test)]
#[inline(never)]
pub(crate) fn parse_user_targets(
    params: &Value,
) -> Result<tearleads_core::canonical::StringMap<UserEncryptionTarget>, (&'static str, String)> {
    let mut map = tearleads_core::canonical::StringMap::new();
    let Some(arr) = params.get("userTargets").and_then(Value::as_array) else {
        return Ok(map);
    };
    for item in arr {
        let user_id = req_str(item, "userId")?.to_owned();
        let user_key_epoch = item
            .get("userKeyEpoch")
            .and_then(Value::as_u64)
            .and_then(|v| u32::try_from(v).ok())
            .ok_or_else(|| {
                (
                    "invalid_params",
                    "userTarget missing u32 userKeyEpoch".to_owned(),
                )
            })?;
        map.insert(
            user_id.clone(),
            UserEncryptionTarget {
                user_id,
                user_device_state_hash: req_str(item, "userDeviceStateHash")?.to_owned(),
                user_key_epoch,
                public_key: req_b64_bytes(item, "publicKeyBase64")?,
                key_fingerprint: req_str(item, "keyFingerprint")?.to_owned(),
            },
        );
    }
    Ok(map)
}

#[cfg(test)]
#[inline(never)]
pub(crate) fn parse_group_policy_ref(
    item: &Value,
) -> Result<GroupPrincipalPolicyRef, (&'static str, String)> {
    let principal_id = req_str(item, "principalId")?.to_owned();
    let version = item.get("version").and_then(Value::as_u64).ok_or_else(|| {
        crate::cmd_errors::err_msg("invalid_params", "groupPolicy missing version")
    })?;
    let key_epoch = item
        .get("keyEpoch")
        .and_then(Value::as_u64)
        .ok_or_else(|| {
            crate::cmd_errors::err_msg("invalid_params", "groupPolicy missing keyEpoch")
        })?;
    let mut historical_heads = Vec::new();
    if let Some(hist) = item.get("historicalHeads").and_then(Value::as_array) {
        for h in hist {
            historical_heads.push(HistoricalGroupPrincipalHead {
                version: h.get("version").and_then(Value::as_u64).ok_or_else(|| {
                    (
                        "invalid_params",
                        "historicalHead missing version".to_owned(),
                    )
                })?,
                key_epoch: h.get("keyEpoch").and_then(Value::as_u64).ok_or_else(|| {
                    (
                        "invalid_params",
                        "historicalHead missing keyEpoch".to_owned(),
                    )
                })?,
                state_hash: req_str(h, "stateHash")?.to_owned(),
                key_fingerprint: req_str(h, "keyFingerprint")?.to_owned(),
                member_user_ids: parse_string_vec(h, "memberUserIds")?,
                member_identities: tearleads_core::canonical::StringMap::new(),
            });
        }
    }
    Ok(GroupPrincipalPolicyRef {
        principal_id,
        version,
        key_epoch,
        state_hash: req_str(item, "stateHash")?.to_owned(),
        key_fingerprint: req_str(item, "keyFingerprint")?.to_owned(),
        encapsulation_public_key_b64: req_str(item, "encapsulationPublicKeyBase64")?.to_owned(),
        member_user_ids: parse_string_vec(item, "memberUserIds")?,
        member_identities: tearleads_core::canonical::StringMap::new(),
        historical_heads,
    })
}

#[cfg(test)]
#[inline(never)]
pub(crate) fn parse_group_policies(
    params: &Value,
) -> Result<tearleads_core::canonical::StringMap<GroupPrincipalPolicyRef>, (&'static str, String)> {
    let mut map = tearleads_core::canonical::StringMap::new();
    let Some(arr) = params.get("groupPolicies").and_then(Value::as_array) else {
        return Ok(map);
    };
    for item in arr {
        let policy = parse_group_policy_ref(item)?;
        map.insert(policy.principal_id.clone(), policy);
    }
    Ok(map)
}

#[cfg(test)]
#[inline(never)]
pub(crate) fn parse_signer_public_keys(
    params: &Value,
) -> Result<tearleads_engine::sync::WriterKeyMap, (&'static str, String)> {
    let mut map = tearleads_engine::sync::WriterKeyMap::new();
    let Some(arr) = params.get("signerPublicKeys").and_then(Value::as_array) else {
        return Ok(map);
    };
    for item in arr {
        let id = WriterKeyIdentity::new(
            req_str(item, "userId")?,
            req_str(item, "deviceId")?,
            req_str(item, "keyFingerprint")?,
        );
        map.insert(id, req_b64_bytes(item, "publicKeyBase64")?);
    }
    Ok(map)
}

#[cfg(test)]
#[inline(never)]
pub(crate) fn parse_known_keks(params: &Value) -> Result<KekMap, (&'static str, String)> {
    let mut map = tearleads_core::canonical::StringMap::new();
    let Some(obj) = params.get("knownKeks").and_then(Value::as_object) else {
        return Ok(map);
    };
    for (epoch_id, val) in obj {
        let b64 = val.as_str().ok_or_else(|| {
            (
                "invalid_params",
                "knownKeks values must be base64 strings".to_owned(),
            )
        })?;
        let raw = Zeroizing::new(decode_canonical_base64(b64).ok_or_else(|| {
            (
                "invalid_params",
                format!("invalid base64 KEK for '{epoch_id}'"),
            )
        })?);
        let arr: [u8; 32] = raw.as_slice().try_into().map_err(|_| {
            (
                "invalid_params",
                format!("KEK for '{epoch_id}' must be 32 bytes"),
            )
        })?;
        map.insert(epoch_id.clone(), Zeroizing::new(arr));
    }
    Ok(map)
}

#[cfg(test)]
#[inline(never)]
fn req_obj_clone(params: &Value, field: &str) -> Result<Value, (&'static str, String)> {
    params
        .get(field)
        .filter(|v| v.is_object())
        .cloned()
        .ok_or_else(|| ("invalid_params", format!("'{field}' must be a JSON object")))
}

/// Parses and validates `remoteContainerMutation` command parameters.
#[cfg(test)]
pub(crate) fn parse_container_mutation_spec(
    params: &Value,
) -> Result<ContainerMutationSpec, (&'static str, String)> {
    let op = match req_str(params, "operation")? {
        "share" => {
            let rec = params.get("recipient").ok_or_else(|| {
                crate::cmd_errors::err_msg("invalid_params", "missing 'recipient' object")
            })?;
            let container_id = req_str(params, "containerId")?.to_owned();
            let access_level = req_str(rec, "accessLevel")?.to_owned();
            match req_str(rec, "kind")? {
                "user" => ContainerMutationOp::ShareWithPerson {
                    container_id,
                    user_id: req_str(rec, "userId")?.to_owned(),
                    access_level,
                    read_model_cursor: None,
                },
                "group" => ContainerMutationOp::ShareWithGroup {
                    container_id,
                    folder: Some(req_obj_clone(params, "projection")?),
                    group_id: req_str(rec, "principalId")?.to_owned(),
                    access_level,
                    read_model_cursor: opt_str(params, "readModelCursor")?.map(str::to_owned),
                },
                other => {
                    return Err((
                        "invalid_params",
                        format!("unknown recipient kind '{other}'"),
                    ));
                }
            }
        }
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
        author: crate::commands_sync_creds::parse_author_input_json(params)?,
        caller_keys: parse_caller_keys(params)?,
        user_targets: parse_user_targets(params)?,
        group_policies: parse_group_policies(params)?,
        signer_public_keys: parse_signer_public_keys(params)?,
        known_keks: parse_known_keks(params)?,
        op,
    })
}
