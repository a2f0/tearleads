//! Container KEK recipient wrap builders, KEK path unwrapping, author path
//! access enforcement, and signed-lineage history collection.

use std::fmt;
use tearleads_core::canonical::StringMap;

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, RngPort};
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use zeroize::Zeroizing;

use super::super::SyncError;
use super::super::crypto_kek::{
    ContainerKekKeyringWire, compute_container_kek_material_id,
    derive_container_kek_wrapping_key_pair, open_container_kek_keyring,
    unwrap_container_kek_parent_wrap,
};
use super::super::crypto_kek_wrap::{
    derive_principal_recipient_key_epoch_id, derive_user_recipient_key_epoch_id,
    unwrap_container_kek_from_wrap, wrap_container_kek_for_recipient,
};
use super::author::{GroupPrincipalPolicyRef, UserEncryptionTarget};
pub use super::wraps_access::{
    assert_author_access_on_projection, collect_signed_history_epoch_ids,
    resolve_author_access_on_projection,
};

/// Wraps `container_kek` to a parent container's ML-KEM-1024 public key, returning
/// `(wrap_json, recipient_target_json)`.
///
/// # Errors
/// Returns [`SyncError`] if parent public key decoding or encapsulation fails.
#[allow(clippy::too_many_arguments)]
pub fn build_container_parent_wrap<R: RngPort + ?Sized>(
    rng: &mut R,
    container_key_epoch_id: &str,
    manifest_hash: &str,
    parent_container_id: &str,
    parent_key_epoch_id: &str,
    parent_key_epoch_hash: &str,
    parent_public_key_b64: &str,
    container_kek: &[u8; 32],
) -> Result<(Value, Value), SyncError> {
    let parent_pk = decode_canonical_base64(parent_public_key_b64)
        .ok_or_else(|| SyncError::crypto("invalid base64 parent container public key"))?;
    let wrapped = wrap_container_kek_for_recipient(rng, &parent_pk, container_kek)?;
    let target = crate::json_obj! {
        "recipientKind": "container",
        "recipientId": parent_container_id,
        "recipientKeyEpochId": parent_key_epoch_id,
        "recipientKeyFingerprint": parent_key_epoch_hash,
    };
    let wrap = crate::json_obj! {
        "containerKeyEpochId": container_key_epoch_id,
        "recipientKind": "container",
        "recipientId": parent_container_id,
        "recipientKeyEpochId": parent_key_epoch_id,
        "recipientKeyFingerprint": parent_key_epoch_hash,
        "kemCipherText": wrapped.kem_ciphertext_b64,
        "wrappedKey": wrapped.wrapped_key_b64,
        "wrapManifestHash": manifest_hash,
    };
    Ok((wrap, target))
}

/// Wraps `container_kek` to a user's ML-KEM-1024 encryption key, returning
/// `(wrap_json, user_recipient_key_json, recipient_target_json)`.
///
/// # Errors
/// Returns [`SyncError`] if encapsulation or fingerprint check fails.
pub fn build_container_user_wrap<R: RngPort + ?Sized>(
    rng: &mut R,
    container_key_epoch_id: &str,
    manifest_hash: &str,
    target: &UserEncryptionTarget,
    container_kek: &[u8; 32],
) -> Result<(Value, Value, Value), SyncError> {
    let wrapped = wrap_container_kek_for_recipient(rng, &target.public_key, container_kek)?;
    if wrapped.key_fingerprint != target.key_fingerprint {
        return Err(SyncError::crypto(
            "user recipient public key does not match expected keyFingerprint",
        ));
    }
    let recipient_key_epoch_id = derive_user_recipient_key_epoch_id(
        &target.user_id,
        target.user_key_epoch,
        &target.user_device_state_hash,
    );
    let user_recipient_key = crate::json_obj! {
        "userId": &target.user_id,
        "userDeviceStateHash": &target.user_device_state_hash,
        "userKeyEpoch": target.user_key_epoch,
        "recipientKeyEpochId": &recipient_key_epoch_id,
        "recipientKeyFingerprint": &wrapped.key_fingerprint,
    };
    let recipient_target = crate::json_obj! {
        "recipientKind": "user",
        "recipientId": &target.user_id,
        "recipientKeyEpochId": &recipient_key_epoch_id,
        "recipientKeyFingerprint": &wrapped.key_fingerprint,
    };
    let wrap = crate::json_obj! {
        "containerKeyEpochId": container_key_epoch_id,
        "recipientKind": "user",
        "recipientId": &target.user_id,
        "recipientKeyEpochId": recipient_key_epoch_id,
        "recipientKeyFingerprint": wrapped.key_fingerprint,
        "kemCipherText": wrapped.kem_ciphertext_b64,
        "wrappedKey": wrapped.wrapped_key_b64,
        "wrapManifestHash": manifest_hash,
    };
    Ok((wrap, user_recipient_key, recipient_target))
}

/// Wraps `container_kek` to a group principal's ML-KEM-1024 encapsulation key,
/// returning `(wrap_json, recipient_target_json)`.
///
/// # Errors
/// Returns [`SyncError`] if public key decoding, fingerprint check, or encapsulation fails.
pub fn build_container_group_wrap<R: RngPort + ?Sized>(
    rng: &mut R,
    container_key_epoch_id: &str,
    manifest_hash: &str,
    policy: &GroupPrincipalPolicyRef,
    container_kek: &[u8; 32],
) -> Result<(Value, Value), SyncError> {
    let pk = decode_canonical_base64(&policy.encapsulation_public_key_b64)
        .ok_or_else(|| SyncError::crypto("invalid base64 group encapsulation key"))?;
    let wrapped = wrap_container_kek_for_recipient(rng, &pk, container_kek)?;
    if wrapped.key_fingerprint != policy.key_fingerprint {
        return Err(SyncError::crypto(
            "group encapsulation public key does not match policy keyFingerprint",
        ));
    }
    let recipient_key_epoch_id = derive_principal_recipient_key_epoch_id(
        "group",
        &policy.principal_id,
        policy.key_epoch,
        &policy.state_hash,
    );
    let recipient_target = crate::json_obj! {
        "recipientKind": "group",
        "recipientId": &policy.principal_id,
        "recipientKeyEpochId": &recipient_key_epoch_id,
        "recipientKeyFingerprint": &policy.key_fingerprint,
    };
    let wrap = crate::json_obj! {
        "containerKeyEpochId": container_key_epoch_id,
        "recipientKind": "group",
        "recipientId": &policy.principal_id,
        "recipientKeyEpochId": recipient_key_epoch_id,
        "recipientKeyFingerprint": &policy.key_fingerprint,
        "kemCipherText": wrapped.kem_ciphertext_b64,
        "wrappedKey": wrapped.wrapped_key_b64,
        "wrapManifestHash": manifest_hash,
    };
    Ok((wrap, recipient_target))
}

/// Adds the wrap of a recipient to the `wraps` of a container's key, in place of one for an
/// older key of theirs. One for the same key stays instead, as the server keeps a single
/// wrap for each and refuses another one.
pub(super) fn add_recipient_wrap(wraps: &mut Vec<Value>, new_wrap: Value) {
    let is_same = |wrap: &Value, field: &str| wrap.get(field) == new_wrap.get(field);
    let is_theirs = |wrap: &Value| is_same(wrap, "recipientKind") && is_same(wrap, "recipientId");
    if !wraps
        .iter()
        .any(|wrap| is_theirs(wrap) && is_same(wrap, "recipientKeyEpochId"))
    {
        wraps.retain(|wrap| !is_theirs(wrap));
        wraps.push(new_wrap);
    }
}

/// Holds caller ML-KEM-1024 secret keys available for unwrapping container KEKs.
#[derive(Clone, Default)]
pub struct CallerUnwrapKeys {
    /// User ML-KEM-1024 secret keys indexed by 64-hex public key fingerprint.
    pub user_secret_keys_by_fingerprint: tearleads_core::canonical::StringMap<Zeroizing<Vec<u8>>>,
    /// Group ML-KEM-1024 secret keys indexed by `recipientKeyEpochId`
    /// (`group:<id>:<keyEpoch>:<stateHash>`).
    pub group_secret_keys_by_epoch_id: tearleads_core::canonical::StringMap<Zeroizing<Vec<u8>>>,
}

impl fmt::Debug for CallerUnwrapKeys {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CallerUnwrapKeys")
            .field(
                "user_key_fingerprints",
                &self
                    .user_secret_keys_by_fingerprint
                    .keys()
                    .collect::<Vec<_>>(),
            )
            .field(
                "group_key_epoch_ids",
                &self
                    .group_secret_keys_by_epoch_id
                    .keys()
                    .collect::<Vec<_>>(),
            )
            .finish()
    }
}

/// Verifies that `parent_public_key_b64` matches the ML-KEM-1024 public key
/// deterministically derived from `unwrapped_keks[parent_key_epoch_id]` when
/// the caller holds the parent KEK.
///
/// # Errors
/// Returns [`SyncError::Crypto`] if a held parent KEK derives a different public key.
pub fn assert_parent_public_key_matches_held_kek(
    parent_container_id: &str,
    parent_key_epoch_id: &str,
    parent_public_key_b64: &str,
    unwrapped_keks: &tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
) -> Result<(), SyncError> {
    if let Some(parent_kek) = unwrapped_keks.get(parent_key_epoch_id) {
        let pair = derive_container_kek_wrapping_key_pair(parent_container_id, parent_kek)?;
        if encode_canonical_base64(&pair.public_key) != parent_public_key_b64 {
            return Err(SyncError::Crypto(format!(
                "parent container {parent_container_id} public key disagrees with held KEK"
            )));
        }
    }
    Ok(())
}

/// Walks `projection["containerKeks"]` root-to-leaf, unwrapping each level's
/// KEK from `known_keks`, parent KEK wraps (including historical parent epochs
/// opened from ancestor `keyring`s so stale children and carried descendants
/// unwrap with empty `known_keks`), or caller user/group secret keys, proving
/// every recovered KEK matches `compute_container_kek_material_id` AND its
/// derived ML-KEM-1024 public key matches `path[i].state.containerKeyPublicKey`.
///
/// # Errors
/// Returns [`SyncError::ContainerKekTargetUnreachable`] if the target container's
/// KEK cannot be unwrapped, [`SyncError::Crypto`] if a held/unwrapped KEK disagrees
/// with the served `containerKeyEpochId` or `containerKeyPublicKey` or if a
/// keyring fails AEAD/material-ID verification, or [`SyncError::Protocol`] if the
/// projection is malformed.
pub fn unwrap_container_kek_path_for_mutation<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    projection: &Value,
    caller_keys: &CallerUnwrapKeys,
    known_keks: &tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
) -> Result<tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>, SyncError> {
    let keks = projection
        .get("containerKeks")
        .and_then(Value::as_array)
        .filter(|arr| !arr.is_empty())
        .ok_or_else(|| SyncError::protocol("projection missing non-empty containerKeks"))?;
    let path = projection
        .get("path")
        .and_then(Value::as_array)
        .filter(|arr| arr.len() == keks.len())
        .ok_or_else(|| SyncError::protocol("projection path length must match containerKeks"))?;
    let mut unwrapped = known_keks.clone();
    let mut by_epoch_container: StringMap<String> = StringMap::new();

    for (bundle, level) in path.iter().zip(keks.iter()) {
        let container_id = level
            .get("containerId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| SyncError::protocol("KEK level missing containerId"))?;
        let epoch_id = level
            .get("containerKeyEpochId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| SyncError::protocol("KEK level missing containerKeyEpochId"))?;
        let epoch_u64 = level
            .get("containerKeyEpoch")
            .and_then(Value::as_u64)
            .filter(|&e| e >= 1)
            .ok_or_else(|| SyncError::protocol("KEK level missing positive containerKeyEpoch"))?;
        let key_epoch = u32::try_from(epoch_u64)
            .map_err(|_| SyncError::protocol("containerKeyEpoch exceeds u32"))?;
        let _ = by_epoch_container.insert(epoch_id.to_owned(), container_id.to_owned());

        let held_kek = if let Some(existing) = unwrapped.get(epoch_id).cloned() {
            if compute_container_kek_material_id(container_id, key_epoch, &existing)? != epoch_id {
                return Err(SyncError::Crypto(format!(
                    "known KEK for {container_id} does not match {epoch_id}"
                )));
            }
            Some(existing)
        } else if let Some(recovered) = try_unwrap_level_wraps(
            level,
            container_id,
            key_epoch,
            epoch_id,
            caller_keys,
            &unwrapped,
            &by_epoch_container,
        )? {
            let _ = unwrapped.insert(epoch_id.to_owned(), recovered.clone());
            Some(recovered)
        } else {
            None
        };
        if let Some(kek) = held_kek.as_ref() {
            verify_bundle_public_key_matches_kek(bundle, container_id, epoch_id, kek)?;
            if key_epoch >= 2 {
                collect_level_keyring_history(
                    crypto,
                    level,
                    container_id,
                    key_epoch,
                    kek,
                    &mut unwrapped,
                    &mut by_epoch_container,
                )?;
            }
        }
    }

    let target = keks
        .last()
        .ok_or_else(|| SyncError::protocol("projection containerKeks empty"))?;
    let target_id = target
        .get("containerId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let target_epoch_id = target
        .get("containerKeyEpochId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if !unwrapped.contains_key(target_epoch_id) {
        return Err(SyncError::ContainerKekTargetUnreachable {
            container_id: target_id.to_owned(),
        });
    }
    Ok(unwrapped)
}

fn collect_level_keyring_history<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    level: &Value,
    container_id: &str,
    key_epoch: u32,
    current_kek: &[u8; 32],
    unwrapped: &mut tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
    by_epoch_container: &mut StringMap<String>,
) -> Result<(), SyncError> {
    let Some(kr) = level.get("keyring").filter(|v| !v.is_null()) else {
        return Ok(());
    };
    let wire = parse_kek_keyring_wire_value(kr).ok_or_else(|| {
        SyncError::Protocol(format!("malformed container keyring for {container_id}"))
    })?;
    let hist = open_container_kek_keyring(crypto, &wire, key_epoch, current_kek)?;
    for entry in hist {
        if compute_container_kek_material_id(container_id, entry.key_epoch, &entry.key_material)?
            != entry.container_key_epoch_id
        {
            return Err(SyncError::Crypto(format!(
                "container {container_id} keyring entry {} failed material ID check",
                entry.container_key_epoch_id
            )));
        }
        let _ = by_epoch_container.insert(
            entry.container_key_epoch_id.clone(),
            container_id.to_owned(),
        );
        let _ = unwrapped.insert(entry.container_key_epoch_id, entry.key_material);
    }
    Ok(())
}

fn parse_kek_keyring_wire_value(val: &Value) -> Option<ContainerKekKeyringWire> {
    Some(ContainerKekKeyringWire {
        version: u32::try_from(val.get("version")?.as_u64()?).ok()?,
        sealing_suite: val.get("sealingSuite")?.as_str()?.to_owned(),
        container_id: val.get("containerId")?.as_str()?.to_owned(),
        container_key_epoch_id: val.get("containerKeyEpochId")?.as_str()?.to_owned(),
        iv: val.get("iv")?.as_str()?.to_owned(),
        sealed: val.get("sealed")?.as_str()?.to_owned(),
    })
}

fn verify_bundle_public_key_matches_kek(
    bundle: &Value,
    container_id: &str,
    epoch_id: &str,
    kek: &[u8; 32],
) -> Result<(), SyncError> {
    let state = bundle
        .get("state")
        .ok_or_else(|| SyncError::protocol("path bundle missing state"))?;
    if state.get("containerId").and_then(Value::as_str) != Some(container_id)
        || state.get("containerKeyEpochId").and_then(Value::as_str) != Some(epoch_id)
    {
        return Err(SyncError::Crypto(format!(
            "container {container_id} path state disagrees with containerKek {epoch_id}"
        )));
    }
    let claimed_pk = state
        .get("containerKeyPublicKey")
        .and_then(Value::as_str)
        .ok_or_else(|| SyncError::protocol("path state missing containerKeyPublicKey"))?;
    let derived = derive_container_kek_wrapping_key_pair(container_id, kek)?;
    if encode_canonical_base64(&derived.public_key) != claimed_pk {
        return Err(SyncError::Crypto(format!(
            "container {container_id} public key disagrees with unwrapped KEK {epoch_id}"
        )));
    }
    Ok(())
}

fn try_unwrap_level_wraps(
    level: &Value,
    container_id: &str,
    key_epoch: u32,
    expected_epoch_id: &str,
    caller_keys: &CallerUnwrapKeys,
    unwrapped: &tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
    by_epoch_container: &StringMap<String>,
) -> Result<Option<Zeroizing<[u8; 32]>>, SyncError> {
    let Some(wraps) = level.get("wraps").and_then(Value::as_array) else {
        return Ok(None);
    };
    for wrap in wraps {
        let (Some(kind), Some(rec_id), Some(rec_ep_id), Some(rec_fp), Some(kem_ct), Some(wk)) = (
            wrap.get("recipientKind").and_then(Value::as_str),
            wrap.get("recipientId").and_then(Value::as_str),
            wrap.get("recipientKeyEpochId").and_then(Value::as_str),
            wrap.get("recipientKeyFingerprint").and_then(Value::as_str),
            wrap.get("kemCipherText").and_then(Value::as_str),
            wrap.get("wrappedKey").and_then(Value::as_str),
        ) else {
            continue;
        };
        let candidate = match kind {
            "container" => unwrapped.get(rec_ep_id).and_then(|parent_kek| {
                let parent_cid = by_epoch_container
                    .get(rec_ep_id)
                    .map_or(rec_id, String::as_str);
                unwrap_container_kek_parent_wrap(parent_cid, parent_kek, kem_ct, wk).ok()
            }),
            "user" => caller_keys
                .user_secret_keys_by_fingerprint
                .get(rec_fp)
                .and_then(|sk| unwrap_container_kek_from_wrap(sk, rec_fp, kem_ct, wk).ok()),
            "group" => caller_keys
                .group_secret_keys_by_epoch_id
                .get(rec_ep_id)
                .and_then(|sk| unwrap_container_kek_from_wrap(sk, rec_fp, kem_ct, wk).ok()),
            _ => None,
        };
        if let Some(kek) = candidate
            && compute_container_kek_material_id(container_id, key_epoch, &kek)?
                == expected_epoch_id
        {
            return Ok(Some(kek));
        }
    }
    Ok(None)
}
