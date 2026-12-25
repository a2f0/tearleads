//! Shared typed Protobuf decoders for `RemoteOrgWorkflowRequest` sub-messages.

use tearleads_proto::engine::v1::RemotePrincipalSigner;
use zeroize::Zeroizing;

use crate::commands_remote_org_groups_parse::OwnedPrincipalSigner;
use crate::proto_dispatch::{EngineProtoError, require_non_empty};
use crate::proto_remote_auth_shared::require_slice_non_empty;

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
