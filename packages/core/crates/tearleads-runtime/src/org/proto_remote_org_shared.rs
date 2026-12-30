//! Shared typed Protobuf decoders for `RemoteOrgWorkflowRequest` sub-messages.

use tearleads_proto::engine::v1::RemotePrincipalSigner;

use crate::auth::proto_identity::InstalledRootIdentity;
use crate::auth::proto_remote_auth_shared::{
    require_slice_non_empty, resolve_open_root_identity, verify_root_matches_signing_public_key,
};
use crate::org::groups::commands_remote_org_groups_parse::OwnedPrincipalSigner;
use crate::proto_dispatch::{EngineProtoError, require_non_empty};

pub(crate) fn decode_principal_signer_proto(
    raw: Option<&RemotePrincipalSigner>,
    open_root_identity: Option<&InstalledRootIdentity>,
) -> Result<OwnedPrincipalSigner, EngineProtoError> {
    let s = raw.ok_or_else(|| EngineProtoError::invalid_argument("missing required 'signer'"))?;
    let signing_public_key =
        require_slice_non_empty(&s.signing_public_key, "signer.signingPublicKey")?;
    let fp = require_non_empty(
        &s.root_signing_key_fingerprint,
        "signer.rootSigningKeyFingerprint",
    )?;
    let open = resolve_open_root_identity(open_root_identity, fp, "signer")?;
    verify_root_matches_signing_public_key(open.keys(), &signing_public_key)?;
    Ok(OwnedPrincipalSigner {
        user_id: require_non_empty(&s.user_id, "signer.userId")?.to_owned(),
        device_id: require_non_empty(&s.device_id, "signer.deviceId")?.to_owned(),
        signing_public_key,
        signing_secret_key: open.keys().signing_secret_key.clone(),
    })
}
