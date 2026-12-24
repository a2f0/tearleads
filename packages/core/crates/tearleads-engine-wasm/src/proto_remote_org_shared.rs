//! Shared typed Protobuf decoders for `RemoteOrgWorkflowRequest` sub-messages.

use tearleads_core::hash::sha256_bytes;
use tearleads_engine::sync::hex_lower;
use tearleads_engine::sync::principal_sync::PrincipalPolicySignerKey;
use tearleads_proto::engine::v1::{RemotePolicyHistorySigner, RemotePrincipalSigner};
use zeroize::Zeroizing;

use crate::commands_remote_org_groups_parse::OwnedPrincipalSigner;
use crate::proto_dispatch::{EngineProtoError, require_non_empty};
use crate::proto_remote_auth_shared::{opt_string, require_slice_non_empty};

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
