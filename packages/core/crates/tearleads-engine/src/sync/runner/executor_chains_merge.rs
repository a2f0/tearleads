//! Decodes devices of a chain, holds a history to its chain, and rebuilds its signers
//! for [`crate::sync::runner::executor_chains`].

use tearleads_core::canonical::device_signer_name;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_core::keying::device::progress::{AddedDevice, UserDeviceChain};

use crate::sync::documents::document_sync_types::WriterKeyIdentity;
use crate::sync::runner::executor_chains::{TrackedChainDevice, TrustedUserChainHistory};
use crate::sync::{SyncError, f64_to_u64, hex_lower};

pub(in crate::sync) fn decode_added_device(
    added: &AddedDevice,
) -> Result<TrackedChainDevice, SyncError> {
    let pk = decode_canonical_base64(&added.signing_public_key).ok_or_else(|| {
        SyncError::Crypto(format!(
            "device {} signing public key is not canonical base64",
            added.device_id
        ))
    })?;
    let actual_fp = hex_lower(&sha256_bytes(&pk));
    if actual_fp != added.signing_key_fingerprint {
        return Err(SyncError::Crypto(format!(
            "device {} signing public key disagrees with signed chain fingerprint",
            added.device_id
        )));
    }
    let added_version = f64_to_u64(added.added_version)?;
    let removed_version = added.removed_version.map(f64_to_u64).transpose()?;
    Ok(TrackedChainDevice {
        device_id: added.device_id.clone(),
        signing_key_fingerprint: added.signing_key_fingerprint.clone(),
        signing_public_key: pk,
        added_version,
        removed_version,
    })
}

pub(in crate::sync) fn validate_history_matches_chain(
    history: &TrustedUserChainHistory,
    chain: &UserDeviceChain,
) -> Result<(), SyncError> {
    if history.devices.len() != chain.devices.len() {
        return Err(SyncError::Protocol(format!(
            "device chain history length ({}) disagrees with verified chain ({}) for {}",
            history.devices.len(),
            chain.devices.len(),
            chain.user_id
        )));
    }
    for (tracked, dev) in history.devices.iter().zip(&chain.devices) {
        if tracked.device_id != dev.device_id
            || tracked.signing_key_fingerprint != dev.signing_key_fingerprint
            || tracked.removed_version.is_none() != dev.active
        {
            return Err(SyncError::Protocol(format!(
                "device chain history disagrees with verified device entry {} for {}",
                dev.device_id, chain.user_id
            )));
        }
    }
    Ok(())
}

pub(in crate::sync) fn rebuild_user_signers_from_history(
    history: &TrustedUserChainHistory,
    signers: &mut crate::sync::WriterKeyMap,
) {
    let prev = std::mem::take(signers);
    for (id, pk) in prev {
        if id.writer_user_id != history.user_id {
            let _ = signers.insert(id, pk);
        }
    }
    let root_device_id = format!("signing-key:{}", history.root_signing_key_fingerprint);
    let _ = signers.insert(
        WriterKeyIdentity::new(
            &history.user_id,
            &root_device_id,
            &history.root_signing_key_fingerprint,
        ),
        history.root_signing_public_key.clone(),
    );
    let _ = signers.insert(
        WriterKeyIdentity::new(
            &history.user_id,
            "root",
            &history.root_signing_key_fingerprint,
        ),
        history.root_signing_public_key.clone(),
    );
    for dev in &history.devices {
        for (ver, state_hash) in &history.state_hashes_by_version {
            let ver = *ver;
            let active_at_ver =
                dev.added_version <= ver && dev.removed_version.is_none_or(|rem| ver < rem);
            if active_at_ver
                && let Some(signer_name) = device_signer_name(&dev.device_id, state_hash)
            {
                let _ = signers.insert(
                    WriterKeyIdentity::new(
                        &history.user_id,
                        &signer_name,
                        &dev.signing_key_fingerprint,
                    ),
                    dev.signing_public_key.clone(),
                );
            }
        }
    }
}
