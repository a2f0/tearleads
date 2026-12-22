//! Command handler for `syncInstallCredentials`, wiring authenticated author,
//! unwrap keys, optional runtime peer seed, and trust maps into
//! `WasmSyncRuntime`'s [`DefaultSyncLaneExecutor`].

#[cfg(test)]
use serde_json::Value;
use tearleads_client::execution::HostEffect;
use tearleads_client::repos::identity_pins::{
    TrustedUserIdentityPin, get_trusted_user_identity_pin,
};
use tearleads_core::canonical::{StringMap, device_signer_name};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_core::pqc::{ML_DSA87_PUBLIC_KEY_BYTES, ML_DSA87_SECRET_KEY_BYTES};
use tearleads_engine::auth::device_enrollment::decode_key_epoch_secrets;
use tearleads_engine::sync::WriterKeyMap;
use tearleads_engine::sync::coordinator::{SyncEngineConfig, SyncEngineLifecycle};
use tearleads_engine::sync::crypto::derive_user_encryption_key_pair;
use tearleads_engine::sync::derive_record_peer_id;
use tearleads_engine::sync::document_sync_wire::WriterKeyIdentity;
use tearleads_engine::sync::executor::DefaultSyncLaneExecutor;
use tearleads_engine::sync::hex_lower;
use tearleads_engine::sync::mutations::{
    CallerUnwrapKeys, ContainerMutationAuthor, GroupPrincipalPolicyRef, UserEncryptionTarget,
};
use tearleads_engine::sync::recipient_checkpoints::RecipientCheckpoints;
use zeroize::Zeroizing;

#[cfg(test)]
use crate::commands::req_str;
#[cfg(test)]
use crate::commands_remote_containers_parse::{
    parse_author, parse_caller_keys, parse_group_policies, parse_known_keks,
    parse_signer_public_keys, parse_user_targets,
};
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::session_state::WasmEngineState;
use crate::sync_stored_device::{EnrolledDevice, StoredDevice, read_stored_device};

pub(crate) enum SyncAuthorInputCore {
    Explicit(ContainerMutationAuthor),
    /// This install's enrolled device, whose key only the engine holds.
    Enrolled {
        organization_id: String,
        signer_user_id: String,
        /// The device the page means, if it named one.
        device_id: Option<String>,
    },
}

impl std::fmt::Debug for SyncAuthorInputCore {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Explicit(author) => author.fmt(f),
            Self::Enrolled { device_id, .. } => f.debug_tuple("Enrolled").field(device_id).finish(),
        }
    }
}

pub(crate) struct SyncInstallCredentialsCoreInput {
    pub(crate) author: SyncAuthorInputCore,
    pub(crate) caller_keys: CallerUnwrapKeys,
    pub(crate) user_targets: StringMap<UserEncryptionTarget>,
    pub(crate) group_policies: StringMap<GroupPrincipalPolicyRef>,
    pub(crate) signer_public_keys: WriterKeyMap,
    pub(crate) known_keks: StringMap<Zeroizing<[u8; 32]>>,
    pub(crate) runtime_peer_seed: String,
}

struct SelfEnrolledChainSeed {
    device_id: String,
    chain_version: u64,
    chain_hash: String,
    device_pk: Vec<u8>,
}

fn resolve_author_core(
    author: SyncAuthorInputCore,
    enrolled: Option<&EnrolledDevice>,
) -> Result<(ContainerMutationAuthor, bool), (&'static str, String)> {
    match author {
        SyncAuthorInputCore::Explicit(explicit) => Ok((explicit, false)),
        SyncAuthorInputCore::Enrolled {
            organization_id,
            signer_user_id,
            device_id: _,
        } => {
            let (row, keys) = enrolled.ok_or_else(|| {
                (
                    "sync_error",
                    "useEnrolledDeviceSigner requested without an active enrolled device"
                        .to_owned(),
                )
            })?;
            let signer_device_id = device_signer_name(&keys.device_id, &row.chain_state_hash)
                .ok_or_else(|| {
                    (
                        "sync_error",
                        "enrolled device is missing a valid device signer name (deviceId/chainStateHash)"
                            .to_owned(),
                    )
                })?;
            Ok((
                ContainerMutationAuthor {
                    organization_id,
                    signer_user_id,
                    signer_device_id,
                    signer_public_key: keys.signing_public_key.clone(),
                    signer_secret_key: keys.signing_secret_key.clone(),
                },
                true,
            ))
        }
    }
}

#[cfg(test)]
pub(crate) fn parse_author_input_json(
    params: &Value,
) -> Result<SyncAuthorInputCore, (&'static str, String)> {
    let use_enrolled = params
        .get("author")
        .and_then(|a| a.get("useEnrolledDeviceSigner"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if !use_enrolled {
        return parse_author(params).map(SyncAuthorInputCore::Explicit);
    }
    let obj = params
        .get("author")
        .ok_or_else(|| crate::cmd_errors::err_msg("invalid_params", "missing 'author' object"))?;
    Ok(SyncAuthorInputCore::Enrolled {
        organization_id: req_str(obj, "organizationId")?.to_owned(),
        signer_user_id: req_str(obj, "signerUserId")?.to_owned(),
        device_id: crate::commands::opt_str(obj, "signerDeviceId")?.map(str::to_owned),
    })
}

fn validate_sync_author(
    author: &ContainerMutationAuthor,
    cfg: &SyncEngineConfig,
    use_enrolled_author: bool,
    enrolled: Option<&EnrolledDevice>,
) -> Result<(), (&'static str, String)> {
    if author.signer_public_key.len() != ML_DSA87_PUBLIC_KEY_BYTES {
        return Err((
            "invalid_params",
            format!(
                "sync credentials signerPublicKeyBase64 must be {ML_DSA87_PUBLIC_KEY_BYTES} bytes (got {})",
                author.signer_public_key.len()
            ),
        ));
    }
    if author.signer_secret_key.len() != ML_DSA87_SECRET_KEY_BYTES {
        return Err((
            "invalid_params",
            format!(
                "sync credentials signerSecretKeyBase64 must be {ML_DSA87_SECRET_KEY_BYTES} bytes (got {})",
                author.signer_secret_key.len()
            ),
        ));
    }
    if author.signer_user_id != cfg.user_id {
        return Err((
            "invalid_params",
            format!(
                "sync credentials signerUserId '{}' does not match syncInit userId '{}'",
                author.signer_user_id, cfg.user_id
            ),
        ));
    }
    let enrolled_device_matches =
        use_enrolled_author && enrolled.is_some_and(|(_, keys)| keys.device_id == cfg.device_id);
    if author.signer_device_id != cfg.device_id && !enrolled_device_matches {
        return Err((
            "invalid_params",
            format!(
                "sync credentials signerDeviceId '{}' does not match syncInit deviceId '{}'",
                author.signer_device_id, cfg.device_id
            ),
        ));
    }
    Ok(())
}

fn merge_enrolled_device_trust(
    user_id: &str,
    enrolled: EnrolledDevice,
    caller_keys: &mut CallerUnwrapKeys,
    user_targets: &mut StringMap<UserEncryptionTarget>,
    signer_public_keys: &mut WriterKeyMap,
) -> Option<SelfEnrolledChainSeed> {
    let (row, keys) = enrolled;
    let epoch_secrets = decode_key_epoch_secrets(&row.key_epoch_secrets).unwrap_or_default();
    let mut latest_epoch: Option<(u32, Vec<u8>, String)> = None;
    for (idx, secret) in epoch_secrets.iter().enumerate() {
        if let Ok(pair) = derive_user_encryption_key_pair(secret) {
            let fp = hex_lower(&sha256_bytes(&pair.public_key));
            if !caller_keys
                .user_secret_keys_by_fingerprint
                .contains_key(&fp)
            {
                let _ = caller_keys
                    .user_secret_keys_by_fingerprint
                    .insert(fp.clone(), pair.secret_key);
            }
            if let Ok(epoch) = u32::try_from(idx + 1) {
                latest_epoch = Some((epoch, pair.public_key, fp));
            }
        }
    }
    if let Some((epoch, pk, fp)) = latest_epoch
        && !user_targets.contains_key(user_id)
        && !row.chain_state_hash.is_empty()
    {
        let _ = user_targets.insert(
            user_id.to_owned(),
            UserEncryptionTarget {
                user_id: user_id.to_owned(),
                user_device_state_hash: row.chain_state_hash.clone(),
                user_key_epoch: epoch,
                public_key: pk,
                key_fingerprint: fp,
            },
        );
    }
    let dev_fp = hex_lower(&sha256_bytes(&keys.signing_public_key));
    if let Some(canonical_dev_signer) = device_signer_name(&keys.device_id, &row.chain_state_hash) {
        let canon_id = WriterKeyIdentity::new(user_id, &canonical_dev_signer, &dev_fp);
        if !signer_public_keys.contains_key(&canon_id) {
            let _ = signer_public_keys.insert(canon_id, keys.signing_public_key.clone());
        }
    }
    let seed = if row.chain_state_hash.is_empty() {
        None
    } else {
        Some(SelfEnrolledChainSeed {
            device_id: keys.device_id.clone(),
            chain_version: u64::try_from(row.chain_version).unwrap_or(1).max(1),
            chain_hash: row.chain_state_hash,
            device_pk: keys.signing_public_key.clone(),
        })
    };
    let dev_id = WriterKeyIdentity::new(user_id, &keys.device_id, &dev_fp);
    if !signer_public_keys.contains_key(&dev_id) {
        let _ = signer_public_keys.insert(dev_id, keys.signing_public_key);
    }
    seed
}

fn merge_root_pin_trust(
    user_id: &str,
    pin: &TrustedUserIdentityPin,
    signer_public_keys: &mut WriterKeyMap,
) -> Option<Vec<u8>> {
    let root_pk = decode_canonical_base64(&pin.signing_public_key)?;
    if root_pk.len() != ML_DSA87_PUBLIC_KEY_BYTES {
        return None;
    }
    let root_fp = &pin.signing_key_fingerprint;
    let root_id = WriterKeyIdentity::new(user_id, "root", root_fp);
    if !signer_public_keys.contains_key(&root_id) {
        let _ = signer_public_keys.insert(root_id, root_pk.clone());
    }
    let sk_id = WriterKeyIdentity::new(user_id, &format!("signing-key:{root_fp}"), root_fp);
    if !signer_public_keys.contains_key(&sk_id) {
        let _ = signer_public_keys.insert(sk_id, root_pk.clone());
    }
    Some(root_pk)
}

pub(crate) fn install_credentials_core<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    input: SyncInstallCredentialsCoreInput,
) -> Result<Vec<HostEffect>, (&'static str, String)> {
    let runtime = state.sync.as_mut().ok_or_else(|| {
        (
            "sync_not_initialized",
            "sync runtime is not initialized; call syncInit first".to_owned(),
        )
    })?;
    if runtime.engine.lifecycle() != SyncEngineLifecycle::Active {
        return Err((
            "sync_logged_out",
            "cannot install sync credentials after logout".to_owned(),
        ));
    }
    let cfg = runtime.engine.config().clone();
    let mut storage = HostStoragePort::new(host);
    let stored = read_stored_device(&mut storage, &cfg.api_origin, &cfg.user_id);
    let enrolled = match stored.map_err(crate::cmd_errors::sync_err)? {
        StoredDevice::Enrolled(device) => Some(*device),
        // Until a device is enrolled here, the page signs with its own key.
        StoredDevice::Absent | StoredDevice::Pending | StoredDevice::Replacing => None,
        StoredDevice::Removed => {
            runtime.executor = None;
            return Err((
                "device_removed",
                "this device was removed from the account".to_owned(),
            ));
        }
    };
    let root_pin = get_trusted_user_identity_pin(&mut storage, &cfg.api_origin, &cfg.user_id)
        .map_err(crate::cmd_errors::repo_err)?;

    let (author, use_enrolled_author) = resolve_author_core(input.author, enrolled.as_ref())?;
    validate_sync_author(&author, &cfg, use_enrolled_author, enrolled.as_ref())?;
    let mut caller_keys = input.caller_keys;
    let mut user_targets = input.user_targets;
    let group_policies = input.group_policies;
    let mut signer_public_keys = input.signer_public_keys;
    let known_keks = input.known_keks;
    let peer_id = derive_record_peer_id(
        &input.runtime_peer_seed,
        Some(&author.signer_user_id),
        "__executor__",
        None,
    )
    .map_err(crate::cmd_errors::crdt_err)?;

    let self_enrolled_chain_seed = enrolled.and_then(|e| {
        merge_enrolled_device_trust(
            &cfg.user_id,
            e,
            &mut caller_keys,
            &mut user_targets,
            &mut signer_public_keys,
        )
    });
    let root_signing_pk_for_seed = root_pin
        .as_ref()
        .and_then(|pin| merge_root_pin_trust(&cfg.user_id, pin, &mut signer_public_keys));
    let author_fp = hex_lower(&sha256_bytes(&author.signer_public_key));
    let author_id =
        WriterKeyIdentity::new(&author.signer_user_id, &author.signer_device_id, &author_fp);
    if !signer_public_keys.contains_key(&author_id) {
        let _ = signer_public_keys.insert(author_id, author.signer_public_key.clone());
    }

    let mut executor =
        DefaultSyncLaneExecutor::new(author, caller_keys, cfg.app_kind.clone(), peer_id);
    executor.set_runtime_peer_seed(Some(input.runtime_peer_seed));
    for target in user_targets.into_values_vec() {
        executor.register_user_target(target);
    }
    for policy in group_policies.into_values_vec() {
        executor.register_group_policy(policy);
    }
    for (identity, pk) in signer_public_keys {
        executor
            .register_trusted_signer_key(identity, pk)
            .map_err(|e| ("invalid_params", e.to_string()))?;
    }
    for (epoch_id, kek) in known_keks {
        let _ = executor.known_container_keks_mut().insert(epoch_id, kek);
    }
    if let (Some(root_pk), Some(seed)) = (root_signing_pk_for_seed, self_enrolled_chain_seed) {
        executor.seed_local_self_enrolled_device_chain(
            &cfg.user_id,
            &root_pk,
            &seed.device_id,
            seed.chain_version,
            &seed.chain_hash,
            &seed.device_pk,
        );
    }

    let mut effects = Vec::new();
    runtime.install_credentials(host, executor, &mut effects);
    Ok(effects)
}

#[cfg(test)]
pub(crate) fn cmd_sync_install_credentials<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let input = SyncInstallCredentialsCoreInput {
        author: parse_author_input_json(params)?,
        caller_keys: parse_caller_keys(params)?,
        user_targets: parse_user_targets(params)?,
        group_policies: parse_group_policies(params)?,
        signer_public_keys: parse_signer_public_keys(params)?,
        known_keks: parse_known_keks(params)?,
        runtime_peer_seed: req_str(params, "runtimePeerSeed")?.to_owned(),
    };
    let effects = install_credentials_core(host, state, input)?;
    let rt = state.sync.as_ref().ok_or_else(|| {
        (
            "sync_not_initialized",
            "sync runtime is not initialized; call syncInit first".to_owned(),
        )
    })?;
    Ok(rt.status_json(&effects))
}

/// Refreshes the live sync executor's enrolled user encryption keys, self
/// encryption target, and device signer identity from SQLite after a device
/// chain mutation (pairing, removal, key-epoch rotation, or cold recovery).
///
/// If this device was removed itself, the executor goes, with the keys it holds:
/// live sync would sign with them until the page reacts.
pub(crate) fn refresh_live_executor_enrollment_keys<H: EngineHostCallbacks>(
    host: &H,
    runtime: &mut crate::sync_runtime::WasmSyncRuntime,
) {
    let cfg = runtime.engine.config().clone();
    let mut storage = HostStoragePort::new(host);
    let (row, keys) = match read_stored_device(&mut storage, &cfg.api_origin, &cfg.user_id) {
        Ok(StoredDevice::Enrolled(device)) => *device,
        Ok(StoredDevice::Removed) => {
            runtime.executor = None;
            return;
        }
        // There are no newer keys to take over.
        Ok(StoredDevice::Absent | StoredDevice::Pending | StoredDevice::Replacing) | Err(_) => {
            return;
        }
    };
    let Some(executor) = runtime.executor.as_mut() else {
        return;
    };
    let root_pin = get_trusted_user_identity_pin(&mut storage, &cfg.api_origin, &cfg.user_id)
        .ok()
        .flatten();
    let checkpoints = RecipientCheckpoints::load(&mut storage);
    let _ = storage;

    let epoch_secrets = decode_key_epoch_secrets(&row.key_epoch_secrets).unwrap_or_default();
    let mut latest_epoch: Option<(u32, Vec<u8>, String)> = None;
    for (idx, secret) in epoch_secrets.iter().enumerate() {
        if let Ok(pair) = derive_user_encryption_key_pair(secret) {
            let fp = hex_lower(&sha256_bytes(&pair.public_key));
            let _ = executor
                .caller_keys_mut()
                .user_secret_keys_by_fingerprint
                .insert(fp.clone(), pair.secret_key);
            if let Ok(epoch) = u32::try_from(idx + 1) {
                latest_epoch = Some((epoch, pair.public_key, fp));
            }
        }
    }
    if let Some((epoch, pk, fp)) = latest_epoch
        && !row.chain_state_hash.is_empty()
    {
        let target = UserEncryptionTarget {
            user_id: cfg.user_id.clone(),
            user_device_state_hash: row.chain_state_hash.clone(),
            user_key_epoch: epoch,
            public_key: pk,
            key_fingerprint: fp,
        };
        // The executor may have read a newer state that this row does not have yet.
        if checkpoints.is_ok_and(|newest| newest.check_target(&target).is_ok()) {
            executor.register_user_target(target);
        }
    }
    let dev_fp = hex_lower(&sha256_bytes(&keys.signing_public_key));
    if let Some(canonical_dev_signer) = device_signer_name(&keys.device_id, &row.chain_state_hash) {
        let _ = executor.register_trusted_signer_key(
            WriterKeyIdentity::new(&cfg.user_id, &canonical_dev_signer, &dev_fp),
            keys.signing_public_key.clone(),
        );
        let device_prefix = format!("device:{}:", keys.device_id);
        if executor
            .author()
            .signer_device_id
            .starts_with(&device_prefix)
        {
            executor.set_author_signer_device_id(canonical_dev_signer);
        }
    }
    let _ = executor.register_trusted_signer_key(
        WriterKeyIdentity::new(&cfg.user_id, &keys.device_id, &dev_fp),
        keys.signing_public_key.clone(),
    );
    if !row.chain_state_hash.is_empty()
        && let Some(pin) = root_pin.as_ref()
        && let Some(root_pk) = decode_canonical_base64(&pin.signing_public_key)
            .filter(|b| b.len() == ML_DSA87_PUBLIC_KEY_BYTES)
    {
        executor.seed_local_self_enrolled_device_chain(
            &cfg.user_id,
            &root_pk,
            &keys.device_id,
            u64::try_from(row.chain_version).unwrap_or(1).max(1),
            &row.chain_state_hash,
            &keys.signing_public_key,
        );
    }
}
