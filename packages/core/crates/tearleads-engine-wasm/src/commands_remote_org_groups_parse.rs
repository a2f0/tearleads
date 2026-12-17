//! Parameter types and parsers for group/journal `remoteOrgWorkflow` operations
//! (`createGroup`, `deleteGroup`, `addUserToGroup`, `removeUserFromGroup`).

use serde_json::Value;
use tearleads_engine::admin::policy_journal::PrincipalMutationJournalScope;
#[cfg(test)]
use tearleads_engine::admin::policy_mutations::PrincipalMemberEnvelope;
use tearleads_engine::admin::policy_mutations::{
    CurrentPrincipalPolicySnapshot, MemberEncryptionTarget, PrincipalGrantEntry, PrincipalHeadRef,
    PrincipalProjectionEntry, PrincipalSigner,
};
use zeroize::Zeroizing;

#[cfg(test)]
use crate::commands::{opt_str, req_str};
#[cfg(test)]
use crate::commands_remote_org_local::{OrgWorkflowSpec, parse_journal_scope};
#[cfg(test)]
use crate::commands_remote_org_remat::parse_opt_group_remat;
#[cfg(test)]
use crate::remote_tape::{req_b64_bytes, req_b64_secret};

pub(crate) struct OwnedPrincipalSigner {
    pub(crate) user_id: String,
    pub(crate) device_id: String,
    pub(crate) signing_public_key: Vec<u8>,
    pub(crate) signing_secret_key: Zeroizing<Vec<u8>>,
}

impl OwnedPrincipalSigner {
    pub(crate) fn borrow(&self) -> PrincipalSigner<'_> {
        PrincipalSigner {
            user_id: &self.user_id,
            device_id: &self.device_id,
            signing_public_key: &self.signing_public_key,
            signing_secret_key: &self.signing_secret_key,
        }
    }
}

pub(crate) struct JournalSubmissionSpec {
    pub(crate) scope: PrincipalMutationJournalScope,
    pub(crate) signing_public_key: Vec<u8>,
    pub(crate) signing_secret_key: Zeroizing<Vec<u8>>,
    pub(crate) read_model_cursor: Option<String>,
    pub(crate) group_id: String,
}

pub(crate) struct GroupCreateAuthorSpec {
    pub(crate) name: Option<String>,
    pub(crate) payload_ciphertext: String,
    pub(crate) initial_projection: Vec<PrincipalProjectionEntry>,
    pub(crate) initial_member_targets: Vec<MemberEncryptionTarget>,
    pub(crate) initial_grants: Vec<PrincipalGrantEntry>,
    pub(crate) external_authority: Option<PrincipalHeadRef>,
    pub(crate) signer: OwnedPrincipalSigner,
    pub(crate) organization_policy: Option<Value>,
}

pub(crate) enum GroupCreatePayload {
    PreAuthored(Value),
    Author(Box<GroupCreateAuthorSpec>),
}

pub(crate) struct AddGroupMemberAuthorSpec {
    pub(crate) current: CurrentPrincipalPolicySnapshot,
    pub(crate) target_member: PrincipalProjectionEntry,
    pub(crate) target_encryption: MemberEncryptionTarget,
    pub(crate) current_member_targets: Vec<MemberEncryptionTarget>,
    pub(crate) signer_encryption_secret_key: Option<Zeroizing<Vec<u8>>>,
    pub(crate) external_authority: Option<PrincipalHeadRef>,
    pub(crate) container_mutations: Option<Vec<Value>>,
    pub(crate) signer: OwnedPrincipalSigner,
    pub(crate) organization_policy: Option<Value>,
}

pub(crate) enum AddGroupMemberPayload {
    PreAuthored(Value),
    Author(Box<AddGroupMemberAuthorSpec>),
}

pub(crate) struct RemoveGroupMemberAuthorSpec {
    pub(crate) current: CurrentPrincipalPolicySnapshot,
    pub(crate) removed_user_id: String,
    pub(crate) remaining_member_targets: Vec<MemberEncryptionTarget>,
    pub(crate) external_authority: Option<PrincipalHeadRef>,
    pub(crate) container_mutations: Option<Vec<Value>>,
    pub(crate) signer: OwnedPrincipalSigner,
    pub(crate) organization_policy: Option<Value>,
}

pub(crate) enum RemoveGroupMemberPayload {
    PreAuthored(Value),
    Author(Box<RemoveGroupMemberAuthorSpec>),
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
pub(crate) fn parse_head_ref(val: &Value) -> Result<PrincipalHeadRef, (&'static str, String)> {
    PrincipalHeadRef::from_json(val).map_err(|e| ("invalid_params", e.to_string()))
}

#[cfg(test)]
fn parse_opt_head_ref(
    params: &Value,
    field: &str,
) -> Result<Option<PrincipalHeadRef>, (&'static str, String)> {
    match params.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => Ok(Some(parse_head_ref(v)?)),
    }
}

#[cfg(test)]
fn parse_projection_entry(val: &Value) -> Result<PrincipalProjectionEntry, (&'static str, String)> {
    Ok(PrincipalProjectionEntry {
        user_id: req_str(val, "userId")?.to_owned(),
        role: req_str(val, "role")?.to_owned(),
        identity_bundle_fingerprint: req_str(val, "identityBundleFingerprint")?.to_owned(),
    })
}

#[cfg(test)]
#[inline(never)]
fn parse_projection_list(
    params: &Value,
    field: &str,
) -> Result<Vec<PrincipalProjectionEntry>, (&'static str, String)> {
    let arr = params
        .get(field)
        .and_then(Value::as_array)
        .ok_or_else(|| ("invalid_params", format!("missing array '{field}'")))?;
    arr.iter().map(parse_projection_entry).collect()
}

#[cfg(test)]
fn parse_member_target(val: &Value) -> Result<MemberEncryptionTarget, (&'static str, String)> {
    Ok(MemberEncryptionTarget {
        user_id: req_str(val, "userId")?.to_owned(),
        user_device_state_hash: req_str(val, "userDeviceStateHash")?.to_owned(),
        user_key_epoch: req_u64_field(val, "userKeyEpoch")?,
        public_key: req_b64_bytes(val, "publicKeyBase64")?,
    })
}

#[cfg(test)]
#[inline(never)]
fn parse_member_targets(
    params: &Value,
    field: &str,
) -> Result<Vec<MemberEncryptionTarget>, (&'static str, String)> {
    let arr = params
        .get(field)
        .and_then(Value::as_array)
        .ok_or_else(|| ("invalid_params", format!("missing array '{field}'")))?;
    arr.iter().map(parse_member_target).collect()
}

#[cfg(test)]
#[inline(never)]
fn parse_grants(
    params: &Value,
    field: &str,
    required: bool,
) -> Result<Vec<PrincipalGrantEntry>, (&'static str, String)> {
    let Some(raw) = params.get(field).filter(|v| !v.is_null()) else {
        if required {
            return Err(("invalid_params", format!("missing array '{field}'")));
        }
        return Ok(Vec::new());
    };
    let arr = raw
        .as_array()
        .ok_or_else(|| ("invalid_params", format!("'{field}' must be an array")))?;
    arr.iter()
        .map(|g| {
            Ok(PrincipalGrantEntry {
                container_id: req_str(g, "containerId")?.to_owned(),
                access_level: req_str(g, "accessLevel")?.to_owned(),
            })
        })
        .collect()
}

#[cfg(test)]
#[inline(never)]
fn parse_envelopes(
    params: &Value,
    field: &str,
) -> Result<Vec<PrincipalMemberEnvelope>, (&'static str, String)> {
    let arr = params
        .get(field)
        .and_then(Value::as_array)
        .ok_or_else(|| ("invalid_params", format!("missing array '{field}'")))?;
    arr.iter()
        .map(|e| {
            Ok(PrincipalMemberEnvelope {
                user_id: req_str(e, "userId")?.to_owned(),
                user_device_state_hash: req_str(e, "userDeviceStateHash")?.to_owned(),
                user_key_epoch: req_u64_field(e, "userKeyEpoch")?,
                member_key_fingerprint: req_str(e, "memberKeyFingerprint")?.to_owned(),
                kem_cipher_text: req_str(e, "kemCipherText")?.to_owned(),
                wrapped_key: req_str(e, "wrappedKey")?.to_owned(),
            })
        })
        .collect()
}

#[cfg(test)]
#[inline(never)]
fn parse_current_snapshot(
    params: &Value,
) -> Result<CurrentPrincipalPolicySnapshot, (&'static str, String)> {
    let cur = req_obj_field(params, "current")?;
    let head = parse_head_ref(req_obj_field(cur, "head")?)?;
    Ok(CurrentPrincipalPolicySnapshot {
        head,
        encapsulation_public_key: req_str(cur, "encapsulationPublicKey")?.to_owned(),
        payload_ciphertext: req_str(cur, "payloadCiphertext")?.to_owned(),
        projection: parse_projection_list(cur, "projection")?,
        grants: parse_grants(cur, "grants", true)?,
        member_envelopes: parse_envelopes(cur, "memberEnvelopes")?,
    })
}

#[cfg(test)]
#[inline(never)]
fn parse_journal_submission(
    params: &Value,
) -> Result<JournalSubmissionSpec, (&'static str, String)> {
    Ok(JournalSubmissionSpec {
        scope: parse_journal_scope(params)?,
        signing_public_key: req_b64_bytes(params, "signingPublicKeyBase64")?,
        signing_secret_key: req_b64_secret(params, "signingSecretKeyBase64")?,
        read_model_cursor: opt_str(params, "readModelCursor")?.map(str::to_owned),
        group_id: req_str(params, "groupId")?.to_owned(),
    })
}

#[cfg(test)]
fn parse_opt_container_mutations(
    params: &Value,
) -> Result<Option<Vec<Value>>, (&'static str, String)> {
    match params.get("containerMutations") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Array(arr)) => Ok(Some(arr.clone())),
        Some(_) => Err(crate::cmd_errors::err_msg(
            "invalid_params",
            "'containerMutations' must be an array",
        )),
    }
}

#[cfg(test)]
#[inline(never)]
pub(crate) fn parse_org_group_spec(
    operation: &str,
    params: &Value,
) -> Result<OrgWorkflowSpec, (&'static str, String)> {
    let journal = parse_journal_submission(params)?;
    match operation {
        "createGroup" => {
            let payload = if let Some(req_val) = params.get("request").filter(|v| v.is_object()) {
                GroupCreatePayload::PreAuthored(req_val.clone())
            } else {
                GroupCreatePayload::Author(Box::new(GroupCreateAuthorSpec {
                    name: opt_str(params, "name")?.map(str::to_owned),
                    payload_ciphertext: req_str(params, "payloadCiphertext")?.to_owned(),
                    initial_projection: parse_projection_list(params, "initialProjection")?,
                    initial_member_targets: parse_member_targets(params, "initialMemberTargets")?,
                    initial_grants: parse_grants(params, "initialGrants", false)?,
                    external_authority: parse_opt_head_ref(params, "externalAuthority")?,
                    signer: parse_owned_signer(params)?,
                    organization_policy: params
                        .get("organizationPolicy")
                        .filter(|v| v.is_object())
                        .cloned(),
                }))
            };
            Ok(OrgWorkflowSpec::CreateGroup {
                journal,
                payload: Box::new(payload),
            })
        }
        "deleteGroup" => Ok(OrgWorkflowSpec::DeleteGroup {
            journal,
            request: req_obj_field(params, "request")?.clone(),
        }),
        "addUserToGroup" => {
            let payload = if let Some(req_val) = params.get("request").filter(|v| v.is_object()) {
                AddGroupMemberPayload::PreAuthored(req_val.clone())
            } else {
                let signer_enc_sk = if params
                    .get("signerEncryptionSecretKeyBase64")
                    .is_some_and(|v| !v.is_null())
                {
                    Some(req_b64_secret(params, "signerEncryptionSecretKeyBase64")?)
                } else {
                    None
                };
                AddGroupMemberPayload::Author(Box::new(AddGroupMemberAuthorSpec {
                    current: parse_current_snapshot(params)?,
                    target_member: parse_projection_entry(req_obj_field(params, "targetMember")?)?,
                    target_encryption: parse_member_target(req_obj_field(
                        params,
                        "targetEncryption",
                    )?)?,
                    current_member_targets: parse_member_targets(params, "currentMemberTargets")?,
                    signer_encryption_secret_key: signer_enc_sk,
                    external_authority: parse_opt_head_ref(params, "externalAuthority")?,
                    container_mutations: parse_opt_container_mutations(params)?,
                    signer: parse_owned_signer(params)?,
                    organization_policy: params
                        .get("organizationPolicy")
                        .filter(|v| v.is_object())
                        .cloned(),
                }))
            };
            Ok(OrgWorkflowSpec::AddUserToGroup {
                journal,
                payload: Box::new(payload),
                rematerialize: parse_opt_group_remat(params)?.map(Box::new),
            })
        }
        "removeUserFromGroup" => {
            let payload = if let Some(req_val) = params.get("request").filter(|v| v.is_object()) {
                RemoveGroupMemberPayload::PreAuthored(req_val.clone())
            } else {
                RemoveGroupMemberPayload::Author(Box::new(RemoveGroupMemberAuthorSpec {
                    current: parse_current_snapshot(params)?,
                    removed_user_id: req_str(params, "removedUserId")?.to_owned(),
                    remaining_member_targets: parse_member_targets(
                        params,
                        "remainingMemberTargets",
                    )?,
                    external_authority: parse_opt_head_ref(params, "externalAuthority")?,
                    container_mutations: parse_opt_container_mutations(params)?,
                    signer: parse_owned_signer(params)?,
                    organization_policy: params
                        .get("organizationPolicy")
                        .filter(|v| v.is_object())
                        .cloned(),
                }))
            };
            Ok(OrgWorkflowSpec::RemoveUserFromGroup {
                journal,
                payload: Box::new(payload),
                rematerialize: parse_opt_group_remat(params)?.map(Box::new),
            })
        }
        other => Err((
            "invalid_params",
            format!("unknown group operation '{other}'"),
        )),
    }
}
