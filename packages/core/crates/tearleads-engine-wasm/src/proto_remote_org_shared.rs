//! Shared typed Protobuf decoders for `RemoteOrgWorkflowRequest` sub-messages.

use tearleads_core::hash::sha256_bytes;
use tearleads_engine::admin::org_leave::OrganizationLeaveMembersHead;
use tearleads_engine::admin::policy_mutations::{
    CurrentPrincipalPolicySnapshot, MemberEncryptionTarget, PrincipalGrantEntry, PrincipalHeadRef,
    PrincipalMemberEnvelope, PrincipalProjectionEntry,
};
use tearleads_engine::sync::hex_lower;
use tearleads_engine::sync::principal_sync::PrincipalPolicySignerKey;
use tearleads_proto::engine::v1::{
    RemoteCurrentPrincipalSnapshot, RemoteGroupCommitRemat, RemoteJournalSubmission,
    RemoteMemberEncryptionTarget, RemotePolicyHistorySigner, RemotePrincipalGrantEntry,
    RemotePrincipalHeadRef, RemotePrincipalMemberEnvelope, RemotePrincipalProjectionEntry,
    RemotePrincipalSigner, RemoteRetirementPin,
};
use zeroize::Zeroizing;

use crate::commands_remote_org_groups_parse::{JournalSubmissionSpec, OwnedPrincipalSigner};
use crate::commands_remote_org_parse::OwnedRetirementPin;
use crate::commands_remote_org_remat_plan::GroupCommitRematSpec;
use crate::proto_dispatch::{EngineProtoError, require_non_empty, require_opt_non_empty};
use crate::proto_org_encode::decode_journal_scope_proto;
use crate::proto_remote_auth_shared::{opt_string, require_slice_non_empty};
use crate::proto_sync_creds::{
    decode_caller_keys_proto, decode_explicit_author_proto, decode_group_policies_proto,
    decode_group_policy_ref_proto, decode_known_keks_proto, decode_signer_public_keys_proto,
    decode_user_targets_proto,
};

fn is_sha256_hex(raw: &str) -> bool {
    raw.len() == 64 && raw.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub(crate) fn decode_principal_signer_proto(
    raw: Option<&RemotePrincipalSigner>,
) -> Result<OwnedPrincipalSigner, EngineProtoError> {
    let s = raw.ok_or_else(|| EngineProtoError::invalid_argument("missing required 'signer'"))?;
    Ok(OwnedPrincipalSigner {
        user_id: require_non_empty(&s.user_id, "signer.userId")?.to_owned(),
        device_id: require_non_empty(&s.device_id, "signer.deviceId")?.to_owned(),
        signing_public_key: require_slice_non_empty(
            &s.signing_public_key,
            "signer.signingPublicKey",
        )?,
        signing_secret_key: Zeroizing::new(require_slice_non_empty(
            &s.signing_secret_key,
            "signer.signingSecretKey",
        )?),
    })
}

pub(crate) fn decode_principal_head_ref_proto(
    raw: &RemotePrincipalHeadRef,
    field: &str,
) -> Result<PrincipalHeadRef, EngineProtoError> {
    let principal_type = require_opt_non_empty(
        raw.principal_type.as_deref(),
        &format!("{field}.principalType"),
    )?
    .to_owned();
    if principal_type != "group" && principal_type != "organization" {
        return Err(EngineProtoError::invalid_argument(format!(
            "invalid principalType '{principal_type}'"
        )));
    }
    if raw.version < 1 || raw.key_epoch < 1 {
        return Err(EngineProtoError::invalid_argument(
            "principal head version and keyEpoch must be >= 1",
        ));
    }
    let state_hash = require_non_empty(&raw.state_hash, &format!("{field}.stateHash"))?.to_owned();
    let key_fingerprint =
        require_non_empty(&raw.key_fingerprint, &format!("{field}.keyFingerprint"))?.to_owned();
    if !is_sha256_hex(&state_hash) || !is_sha256_hex(&key_fingerprint) {
        return Err(EngineProtoError::invalid_argument(
            "principal head stateHash and keyFingerprint must be 64-hex",
        ));
    }
    Ok(PrincipalHeadRef {
        principal_type,
        principal_id: require_non_empty(&raw.principal_id, &format!("{field}.principalId"))?
            .to_owned(),
        version: raw.version,
        key_epoch: raw.key_epoch,
        state_hash,
        key_fingerprint,
    })
}

pub(crate) fn decode_leave_members_head_proto(
    raw: Option<&RemotePrincipalHeadRef>,
) -> Result<OrganizationLeaveMembersHead, EngineProtoError> {
    let mh =
        raw.ok_or_else(|| EngineProtoError::invalid_argument("missing required 'membersHead'"))?;
    Ok(OrganizationLeaveMembersHead {
        principal_id: require_non_empty(&mh.principal_id, "membersHead.principalId")?.to_owned(),
        version: mh.version,
        key_epoch: mh.key_epoch,
        state_hash: require_non_empty(&mh.state_hash, "membersHead.stateHash")?.to_owned(),
        key_fingerprint: require_non_empty(&mh.key_fingerprint, "membersHead.keyFingerprint")?
            .to_owned(),
    })
}

fn req_owned(raw: &str, field: &str) -> Result<String, EngineProtoError> {
    require_non_empty(raw, field).map(str::to_owned)
}

pub(crate) fn decode_projection_entry_proto(
    raw: &RemotePrincipalProjectionEntry,
) -> Result<PrincipalProjectionEntry, EngineProtoError> {
    Ok(PrincipalProjectionEntry {
        user_id: req_owned(&raw.user_id, "projection.userId")?,
        role: req_owned(&raw.role, "projection.role")?,
        identity_bundle_fingerprint: req_owned(
            &raw.identity_bundle_fingerprint,
            "projection.identityBundleFingerprint",
        )?,
    })
}

pub(crate) fn decode_member_target_proto(
    raw: &RemoteMemberEncryptionTarget,
) -> Result<MemberEncryptionTarget, EngineProtoError> {
    Ok(MemberEncryptionTarget {
        user_id: req_owned(&raw.user_id, "memberTarget.userId")?,
        user_device_state_hash: req_owned(
            &raw.user_device_state_hash,
            "memberTarget.userDeviceStateHash",
        )?,
        user_key_epoch: raw.user_key_epoch,
        public_key: require_slice_non_empty(&raw.public_key, "memberTarget.publicKey")?,
    })
}

pub(crate) fn decode_grant_list_proto(
    items: &[RemotePrincipalGrantEntry],
) -> Result<Vec<PrincipalGrantEntry>, EngineProtoError> {
    items
        .iter()
        .map(|g| {
            Ok(PrincipalGrantEntry {
                container_id: req_owned(&g.container_id, "grants.containerId")?,
                access_level: req_owned(&g.access_level, "grants.accessLevel")?,
            })
        })
        .collect()
}

pub(crate) fn decode_envelopes_proto(
    items: &[RemotePrincipalMemberEnvelope],
) -> Result<Vec<PrincipalMemberEnvelope>, EngineProtoError> {
    let mut out = Vec::with_capacity(items.len());
    for e in items {
        out.push(PrincipalMemberEnvelope {
            user_id: req_owned(&e.user_id, "memberEnvelopes.userId")?,
            user_device_state_hash: req_owned(
                &e.user_device_state_hash,
                "memberEnvelopes.userDeviceStateHash",
            )?,
            user_key_epoch: e.user_key_epoch,
            member_key_fingerprint: req_owned(
                &e.member_key_fingerprint,
                "memberEnvelopes.memberKeyFingerprint",
            )?,
            kem_cipher_text: req_owned(&e.kem_cipher_text, "memberEnvelopes.kemCipherText")?,
            wrapped_key: req_owned(&e.wrapped_key, "memberEnvelopes.wrappedKey")?,
        });
    }
    Ok(out)
}

pub(crate) fn decode_current_snapshot_proto(
    raw: Option<&RemoteCurrentPrincipalSnapshot>,
) -> Result<CurrentPrincipalPolicySnapshot, EngineProtoError> {
    let cur =
        raw.ok_or_else(|| EngineProtoError::invalid_argument("missing required 'current'"))?;
    let head = decode_principal_head_ref_proto(
        cur.head
            .as_ref()
            .ok_or_else(|| EngineProtoError::invalid_argument("missing required 'current.head'"))?,
        "current.head",
    )?;
    Ok(CurrentPrincipalPolicySnapshot {
        head,
        encapsulation_public_key: require_non_empty(
            &cur.encapsulation_public_key,
            "current.encapsulationPublicKey",
        )?
        .to_owned(),
        payload_ciphertext: require_non_empty(
            &cur.payload_ciphertext,
            "current.payloadCiphertext",
        )?
        .to_owned(),
        projection: cur
            .projection
            .iter()
            .map(decode_projection_entry_proto)
            .collect::<Result<Vec<_>, _>>()?,
        grants: decode_grant_list_proto(&cur.grants)?,
        member_envelopes: decode_envelopes_proto(&cur.member_envelopes)?,
    })
}

pub(crate) fn decode_journal_submission_proto(
    raw: Option<&RemoteJournalSubmission>,
) -> Result<JournalSubmissionSpec, EngineProtoError> {
    let j = raw.ok_or_else(|| EngineProtoError::invalid_argument("missing required 'journal'"))?;
    Ok(JournalSubmissionSpec {
        scope: decode_journal_scope_proto(j.scope.as_ref())?,
        signing_public_key: require_slice_non_empty(
            &j.signing_public_key,
            "journal.signingPublicKey",
        )?,
        signing_secret_key: Zeroizing::new(require_slice_non_empty(
            &j.signing_secret_key,
            "journal.signingSecretKey",
        )?),
        read_model_cursor: opt_string(j.read_model_cursor.as_deref(), "journal.readModelCursor")?,
        group_id: require_non_empty(&j.group_id, "journal.groupId")?.to_owned(),
    })
}

pub(crate) fn decode_policy_signers_proto(
    items: &[RemotePolicyHistorySigner],
) -> Result<Vec<PrincipalPolicySignerKey>, EngineProtoError> {
    let mut signers = Vec::with_capacity(items.len());
    for item in items {
        let user_id = require_non_empty(&item.user_id, "signers.userId")?.to_owned();
        let signing_public_key =
            require_slice_non_empty(&item.signing_public_key, "signers.signingPublicKey")?;
        let derived_fp = hex_lower(&sha256_bytes(&signing_public_key));
        if let Some(provided_fp) = opt_string(
            item.signing_key_fingerprint.as_deref(),
            "signers.signingKeyFingerprint",
        )? && !provided_fp.eq_ignore_ascii_case(&derived_fp)
        {
            return Err(EngineProtoError::invalid_argument(format!(
                "signer '{user_id}' signingKeyFingerprint '{provided_fp}' does not match signingPublicKey"
            )));
        }
        signers.push(PrincipalPolicySignerKey {
            user_id,
            signing_key_fingerprint: derived_fp,
            signing_public_key,
        });
    }
    Ok(signers)
}

pub(crate) fn decode_retirement_pin_proto(
    raw: Option<&RemoteRetirementPin>,
) -> Result<Option<OwnedRetirementPin>, EngineProtoError> {
    let Some(pin) = raw else {
        return Ok(None);
    };
    Ok(Some(OwnedRetirementPin {
        organization_id: require_non_empty(&pin.organization_id, "retirementPin.organizationId")?
            .to_owned(),
        principal_id: require_non_empty(&pin.principal_id, "retirementPin.principalId")?.to_owned(),
        policy_state_hash: require_non_empty(
            &pin.policy_state_hash,
            "retirementPin.policyStateHash",
        )?
        .to_owned(),
    }))
}

pub(crate) fn decode_opt_group_remat_proto(
    raw: Option<&RemoteGroupCommitRemat>,
) -> Result<Option<Box<GroupCommitRematSpec>>, EngineProtoError> {
    let Some(rem) = raw else {
        return Ok(None);
    };
    let pre_commit_group_policy = rem
        .pre_commit_group_policy
        .as_ref()
        .map(decode_group_policy_ref_proto)
        .transpose()?;
    Ok(Some(Box::new(GroupCommitRematSpec {
        author: decode_explicit_author_proto(rem.author.as_ref())?,
        caller_keys: decode_caller_keys_proto(rem.caller_keys.as_ref()),
        user_targets: decode_user_targets_proto(&rem.user_targets)?,
        group_policies: decode_group_policies_proto(&rem.group_policies)?,
        signer_public_keys: decode_signer_public_keys_proto(&rem.signer_public_keys)?,
        known_keks: decode_known_keks_proto(&rem.known_keks)?,
        group_grants: decode_grant_list_proto(&rem.group_grants)?,
        group_key_rotated: rem.group_key_rotated,
        revoked_container_id: opt_string(
            rem.revoked_container_id.as_deref(),
            "rematerialize.revokedContainerId",
        )?,
        member_group_id: opt_string(
            rem.member_group_id.as_deref(),
            "rematerialize.memberGroupId",
        )?,
        member_grants: decode_grant_list_proto(&rem.member_grants)?,
        member_key_rotated: rem.member_key_rotated,
        pre_commit_group_policy,
        retirement_pin: decode_retirement_pin_proto(rem.retirement_pin.as_ref())?,
    })))
}
