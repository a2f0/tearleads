//! `SyncInstallCredentials` of `EngineSyncService`, and the Protobuf decoders for
//! credentials.

use std::collections::HashMap;

use tearleads_core::canonical::StringMap;
use tearleads_engine::sync::WriterKeyMap;
use tearleads_engine::sync::document_sync_wire::WriterKeyIdentity;
use tearleads_engine::sync::mutations::{
    CallerUnwrapKeys, ContainerMutationAuthor, GroupPrincipalPolicyRef,
    HistoricalGroupPrincipalHead, UserEncryptionTarget,
};
use tearleads_proto::engine::v1::{
    SyncAuthorCredentials, SyncCallerUnwrapKeys, SyncGroupPrincipalPolicy,
    SyncInstallCredentialsRequest, SyncInstallCredentialsResponse, SyncStatus,
    SyncTrustedSignerPublicKey, SyncUserEncryptionTarget,
};
use tearleads_viewmodels::slice::SliceId;
use zeroize::Zeroizing;

use crate::auth::proto_identity::InstalledRootIdentity;
use crate::auth::proto_remote_auth_shared::{
    opt_string, resolve_open_root_identity, verify_root_matches_signing_public_key,
};
use crate::host_bridge::EngineHostCallbacks;
use crate::proto_dispatch::{
    EngineDispatchCtx, EngineProtoError, require_non_empty, require_opt_non_empty,
};
use crate::session_state::WasmEngineState;
use crate::sync::commands_sync_creds::{
    SyncAuthorInputCore, SyncInstallCredentialsCoreInput, install_credentials_core,
};
use crate::sync::proto_sync_helpers::encode_current_status;

/// Credential install/logout/session replacement changes the active signing
/// identity used to project `local_uncommitted` attribution spans on document
/// session & history slices.
pub(crate) const SYNC_CREDENTIALS_SLICES: &[SliceId] = &[
    SliceId::Runtime,
    SliceId::SyncQueues,
    SliceId::SystemMonitor,
    SliceId::DocumentSession,
    SliceId::DocumentHistory,
];

pub(crate) fn status_after_credential_change(
    state: &mut WasmEngineState,
) -> Result<Option<SyncStatus>, EngineProtoError> {
    let status = encode_current_status(state, &[], None)?;
    state.bump_slices(SYNC_CREDENTIALS_SLICES);
    Ok(status)
}

pub(crate) fn handle_install_credentials<H: EngineHostCallbacks>(
    ctx: &mut EngineDispatchCtx<'_, H>,
    request: &SyncInstallCredentialsRequest,
) -> Result<SyncInstallCredentialsResponse, EngineProtoError> {
    let sync = ctx.state.sync.as_ref();
    if request.only_if_missing && sync.is_some_and(|it| it.executor.is_some()) {
        let status = encode_current_status(ctx.state, &[], None)?;
        return Ok(SyncInstallCredentialsResponse { status });
    }
    let input = decode_install_credentials_request(request, ctx.state.open_root_identity())?;
    let effects = install_credentials_core(ctx.host, ctx.state, input)
        .map_err(EngineProtoError::from_cmd_err)?;
    let status = encode_current_status(ctx.state, &effects, None)?;
    ctx.state.bump_slices(SYNC_CREDENTIALS_SLICES);
    Ok(SyncInstallCredentialsResponse { status })
}

fn decode_caller_keys_proto(
    keys: Option<&SyncCallerUnwrapKeys>,
    open_root_identity: Option<&InstalledRootIdentity>,
) -> Result<CallerUnwrapKeys, EngineProtoError> {
    let Some(keys) = keys else {
        return Ok(CallerUnwrapKeys::default());
    };
    let mut user_map = StringMap::new();
    for (fp, bytes) in &keys.user_secret_keys_by_fingerprint {
        user_map.insert(fp.clone(), Zeroizing::new(bytes.clone()));
    }
    if keys.use_open_root_identity {
        let fp = require_opt_non_empty(
            keys.root_signing_key_fingerprint.as_deref(),
            "callerKeys.rootSigningKeyFingerprint",
        )?;
        let open = resolve_open_root_identity(open_root_identity, fp, "callerKeys")?;
        user_map.insert(
            open.encapsulation_fingerprint().to_owned(),
            open.keys().recovery_secret_key.clone(),
        );
    }
    let mut group_map = StringMap::new();
    for (epoch_id, bytes) in &keys.group_secret_keys_by_epoch_id {
        group_map.insert(epoch_id.clone(), Zeroizing::new(bytes.clone()));
    }
    Ok(CallerUnwrapKeys {
        user_secret_keys_by_fingerprint: user_map,
        group_secret_keys_by_epoch_id: group_map,
    })
}

pub(crate) fn decode_author_proto(
    author: Option<&SyncAuthorCredentials>,
    open_root_identity: Option<&InstalledRootIdentity>,
) -> Result<SyncAuthorInputCore, EngineProtoError> {
    let Some(a) = author else {
        return Err(EngineProtoError::invalid_argument(
            "missing 'author' object",
        ));
    };
    let organization_id = require_non_empty(&a.organization_id, "organizationId")?.to_owned();
    let signer_user_id = require_non_empty(&a.signer_user_id, "signerUserId")?.to_owned();
    if a.use_enrolled_device_signer && a.use_open_root_identity {
        return Err(EngineProtoError::invalid_argument(
            "cannot set both 'useEnrolledDeviceSigner' and 'useOpenRootIdentity'",
        ));
    }
    if a.use_enrolled_device_signer {
        return Ok(SyncAuthorInputCore::Enrolled {
            organization_id,
            signer_user_id,
            device_id: opt_string(a.signer_device_id.as_deref(), "signerDeviceId")?,
        });
    }
    let signer_device_id = require_non_empty(
        a.signer_device_id.as_deref().unwrap_or(""),
        "signerDeviceId",
    )?
    .to_owned();
    if a.use_open_root_identity {
        if a.signer_secret_key.is_some() {
            return Err(EngineProtoError::invalid_argument(
                "cannot set 'signerSecretKey' with 'useOpenRootIdentity'",
            ));
        }
        let fp = require_opt_non_empty(
            a.root_signing_key_fingerprint.as_deref(),
            "author.rootSigningKeyFingerprint",
        )?;
        let open = resolve_open_root_identity(open_root_identity, fp, "author")?;
        if let Some(pk) = a.signer_public_key.as_ref() {
            verify_root_matches_signing_public_key(open.keys(), pk)?;
        }
        return Ok(SyncAuthorInputCore::Explicit(ContainerMutationAuthor {
            organization_id,
            signer_user_id,
            signer_device_id,
            signer_public_key: open.keys().signing_public_key.clone(),
            signer_secret_key: open.keys().signing_secret_key.clone(),
        }));
    }
    let signer_public_key = a
        .signer_public_key
        .as_ref()
        .filter(|b| !b.is_empty())
        .ok_or_else(|| {
            EngineProtoError::invalid_argument("missing required 'signerPublicKey' bytes")
        })?
        .clone();
    let signer_secret_key = Zeroizing::new(
        a.signer_secret_key
            .as_ref()
            .filter(|b| !b.is_empty())
            .ok_or_else(|| {
                EngineProtoError::invalid_argument("missing required 'signerSecretKey' bytes")
            })?
            .clone(),
    );
    Ok(SyncAuthorInputCore::Explicit(ContainerMutationAuthor {
        organization_id,
        signer_user_id,
        signer_device_id,
        signer_public_key,
        signer_secret_key,
    }))
}

pub(crate) fn decode_user_targets_proto(
    items: &[SyncUserEncryptionTarget],
) -> Result<StringMap<UserEncryptionTarget>, EngineProtoError> {
    let mut out = StringMap::new();
    for item in items {
        let user_id = require_non_empty(&item.user_id, "userId")?.to_owned();
        let user_device_state_hash =
            require_non_empty(&item.user_device_state_hash, "userDeviceStateHash")?.to_owned();
        let key_fingerprint =
            require_non_empty(&item.key_fingerprint, "keyFingerprint")?.to_owned();
        if item.public_key.is_empty() {
            return Err(EngineProtoError::invalid_argument(
                "userTarget 'publicKey' must not be empty",
            ));
        }
        out.insert(
            user_id.clone(),
            UserEncryptionTarget {
                user_id,
                user_device_state_hash,
                user_key_epoch: item.user_key_epoch,
                public_key: item.public_key.clone(),
                key_fingerprint,
            },
        );
    }
    Ok(out)
}

fn validate_member_user_ids(ids: &[String]) -> Result<Vec<String>, EngineProtoError> {
    let mut out = Vec::with_capacity(ids.len());
    for id in ids {
        out.push(require_non_empty(id, "memberUserIds")?.to_owned());
    }
    Ok(out)
}

pub(crate) fn decode_group_policy_ref_proto(
    item: &SyncGroupPrincipalPolicy,
) -> Result<GroupPrincipalPolicyRef, EngineProtoError> {
    let principal_id = require_non_empty(&item.principal_id, "principalId")?.to_owned();
    let state_hash = require_non_empty(&item.state_hash, "stateHash")?.to_owned();
    let key_fingerprint = require_non_empty(&item.key_fingerprint, "keyFingerprint")?.to_owned();
    if item.encapsulation_public_key.is_empty() {
        return Err(EngineProtoError::invalid_argument(
            "groupPolicy 'encapsulationPublicKey' must not be empty",
        ));
    }
    let mut historical_heads = Vec::with_capacity(item.historical_heads.len());
    for h in &item.historical_heads {
        historical_heads.push(HistoricalGroupPrincipalHead {
            version: h.version,
            key_epoch: h.key_epoch,
            state_hash: require_non_empty(&h.state_hash, "stateHash")?.to_owned(),
            key_fingerprint: require_non_empty(&h.key_fingerprint, "keyFingerprint")?.to_owned(),
            member_user_ids: validate_member_user_ids(&h.member_user_ids)?,
            member_identities: StringMap::new(),
        });
    }
    let member_user_ids = validate_member_user_ids(&item.member_user_ids)?;
    Ok(GroupPrincipalPolicyRef {
        principal_id,
        version: item.version,
        key_epoch: item.key_epoch,
        state_hash,
        key_fingerprint,
        encapsulation_public_key_b64: tearleads_core::keying::base64::encode_canonical_base64(
            &item.encapsulation_public_key,
        ),
        member_user_ids,
        // The page does not know them.
        member_identities: StringMap::new(),
        historical_heads,
    })
}

pub(crate) fn decode_group_policies_proto(
    items: &[SyncGroupPrincipalPolicy],
) -> Result<StringMap<GroupPrincipalPolicyRef>, EngineProtoError> {
    let mut out = StringMap::new();
    for item in items {
        let policy = decode_group_policy_ref_proto(item)?;
        out.insert(policy.principal_id.clone(), policy);
    }
    Ok(out)
}

pub(crate) fn decode_signer_public_keys_proto(
    items: &[SyncTrustedSignerPublicKey],
) -> Result<WriterKeyMap, EngineProtoError> {
    let mut out = WriterKeyMap::new();
    for item in items {
        let user_id = require_non_empty(&item.user_id, "userId")?;
        let device_id = require_non_empty(&item.device_id, "deviceId")?;
        let key_fingerprint = require_non_empty(&item.key_fingerprint, "keyFingerprint")?;
        if item.public_key.is_empty() {
            return Err(EngineProtoError::invalid_argument(
                "signerPublicKey 'publicKey' must not be empty",
            ));
        }
        out.insert(
            WriterKeyIdentity::new(user_id, device_id, key_fingerprint),
            item.public_key.clone(),
        );
    }
    Ok(out)
}

pub(crate) fn decode_known_keks_proto<S: std::hash::BuildHasher>(
    entries: &HashMap<String, Vec<u8>, S>,
) -> Result<StringMap<Zeroizing<[u8; 32]>>, EngineProtoError> {
    let mut known_keks = StringMap::new();
    for (epoch_id, bytes) in entries {
        let arr: [u8; 32] = bytes.as_slice().try_into().map_err(|_| {
            EngineProtoError::invalid_argument(format!(
                "knownKeks['{epoch_id}'] must be exactly 32 bytes"
            ))
        })?;
        known_keks.insert(epoch_id.clone(), Zeroizing::new(arr));
    }
    Ok(known_keks)
}

pub(crate) fn decode_install_credentials_request(
    request: &SyncInstallCredentialsRequest,
    open_root_identity: Option<&InstalledRootIdentity>,
) -> Result<SyncInstallCredentialsCoreInput, EngineProtoError> {
    let runtime_peer_seed =
        require_non_empty(&request.runtime_peer_seed, "runtimePeerSeed")?.to_owned();
    Ok(SyncInstallCredentialsCoreInput {
        author: decode_author_proto(request.author.as_ref(), open_root_identity)?,
        caller_keys: decode_caller_keys_proto(request.caller_keys.as_ref(), open_root_identity)?,
        user_targets: decode_user_targets_proto(&request.user_targets)?,
        group_policies: decode_group_policies_proto(&request.group_policies)?,
        signer_public_keys: decode_signer_public_keys_proto(&request.signer_public_keys)?,
        known_keks: decode_known_keks_proto(&request.known_keks)?,
        runtime_peer_seed,
    })
}
