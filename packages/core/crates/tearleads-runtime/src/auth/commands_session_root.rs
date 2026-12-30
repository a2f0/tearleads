//! `getOrganizationRoot`: the root folders that new documents may go to.

use tearleads_client::repos::containers::list_all_containers;
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_core::pqc::ML_DSA87_PUBLIC_KEY_BYTES;
use tearleads_engine::sync::session_root::{
    RootAuthority, known_organization_root, own_root_on_record,
};
use tearleads_proto::engine::v1::{GetOrganizationRootRequest, GetOrganizationRootResponse};

use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::proto_dispatch::{EngineProtoError, require_non_empty, validate_opt_non_empty};
use crate::sync::intents::sync_intent_roots::is_local_only_root;

fn decode_optional_root_signing_pk(raw: Option<&str>) -> Result<Option<Vec<u8>>, EngineProtoError> {
    let Some(encoded) = validate_opt_non_empty(raw, "rootSigningPublicKey")? else {
        return Ok(None);
    };
    let bytes = decode_canonical_base64(encoded).ok_or_else(|| {
        EngineProtoError::invalid_argument("rootSigningPublicKey must be valid base64")
    })?;
    if bytes.len() != ML_DSA87_PUBLIC_KEY_BYTES {
        return Err(EngineProtoError::invalid_argument(
            "rootSigningPublicKey must be an ML-DSA-87 public key",
        ));
    }
    Ok(Some(bytes))
}

#[inline(never)]
pub(crate) fn get_organization_root_core<H: EngineHostCallbacks>(
    host: &H,
    request: &GetOrganizationRootRequest,
) -> Result<GetOrganizationRootResponse, EngineProtoError> {
    let trust_domain = require_non_empty(&request.identity_trust_domain, "identityTrustDomain")?;
    let owner = validate_opt_non_empty(request.owner_user_id.as_deref(), "ownerUserId")?;
    let root_signing_pk =
        decode_optional_root_signing_pk(request.root_signing_public_key.as_deref())?;
    let mut storage = HostStoragePort::new(host);
    let sync_err = |err| EngineProtoError::from_cmd_err(crate::cmd_errors::sync_err(err));
    let (root_container_id, own_root) = if request.organization_id.is_empty() {
        let own_root = own_root_on_record(&mut storage, trust_domain, root_signing_pk.as_deref())
            .map_err(sync_err)?;
        (None, own_root)
    } else {
        let authority = owner.map_or(RootAuthority::FirstVerified, RootAuthority::Owner);
        let known = known_organization_root(
            &mut storage,
            trust_domain,
            &request.organization_id,
            authority,
        )
        .map_err(sync_err)?;
        (known, None)
    };
    let local_only_root = list_all_containers(&mut storage)
        .map_err(|err| EngineProtoError::from_cmd_err(crate::cmd_errors::repo_err(err)))?
        .into_iter()
        .find(is_local_only_root)
        .map(|root| root.id);
    Ok(GetOrganizationRootResponse {
        root_container_id,
        local_root_container_id: own_root.or(local_only_root),
    })
}
