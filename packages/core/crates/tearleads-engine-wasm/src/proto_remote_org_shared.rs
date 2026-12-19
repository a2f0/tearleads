//! Shared typed Protobuf decoders for `RemoteOrgWorkflowRequest` sub-messages.

use tearleads_core::hash::sha256_bytes;
use tearleads_engine::admin::org_leave::OrganizationLeaveMembersHead;
use tearleads_engine::admin::policy_mutations::PrincipalHeadRef;
use tearleads_engine::sync::hex_lower;
use tearleads_engine::sync::principal_sync::PrincipalPolicySignerKey;
use tearleads_proto::engine::v1::{
    RemotePolicyHistorySigner, RemotePrincipalHeadRef, RemotePrincipalSigner,
};
use zeroize::Zeroizing;

use crate::commands_remote_org_groups_parse::OwnedPrincipalSigner;
use crate::proto_dispatch::{EngineProtoError, require_non_empty, require_opt_non_empty};
use crate::proto_remote_auth_shared::{opt_string, require_slice_non_empty};
use tearleads_engine::sync::is_sha256_hex;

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
    let principal_id =
        require_non_empty(&raw.principal_id, &format!("{field}.principalId"))?.to_owned();
    let state_hash = require_non_empty(&raw.state_hash, &format!("{field}.stateHash"))?.to_owned();
    let key_fingerprint =
        require_non_empty(&raw.key_fingerprint, &format!("{field}.keyFingerprint"))?.to_owned();
    PrincipalHeadRef::new_validated(
        principal_type,
        principal_id,
        raw.version,
        raw.key_epoch,
        state_hash,
        key_fingerprint,
    )
    .map_err(|err| EngineProtoError::invalid_argument(err.to_string()))
}

pub(crate) fn decode_leave_members_head_proto(
    raw: Option<&RemotePrincipalHeadRef>,
) -> Result<OrganizationLeaveMembersHead, EngineProtoError> {
    let mh =
        raw.ok_or_else(|| EngineProtoError::invalid_argument("missing required 'membersHead'"))?;
    if mh.version < 1 || mh.key_epoch < 1 {
        return Err(EngineProtoError::invalid_argument(
            "membersHead version and keyEpoch must be >= 1",
        ));
    }
    let state_hash = require_non_empty(&mh.state_hash, "membersHead.stateHash")?.to_owned();
    let key_fingerprint =
        require_non_empty(&mh.key_fingerprint, "membersHead.keyFingerprint")?.to_owned();
    if !is_sha256_hex(&state_hash) || !is_sha256_hex(&key_fingerprint) {
        return Err(EngineProtoError::invalid_argument(
            "membersHead stateHash and keyFingerprint must be 64-hex",
        ));
    }
    Ok(OrganizationLeaveMembersHead {
        principal_id: require_non_empty(&mh.principal_id, "membersHead.principalId")?.to_owned(),
        version: mh.version,
        key_epoch: mh.key_epoch,
        state_hash,
        key_fingerprint,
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
