//! Parameter types and parsers for `remoteContainerMutation` (secrets zeroized on drop).

use std::fmt;

use serde_json::Value;
#[cfg(test)]
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_engine::sync::crypto_kek_seal::ContainerKekKeyringEntryInput;
#[cfg(test)]
use tearleads_engine::sync::document_sync_wire::WriterKeyIdentity;
#[cfg(test)]
use tearleads_engine::sync::mutations::HistoricalGroupPrincipalHead;
use tearleads_engine::sync::mutations::{
    CallerUnwrapKeys, ContainerMutationAuthor, GroupPrincipalPolicyRef, UserEncryptionTarget,
};
use zeroize::Zeroizing;

#[cfg(test)]
use crate::commands::{opt_bool, opt_str, req_str};
#[cfg(test)]
use crate::remote_tape::{req_b64_bytes, req_b64_secret};

/// Owned share recipient specification.
#[derive(Debug)]
pub(crate) enum OwnedShareRecipient {
    User {
        user_id: String,
        access_level: String,
    },
    Group {
        principal_id: String,
        access_level: String,
    },
}

/// Specific container mutation operation parameters.
pub(crate) enum ContainerMutationOp {
    Create {
        parent_projection: Value,
        container_id: Option<String>,
        metadata_document_id: Option<String>,
        system_slot: Option<String>,
        initial_group_grants: Vec<(String, String)>,
    },
    Share {
        container_id: String,
        initial_projection: Value,
        recipient: OwnedShareRecipient,
        read_model_cursor: Option<String>,
    },
    Move {
        source_projection: Option<Value>,
        dest_projection: Option<Value>,
        container_id: Option<String>,
        destination_parent_id: Option<String>,
        adopt_applied_move: bool,
    },
    Rekey {
        projection: Value,
        keyring_entries_override: Option<Vec<ContainerKekKeyringEntryInput>>,
    },
    Revoke {
        projection: Value,
        subject_type: String,
        subject_id: String,
    },
}

/// Parsed `remoteContainerMutation` specification (all secret material zeroized on drop).
pub(crate) struct ContainerMutationSpec {
    pub(crate) author: ContainerMutationAuthor,
    pub(crate) caller_keys: CallerUnwrapKeys,
    pub(crate) user_targets: tearleads_core::canonical::StringMap<UserEncryptionTarget>,
    pub(crate) group_policies: tearleads_core::canonical::StringMap<GroupPrincipalPolicyRef>,
    pub(crate) signer_public_keys: tearleads_engine::sync::WriterKeyMap,
    pub(crate) known_keks: tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
    pub(crate) op: ContainerMutationOp,
}

impl ContainerMutationSpec {
    pub(crate) const fn operation_name(&self) -> &'static str {
        match &self.op {
            ContainerMutationOp::Create { .. } => "create",
            ContainerMutationOp::Share { .. } => "share",
            ContainerMutationOp::Move { .. } => "move",
            ContainerMutationOp::Rekey { .. } => "rekey",
            ContainerMutationOp::Revoke { .. } => "revoke",
        }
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
fn parse_32_byte_secret(
    params: &Value,
    field: &str,
) -> Result<Zeroizing<[u8; 32]>, (&'static str, String)> {
    let bytes = req_b64_secret(params, field)?;
    let arr: [u8; 32] = bytes.as_slice().try_into().map_err(|_| {
        (
            "invalid_params",
            format!("'{field}' must decode to exactly 32 bytes"),
        )
    })?;
    Ok(Zeroizing::new(arr))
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

#[cfg(test)]
#[inline(never)]
fn parse_rekey_or_revoke_op(
    operation: &str,
    params: &Value,
) -> Result<ContainerMutationOp, (&'static str, String)> {
    match operation {
        "rekey" => {
            let keyring_entries_override = match params.get("keyringEntriesOverride") {
                None | Some(Value::Null) => None,
                Some(raw) => {
                    let arr = raw.as_array().ok_or_else(|| {
                        (
                            "invalid_params",
                            "'keyringEntriesOverride' must be an array".to_owned(),
                        )
                    })?;
                    let mut entries = Vec::with_capacity(arr.len());
                    for entry in arr {
                        entries.push(ContainerKekKeyringEntryInput {
                            container_key_epoch_id: req_str(entry, "containerKeyEpochId")?
                                .to_owned(),
                            key_material: parse_32_byte_secret(entry, "keyMaterialBase64")?,
                        });
                    }
                    Some(entries)
                }
            };
            Ok(ContainerMutationOp::Rekey {
                projection: req_obj_clone(params, "projection")?,
                keyring_entries_override,
            })
        }
        "revoke" => Ok(ContainerMutationOp::Revoke {
            projection: req_obj_clone(params, "projection")?,
            subject_type: req_str(params, "subjectType")?.to_owned(),
            subject_id: req_str(params, "subjectId")?.to_owned(),
        }),
        other => Err((
            "invalid_params",
            format!("unknown remoteContainerMutation operation '{other}'"),
        )),
    }
}

/// Parses and validates `remoteContainerMutation` command parameters.
#[cfg(test)]
pub(crate) fn parse_container_mutation_spec(
    params: &Value,
) -> Result<ContainerMutationSpec, (&'static str, String)> {
    let op = match req_str(params, "operation")? {
        "create" => {
            let mut grants = Vec::new();
            if let Some(arr) = params.get("initialGroupGrants").and_then(Value::as_array) {
                for g in arr {
                    grants.push((
                        req_str(g, "principalId")?.to_owned(),
                        req_str(g, "accessLevel")?.to_owned(),
                    ));
                }
            }
            ContainerMutationOp::Create {
                parent_projection: req_obj_clone(params, "parentProjection")?,
                container_id: opt_str(params, "containerId")?.map(str::to_owned),
                metadata_document_id: opt_str(params, "metadataDocumentId")?.map(str::to_owned),
                system_slot: opt_str(params, "systemSlot")?.map(str::to_owned),
                initial_group_grants: grants,
            }
        }
        "share" => {
            let rec = params.get("recipient").ok_or_else(|| {
                crate::cmd_errors::err_msg("invalid_params", "missing 'recipient' object")
            })?;
            let recipient = match req_str(rec, "kind")? {
                "user" => OwnedShareRecipient::User {
                    user_id: req_str(rec, "userId")?.to_owned(),
                    access_level: req_str(rec, "accessLevel")?.to_owned(),
                },
                "group" => OwnedShareRecipient::Group {
                    principal_id: req_str(rec, "principalId")?.to_owned(),
                    access_level: req_str(rec, "accessLevel")?.to_owned(),
                },
                other => {
                    return Err((
                        "invalid_params",
                        format!("unknown recipient kind '{other}'"),
                    ));
                }
            };
            ContainerMutationOp::Share {
                container_id: req_str(params, "containerId")?.to_owned(),
                initial_projection: req_obj_clone(params, "projection")?,
                recipient,
                read_model_cursor: opt_str(params, "readModelCursor")?.map(str::to_owned),
            }
        }
        "move" => {
            let source_projection = params
                .get("sourceProjection")
                .filter(|v| v.is_object())
                .cloned();
            let dest_projection = params
                .get("destProjection")
                .filter(|v| v.is_object())
                .cloned();
            let container_id = opt_str(params, "containerId")?.map(str::to_owned);
            let destination_parent_id = opt_str(params, "destinationParentId")?.map(str::to_owned);
            let has_projs = source_projection.is_some() && dest_projection.is_some();
            let has_ids = container_id.is_some() && destination_parent_id.is_some();
            if !has_projs && !has_ids {
                return Err(crate::cmd_errors::err_msg(
                    "invalid_params",
                    "move requires (sourceProjection, destProjection) or (containerId, destinationParentId)",
                ));
            }
            ContainerMutationOp::Move {
                source_projection,
                dest_projection,
                container_id,
                destination_parent_id,
                adopt_applied_move: opt_bool(params, "adoptAppliedMove", false)?,
            }
        }
        other => parse_rekey_or_revoke_op(other, params)?,
    };
    Ok(ContainerMutationSpec {
        author: parse_author(params)?,
        caller_keys: parse_caller_keys(params)?,
        user_targets: parse_user_targets(params)?,
        group_policies: parse_group_policies(params)?,
        signer_public_keys: parse_signer_public_keys(params)?,
        known_keks: parse_known_keks(params)?,
        op,
    })
}
