//! Key envelope wrapping, sealed keyring construction, and carried device-entry
//! helpers backing [`super::device_state_author::author_user_device_state`].

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, RngPort};
use tearleads_core::canonical::{StringSet, compare_canonical_strings};
use tearleads_core::envelope::dek::{DekRecipient, wrap_dek};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::keying::device::entry::UserDeviceEntry;
use tearleads_core::keying::device::keyring::SealedUserKeyring;
use tearleads_core::keying::read_artifact;
use zeroize::Zeroizing;

use super::device_keys::{
    open_user_device_descriptor, open_user_device_label, seal_user_device_descriptor,
    seal_user_device_label,
};
use super::device_state_author::{
    AuthorDeviceStateInput, AuthoredDeviceSpec, PreviousChainContext,
};
use crate::sync::crypto::{compute_user_encryption_key_fingerprint, seal_user_keyring};
use crate::sync::{SyncError, artifact_from_json, f64_to_u64, hex_lower};

pub(super) fn assert_previous_epoch_secrets(
    previous: Option<&PreviousChainContext<'_>>,
    secrets: &[[u8; 32]],
) -> Result<(), SyncError> {
    let Some(prev) = previous else {
        return Ok(());
    };
    for (idx, expected_fp) in prev.chain.key_epoch_fingerprints.iter().enumerate() {
        let Some(secret) = secrets.get(idx) else {
            return Err(SyncError::Crypto(format!(
                "missing secret for prior key epoch {}",
                idx + 1
            )));
        };
        if compute_user_encryption_key_fingerprint(secret)? != *expected_fp {
            return Err(SyncError::Crypto(format!(
                "key epoch {} secret disagrees with verified device chain",
                idx + 1
            )));
        }
    }
    Ok(())
}

pub(super) fn select_kept_devices<'a>(
    previous: Option<&'a PreviousChainContext<'a>>,
    remove_ids: &[&str],
) -> Result<Vec<&'a UserDeviceEntry>, SyncError> {
    let active: Vec<&UserDeviceEntry> = previous
        .map(|p| p.head_state.devices.iter().collect())
        .unwrap_or_default();
    let mut removed = tearleads_core::canonical::StringSet::new();
    for &id in remove_ids {
        if !removed.insert_str(id) || !active.iter().any(|d| d.device_id == id) {
            return Err(SyncError::protocol(
                "remove_device_ids must name distinct active devices in the chain head",
            ));
        }
    }
    Ok(active
        .into_iter()
        .filter(|d| !removed.contains(d.device_id.as_str()))
        .collect())
}

pub(super) fn build_key_envelopes<R: RngPort + ?Sized>(
    rng: &mut R,
    current_secret: &[u8; 32],
    previous: Option<&PreviousChainContext<'_>>,
    kept: &[&UserDeviceEntry],
    added: &[AuthoredDeviceSpec<'_>],
    root_recovery_pk: &[u8],
) -> Result<Value, SyncError> {
    let mut recipients: Vec<(Option<&str>, &[u8])> =
        Vec::with_capacity(kept.len() + added.len() + 1);
    for entry in kept {
        let pk = previous
            .and_then(|p| p.device_public_keys.get(&entry.device_id))
            .ok_or_else(|| {
                SyncError::Protocol(format!(
                    "missing encapsulation public key for active device {}",
                    entry.device_id
                ))
            })?;
        recipients.push((
            Some(entry.device_id.as_str()),
            pk.encapsulation_public_key.as_slice(),
        ));
    }
    for dev in added {
        recipients.push((Some(dev.device_id), dev.encapsulation_public_key));
    }
    tearleads_core::canonical::sort_stable_by(&mut recipients, |a, b| {
        compare_canonical_strings(a.0.unwrap_or(""), b.0.unwrap_or(""))
    });
    recipients.push((None, root_recovery_pk));

    let mut seeds = Vec::with_capacity(recipients.len());
    for _ in 0..recipients.len() {
        let mut seed = Zeroizing::new([0_u8; 32]);
        rng.fill_bytes(&mut *seed)?;
        seeds.push(seed);
    }
    let dek_recipients: Vec<DekRecipient<'_>> = recipients
        .iter()
        .zip(&seeds)
        .map(|((_, pk), seed)| DekRecipient {
            public_key: pk,
            encapsulation_seed: seed.as_slice(),
        })
        .collect();
    let wrapped = wrap_dek(current_secret, &dek_recipients)
        .map_err(|err| SyncError::Crypto(format!("failed to wrap user key envelopes: {err}")))?;
    let arr: Vec<Value> = recipients
        .iter()
        .zip(wrapped)
        .map(|((device_id, _), w)| {
            let (kind, dev_val) = match device_id {
                Some(id) => ("device", Value::String((*id).to_owned())),
                None => ("recovery", Value::Null),
            };
            crate::json_obj! {
                            "recipientKind": kind,
                            "deviceId": dev_val,
                            "recipientKeyFingerprint": w.key_fingerprint,
                            "kemCipherText": encode_canonical_base64(&w.kem_ciphertext),
                            "wrappedKey": encode_canonical_base64(&w.wrapped_key),
            }
        })
        .collect();
    Ok(Value::Array(arr))
}

pub(super) fn build_sealed_keyring<C: BulkCryptoPort + ?Sized, R: RngPort + ?Sized>(
    crypto: &C,
    rng: &mut R,
    user_id: &str,
    current_secret: &[u8; 32],
    all_secrets: &[[u8; 32]],
) -> Result<(Value, Option<String>), SyncError> {
    if all_secrets.len() <= 1 {
        return Ok((Value::Null, None));
    }
    let predecessors = all_secrets
        .get(..all_secrets.len() - 1)
        .ok_or_else(|| SyncError::crypto("invalid predecessor secret slice"))?;
    let wire = seal_user_keyring(crypto, rng, user_id, current_secret, predecessors)?;
    let json_val = crate::json_obj! {
            "version": wire.version,
            "sealingSuite": wire.sealing_suite,
            "userId": wire.user_id,
            "keyEpoch": wire.key_epoch,
            "userEncryptionKeyFingerprint": wire.user_encryption_key_fingerprint,
            "iv": wire.iv,
            "sealed": wire.sealed,
    };
    let art = artifact_from_json(&json_val)?;
    let hash_hex = read_artifact(Some(&art), "sealedUserKeyring", |v| {
        let kr = SealedUserKeyring::normalize(v)?;
        Ok::<_, tearleads_core::keying::KeyingRefusal>(hex_lower(&kr.hash()?))
    })??;
    Ok((json_val, Some(hash_hex)))
}

pub(super) fn build_kept_entries<C: BulkCryptoPort + ?Sized, R: RngPort + ?Sized>(
    crypto: &C,
    rng: &mut R,
    input: &AuthorDeviceStateInput<'_>,
    kept: &[&UserDeviceEntry],
    current_secret: &[u8; 32],
    target_epoch: u32,
) -> Result<Vec<UserDeviceEntry>, SyncError> {
    let kept_ids: StringSet =
        tearleads_core::canonical::StringSet::from_iter(kept.iter().map(|d| d.device_id.clone()));
    assert_updates_kept(input.update_device_labels, &kept_ids, "label")?;
    assert_updates_kept(input.update_device_descriptors, &kept_ids, "descriptor")?;
    let prev_epoch_secret = match input.previous.as_ref() {
        Some(prev) => {
            let prev_ep = u32::try_from(f64_to_u64(prev.head_state.key_epoch)?)
                .map_err(|_| SyncError::protocol("previous keyEpoch out of range"))?;
            if prev_ep == target_epoch {
                None
            } else {
                input
                    .key_epoch_secrets
                    .get(usize::try_from(prev_ep - 1).unwrap_or(usize::MAX))
            }
        }
        None => None,
    };
    let mut out = Vec::with_capacity(kept.len());
    for entry in kept {
        // A named device is sealed afresh under the current epoch (`None`
        // clears it); any other carries what the head holds.
        let encrypted_label = match input.update_device_labels.get(&entry.device_id) {
            Some(Some(label)) => Some(seal_user_device_label(
                crypto,
                rng,
                current_secret,
                input.user_id,
                &entry.device_id,
                label,
            )?),
            Some(None) => None,
            None => carry_label(
                crypto,
                rng,
                entry,
                prev_epoch_secret,
                current_secret,
                input.user_id,
            )?,
        };
        let encrypted_descriptor = match input.update_device_descriptors.get(&entry.device_id) {
            Some(Some(descriptor)) => Some(seal_user_device_descriptor(
                crypto,
                rng,
                current_secret,
                input.user_id,
                &entry.device_id,
                descriptor,
            )?),
            Some(None) => None,
            None => carry_descriptor(
                crypto,
                rng,
                entry,
                prev_epoch_secret,
                current_secret,
                input.user_id,
            )?,
        };
        out.push(UserDeviceEntry {
            device_id: entry.device_id.clone(),
            signing_key_fingerprint: entry.signing_key_fingerprint.clone(),
            encapsulation_key_fingerprint: entry.encapsulation_key_fingerprint.clone(),
            added_at: entry.added_at.clone(),
            encrypted_label,
            encrypted_descriptor,
        });
    }
    Ok(out)
}

/// Refuses an update for a device the state does not keep active (matching
/// `userDeviceStateAuthoring.ts:assertUpdatesKept`).
fn assert_updates_kept<V>(
    updates: &tearleads_core::canonical::StringMap<V>,
    kept_ids: &StringSet,
    field: &str,
) -> Result<(), SyncError> {
    if updates.keys().all(|id| kept_ids.contains(id)) {
        Ok(())
    } else {
        Err(SyncError::Protocol(format!(
            "device {field} update may target only a kept active device"
        )))
    }
}

fn carry_label<C: BulkCryptoPort + ?Sized, R: RngPort + ?Sized>(
    crypto: &C,
    rng: &mut R,
    entry: &UserDeviceEntry,
    prev_secret: Option<&[u8; 32]>,
    current_secret: &[u8; 32],
    user_id: &str,
) -> Result<Option<String>, SyncError> {
    let Some(sealed) = entry.encrypted_label.as_deref() else {
        return Ok(None);
    };
    let Some(old_secret) = prev_secret else {
        return Ok(Some(sealed.to_owned()));
    };
    // Any active peer device may write a label, so one that fails decryption is
    // dropped on epoch rotation rather than blocking removal of that peer
    // (matching `userDeviceStateAuthoring.ts:carrySealedField`).
    let Ok(label) = open_user_device_label(crypto, old_secret, user_id, &entry.device_id, sealed)
    else {
        return Ok(None);
    };
    seal_user_device_label(
        crypto,
        rng,
        current_secret,
        user_id,
        &entry.device_id,
        &label,
    )
    .map(Some)
}

fn carry_descriptor<C: BulkCryptoPort + ?Sized, R: RngPort + ?Sized>(
    crypto: &C,
    rng: &mut R,
    entry: &UserDeviceEntry,
    prev_secret: Option<&[u8; 32]>,
    current_secret: &[u8; 32],
    user_id: &str,
) -> Result<Option<String>, SyncError> {
    let Some(sealed) = entry.encrypted_descriptor.as_deref() else {
        return Ok(None);
    };
    let Some(old_secret) = prev_secret else {
        return Ok(Some(sealed.to_owned()));
    };
    // Any active peer device may write a descriptor, so one that fails
    // decryption is dropped on epoch rotation rather than blocking removal of
    // that peer (matching `userDeviceStateAuthoring.ts:carrySealedField`).
    let Ok(desc) =
        open_user_device_descriptor(crypto, old_secret, user_id, &entry.device_id, sealed)
    else {
        return Ok(None);
    };
    seal_user_device_descriptor(
        crypto,
        rng,
        current_secret,
        user_id,
        &entry.device_id,
        &desc,
    )
    .map(Some)
}

pub(super) fn build_added_entries<C: BulkCryptoPort + ?Sized, R: RngPort + ?Sized>(
    crypto: &C,
    rng: &mut R,
    input: &AuthorDeviceStateInput<'_>,
    current_secret: &[u8; 32],
) -> Result<Vec<UserDeviceEntry>, SyncError> {
    let mut out = Vec::with_capacity(input.add_devices.len());
    for dev in input.add_devices {
        let encrypted_label = match dev.label {
            Some(label) => Some(seal_user_device_label(
                crypto,
                rng,
                current_secret,
                input.user_id,
                dev.device_id,
                label,
            )?),
            None => None,
        };
        let encrypted_descriptor = match dev.descriptor {
            Some(desc) => Some(seal_user_device_descriptor(
                crypto,
                rng,
                current_secret,
                input.user_id,
                dev.device_id,
                desc,
            )?),
            None => None,
        };
        out.push(UserDeviceEntry {
            device_id: dev.device_id.to_owned(),
            signing_key_fingerprint: hex_lower(&sha256_bytes(dev.signing_public_key)),
            encapsulation_key_fingerprint: hex_lower(&sha256_bytes(dev.encapsulation_public_key)),
            added_at: input.signed_at.to_owned(),
            encrypted_label,
            encrypted_descriptor,
        });
    }
    Ok(out)
}
