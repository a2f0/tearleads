//! Container KEK recipient wrap builders, KEK path unwrapping, author path
//! access enforcement, and signed-lineage history collection.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;

use serde_json::{Value, json};
use tearleads_client::ports::RngPort;
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_core::keying::container::grants::{
    ContainerPath, require_container_path_user_access,
};
use tearleads_core::keying::enums::ContainerAccessLevel;
use tearleads_core::keying::{
    KeyingRefusal, KeyingRefusalKind, KeyingVerificationCode, read_artifacts,
};
use zeroize::Zeroizing;

use super::super::crypto_kek::{
    compute_container_kek_material_id, unwrap_container_kek_parent_wrap,
};
use super::super::crypto_kek_wrap::{
    derive_principal_recipient_key_epoch_id, derive_user_recipient_key_epoch_id,
    unwrap_container_kek_from_wrap, wrap_container_kek_for_recipient,
};
use super::super::{SyncError, artifact_from_json};
use super::author::{GroupPrincipalPolicyRef, UserEncryptionTarget};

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
    let parent_pk = decode_canonical_base64(parent_public_key_b64).ok_or_else(|| {
        SyncError::Crypto("invalid base64 parent container public key".to_owned())
    })?;
    let wrapped = wrap_container_kek_for_recipient(rng, &parent_pk, container_kek)?;
    let target = json!({
        "recipientKind": "container",
        "recipientId": parent_container_id,
        "recipientKeyEpochId": parent_key_epoch_id,
        "recipientKeyFingerprint": parent_key_epoch_hash,
    });
    let wrap = json!({
        "containerKeyEpochId": container_key_epoch_id,
        "recipientKind": "container",
        "recipientId": parent_container_id,
        "recipientKeyEpochId": parent_key_epoch_id,
        "recipientKeyFingerprint": parent_key_epoch_hash,
        "kemCipherText": wrapped.kem_ciphertext_b64,
        "wrappedKey": wrapped.wrapped_key_b64,
        "wrapManifestHash": manifest_hash,
    });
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
        return Err(SyncError::Crypto(
            "user recipient public key does not match expected keyFingerprint".to_owned(),
        ));
    }
    let recipient_key_epoch_id = derive_user_recipient_key_epoch_id(
        &target.user_id,
        target.user_key_epoch,
        &target.user_device_state_hash,
    );
    let user_recipient_key = json!({
        "userId": target.user_id,
        "userDeviceStateHash": target.user_device_state_hash,
        "userKeyEpoch": target.user_key_epoch,
        "recipientKeyEpochId": recipient_key_epoch_id,
        "recipientKeyFingerprint": wrapped.key_fingerprint,
    });
    let recipient_target = json!({
        "recipientKind": "user",
        "recipientId": target.user_id,
        "recipientKeyEpochId": recipient_key_epoch_id,
        "recipientKeyFingerprint": wrapped.key_fingerprint,
    });
    let wrap = json!({
        "containerKeyEpochId": container_key_epoch_id,
        "recipientKind": "user",
        "recipientId": target.user_id,
        "recipientKeyEpochId": recipient_key_epoch_id,
        "recipientKeyFingerprint": wrapped.key_fingerprint,
        "kemCipherText": wrapped.kem_ciphertext_b64,
        "wrappedKey": wrapped.wrapped_key_b64,
        "wrapManifestHash": manifest_hash,
    });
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
        .ok_or_else(|| SyncError::Crypto("invalid base64 group encapsulation key".to_owned()))?;
    let wrapped = wrap_container_kek_for_recipient(rng, &pk, container_kek)?;
    if wrapped.key_fingerprint != policy.key_fingerprint {
        return Err(SyncError::Crypto(
            "group encapsulation public key does not match policy keyFingerprint".to_owned(),
        ));
    }
    let recipient_key_epoch_id = derive_principal_recipient_key_epoch_id(
        "group",
        &policy.principal_id,
        policy.key_epoch,
        &policy.state_hash,
    );
    let recipient_target = json!({
        "recipientKind": "group",
        "recipientId": policy.principal_id,
        "recipientKeyEpochId": recipient_key_epoch_id,
        "recipientKeyFingerprint": policy.key_fingerprint,
    });
    let wrap = json!({
        "containerKeyEpochId": container_key_epoch_id,
        "recipientKind": "group",
        "recipientId": policy.principal_id,
        "recipientKeyEpochId": recipient_key_epoch_id,
        "recipientKeyFingerprint": policy.key_fingerprint,
        "kemCipherText": wrapped.kem_ciphertext_b64,
        "wrappedKey": wrapped.wrapped_key_b64,
        "wrapManifestHash": manifest_hash,
    });
    Ok((wrap, recipient_target))
}

/// Holds caller ML-KEM-1024 secret keys available for unwrapping container KEKs.
#[derive(Clone, Default)]
pub struct CallerUnwrapKeys {
    /// User ML-KEM-1024 secret keys indexed by 64-hex public key fingerprint.
    pub user_secret_keys_by_fingerprint: BTreeMap<String, Zeroizing<Vec<u8>>>,
    /// Group ML-KEM-1024 secret keys indexed by `recipientKeyEpochId`
    /// (`group:<id>:<keyEpoch>:<stateHash>`).
    pub group_secret_keys_by_epoch_id: BTreeMap<String, Zeroizing<Vec<u8>>>,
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

/// Walks `projection["containerKeks"]` root-to-leaf, unwrapping each level's
/// KEK from `known_keks`, parent KEK wraps, or caller user/group secret keys,
/// proving every recovered KEK matches `compute_container_kek_material_id`.
///
/// # Errors
/// Returns [`SyncError::ContainerKekTargetUnreachable`] if the target container's
/// KEK cannot be unwrapped by any held key or ancestor chain, or [`SyncError::Protocol`]
/// if the projection is malformed.
pub fn unwrap_container_kek_path_for_mutation(
    projection: &Value,
    caller_keys: &CallerUnwrapKeys,
    known_keks: &BTreeMap<String, Zeroizing<[u8; 32]>>,
) -> Result<BTreeMap<String, Zeroizing<[u8; 32]>>, SyncError> {
    let keks = projection
        .get("containerKeks")
        .and_then(Value::as_array)
        .filter(|arr| !arr.is_empty())
        .ok_or_else(|| {
            SyncError::Protocol("projection missing non-empty containerKeks".to_owned())
        })?;
    let mut unwrapped = known_keks.clone();
    let mut by_epoch_container: BTreeMap<String, String> = BTreeMap::new();

    for level in keks {
        let container_id = level
            .get("containerId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| SyncError::Protocol("KEK level missing containerId".to_owned()))?;
        let epoch_id = level
            .get("containerKeyEpochId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                SyncError::Protocol("KEK level missing containerKeyEpochId".to_owned())
            })?;
        let epoch_u64 = level
            .get("containerKeyEpoch")
            .and_then(Value::as_u64)
            .filter(|&e| e >= 1)
            .ok_or_else(|| {
                SyncError::Protocol("KEK level missing positive containerKeyEpoch".to_owned())
            })?;
        let key_epoch = u32::try_from(epoch_u64)
            .map_err(|_| SyncError::Protocol("containerKeyEpoch exceeds u32".to_owned()))?;
        let _ = by_epoch_container.insert(epoch_id.to_owned(), container_id.to_owned());

        if let Some(existing) = unwrapped.get(epoch_id) {
            if compute_container_kek_material_id(container_id, key_epoch, existing)? != epoch_id {
                return Err(SyncError::Crypto(format!(
                    "known KEK for {container_id} does not match {epoch_id}"
                )));
            }
            continue;
        }
        if let Some(recovered) = try_unwrap_level_wraps(
            level,
            container_id,
            key_epoch,
            epoch_id,
            caller_keys,
            &unwrapped,
            &by_epoch_container,
        )? {
            let _ = unwrapped.insert(epoch_id.to_owned(), recovered);
        }
    }

    let target = keks
        .last()
        .ok_or_else(|| SyncError::Protocol("projection containerKeks empty".to_owned()))?;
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

fn try_unwrap_level_wraps(
    level: &Value,
    container_id: &str,
    key_epoch: u32,
    expected_epoch_id: &str,
    caller_keys: &CallerUnwrapKeys,
    unwrapped: &BTreeMap<String, Zeroizing<[u8; 32]>>,
    by_epoch_container: &BTreeMap<String, String>,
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

/// Verifies that `author_user_id` holds at least `minimum_access` (`Write` or
/// `Admin`) on the verified container path in `projection`, matching
/// `assertContainerAuthorAccess` (`authorAccess.ts`) via `tearleads-core`.
///
/// # Errors
/// Returns [`SyncError::Keying`] (`ObjectMismatch`) on cross-org paths,
/// [`SyncError::ContainerAuthorAccess`] when access is insufficient, or
/// [`SyncError::Protocol`] if the projection is malformed.
pub fn assert_author_access_on_projection(
    projection: &Value,
    author_user_id: &str,
    author_organization_id: &str,
    minimum_access: ContainerAccessLevel,
    group_policies: &[GroupPrincipalPolicyRef],
) -> Result<(), SyncError> {
    let path = projection
        .get("path")
        .and_then(Value::as_array)
        .filter(|arr| !arr.is_empty())
        .ok_or_else(|| SyncError::Protocol("projection missing non-empty path".to_owned()))?;
    let mut member_by_group: BTreeMap<&str, bool> = BTreeMap::new();
    for pol in group_policies {
        let is_member = pol.member_user_ids.iter().any(|u| u == author_user_id);
        let _ = member_by_group.insert(pol.principal_id.as_str(), is_member);
    }

    let mut path_evidence = Vec::with_capacity(path.len());
    for bundle in path {
        let state = bundle
            .get("state")
            .ok_or_else(|| SyncError::Protocol("path bundle missing state".to_owned()))?;
        let mh = bundle
            .get("manifestHash")
            .and_then(Value::as_str)
            .ok_or_else(|| SyncError::Protocol("path bundle missing manifestHash".to_owned()))?;
        if state.get("organizationId").and_then(Value::as_str) != Some(author_organization_id) {
            return Err(SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::ObjectMismatch,
                "Container author organization differs from the verified path",
            )));
        }
        let principals: Vec<Value> = state
            .get("referencedPrincipalHeads")
            .and_then(Value::as_array)
            .map(|heads| {
                heads
                    .iter()
                    .filter_map(|h| {
                        let ptype = h.get("principalType")?.as_str()?;
                        let pid = h.get("principalId")?.as_str()?;
                        let is_mem = member_by_group.get(pid).copied().unwrap_or(false);
                        Some(json!([ptype, pid, is_mem]))
                    })
                    .collect()
            })
            .unwrap_or_default();
        path_evidence.push(json!({
            "manifestHash": mh,
            "state": state,
            "principals": principals,
        }));
    }

    let path_art = artifact_from_json(&Value::Array(path_evidence))?;
    let user_art = artifact_from_json(&Value::String(author_user_id.to_owned()))?;
    let res = read_artifacts(
        [(Some(&path_art), "path"), (Some(&user_art), "userId")],
        |[path_v, user_v]| {
            let parsed = ContainerPath::read(path_v)?;
            require_container_path_user_access(
                parsed.entries(),
                "container mutation",
                minimum_access,
                user_v,
                None,
            )
        },
    )?;
    match res {
        Ok(()) => Ok(()),
        Err(refusal)
            if matches!(
                refusal.kind,
                KeyingRefusalKind::Verification(KeyingVerificationCode::Unauthorized)
            ) =>
        {
            Err(SyncError::ContainerAuthorAccess(refusal.message))
        }
        Err(refusal) => Err(SyncError::Keying(refusal)),
    }
}

/// Collects all distinct historical `containerKeyEpochId` values named by
/// `containerManifestHistory` across `projection` for `target_container_id`,
/// excluding `current_epoch_id`.
#[must_use]
pub fn collect_signed_history_epoch_ids(
    projection: &Value,
    target_container_id: &str,
    current_epoch_id: &str,
) -> BTreeSet<String> {
    let mut ids = BTreeSet::new();
    if let Some(keks) = projection.get("containerKeks").and_then(Value::as_array) {
        for kek in keks {
            if let Some(hist) = kek
                .get("containerManifestHistory")
                .and_then(Value::as_array)
            {
                for bundle in hist {
                    let st = bundle.get("state");
                    if st
                        .and_then(|s| s.get("containerId"))
                        .and_then(Value::as_str)
                        == Some(target_container_id)
                        && let Some(ep_id) = st
                            .and_then(|s| s.get("containerKeyEpochId"))
                            .and_then(Value::as_str)
                        && ep_id != current_epoch_id
                    {
                        let _ = ids.insert(ep_id.to_owned());
                    }
                }
            }
        }
    }
    ids
}
