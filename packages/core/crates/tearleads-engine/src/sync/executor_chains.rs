//! Verified user device-chain history tracking for
//! [`super::executor::DefaultSyncLaneExecutor`].
//!
//! Preserves every verified `(version -> stateHash)` head and each device's
//! `[added_version, removed_version)` activity window (matching
//! `@tearleads/crypto::resolveUserDeviceSigner`), so artifacts signed under an
//! earlier chain head (`device:<deviceId>:<earlierStateHash>`) remain verifiable
//! after later enrollments, key-epoch rotations, or device removals, while
//! pre-enrollment and post-removal citations are refused.

use std::collections::BTreeMap;

use tearleads_core::canonical::device_signer_name;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_core::keying::device::progress::{HeldSigningKey, UserDeviceChain};

use super::device_chain::SyncedUserDeviceChain;
use super::document_sync_types::WriterKeyIdentity;
use super::{SyncError, f64_to_u64, hex_lower};

struct SnapshotDevice {
    device_id: String,
    signing_key_fingerprint: String,
    signing_public_key: Vec<u8>,
    active: bool,
}

#[derive(Debug, Clone)]
struct TrackedChainDevice {
    device_id: String,
    signing_key_fingerprint: String,
    signing_public_key: Vec<u8>,
    added_version: u64,
    removed_version: Option<u64>,
}

/// Cumulative verified device-chain history for one user.
#[derive(Debug, Clone)]
pub(super) struct TrustedUserChainHistory {
    user_id: String,
    root_signing_key_fingerprint: String,
    root_signing_public_key: Vec<u8>,
    state_hashes_by_version: BTreeMap<u64, String>,
    devices: Vec<TrackedChainDevice>,
    head_version: u64,
}

impl TrustedUserChainHistory {
    pub(super) fn root_signer(&self) -> (&str, &[u8]) {
        (
            &self.root_signing_key_fingerprint,
            &self.root_signing_public_key,
        )
    }

    /// Resolves a cited `device:<device_id>:<state_hash>` signer against this
    /// verified chain history. Returns `(cited_version, removed_version, pk)`
    /// iff `state_hash` is a verified chain state, the device's fingerprint
    /// matches, and the device was active at `cited_version`.
    pub(super) fn resolve_device_citation(
        &self,
        device_id: &str,
        state_hash: &str,
        fingerprint: &str,
    ) -> Option<(u64, Option<u64>, &[u8])> {
        let (&cited_ver, _) = self
            .state_hashes_by_version
            .iter()
            .find(|(_, h)| h.as_str() == state_hash)?;
        let dev = self
            .devices
            .iter()
            .find(|d| d.device_id == device_id && d.signing_key_fingerprint == fingerprint)?;
        let active_at_ver =
            dev.added_version <= cited_ver && dev.removed_version.is_none_or(|r| cited_ver < r);
        active_at_ver.then_some((
            cited_ver,
            dev.removed_version,
            dev.signing_public_key.as_slice(),
        ))
    }
}

/// Applies a verified [`SyncedUserDeviceChain`] (either full from genesis or an
/// incremental advance from the previously registered head) and atomically
/// rebuilds `signers` for `synced.chain.user_id`.
pub(super) fn register_synced_chain_signers(
    histories: &mut BTreeMap<String, TrustedUserChainHistory>,
    signers: &mut BTreeMap<WriterKeyIdentity, Vec<u8>>,
    root_signing_public_key: &[u8],
    synced: &SyncedUserDeviceChain,
) -> Result<(), SyncError> {
    let chain = &synced.chain;
    let root_fp = verify_root_fingerprint(root_signing_public_key, chain)?;
    let head_version = f64_to_u64(chain.head_version)?;
    let advance_len = u64::try_from(synced.advance.state_hashes.len())
        .map_err(|_| SyncError::Protocol("device chain advance length exceeds u64".to_owned()))?;
    if advance_len > head_version {
        return Err(SyncError::Protocol(format!(
            "device chain advance length {advance_len} exceeds head version {head_version} for {}",
            chain.user_id
        )));
    }
    if let (Some(last_hash), Some(head_sh)) = (
        synced.advance.state_hashes.last(),
        chain.head_state_hash.as_deref(),
    ) && hex_lower(last_hash) != head_sh
    {
        return Err(SyncError::Protocol(format!(
            "device chain advance tail hash disagrees with head_state_hash for {}",
            chain.user_id
        )));
    }

    let start_version = head_version - advance_len;
    let prev = histories.get(&chain.user_id);
    let next_history = if start_version == 0 {
        build_history_from_genesis(
            prev,
            root_signing_public_key,
            &root_fp,
            head_version,
            synced,
        )?
    } else {
        extend_history_incrementally(prev, &root_fp, start_version, head_version, synced)?
    };
    validate_history_matches_chain(&next_history, chain)?;
    rebuild_user_signers_from_history(&next_history, signers);
    let _ = histories.insert(chain.user_id.clone(), next_history);
    Ok(())
}

/// Registers a standalone verified [`UserDeviceChain`] snapshot (without an
/// accompanying [`tearleads_core::keying::device::progress::ChainAdvance`]).
///
/// Checks monotonic version and same-version hash agreement, preserving earlier
/// verified `(version -> stateHash)` entries across advances. Because a standalone
/// snapshot omits intermediate link hashes, cross-version chain extension is only
/// proven by [`super::device_chain::sync_user_device_chain`] +
/// [`register_synced_chain_signers`] (preferred).
pub(super) fn register_chain_snapshot_signers(
    histories: &mut BTreeMap<String, TrustedUserChainHistory>,
    signers: &mut BTreeMap<WriterKeyIdentity, Vec<u8>>,
    root_signing_public_key: &[u8],
    chain: &UserDeviceChain,
) -> Result<(), SyncError> {
    let root_fp = verify_root_fingerprint(root_signing_public_key, chain)?;
    let head_version = f64_to_u64(chain.head_version)?;
    let verified_devices = verify_snapshot_devices(chain)?;

    let next_history = if let Some(prev) = histories.get(&chain.user_id) {
        if prev.root_signing_key_fingerprint != root_fp {
            return Err(SyncError::Crypto(format!(
                "device chain root key fingerprint changed for {}",
                chain.user_id
            )));
        }
        if head_version < prev.head_version {
            return Err(SyncError::Protocol(format!(
                "device chain snapshot rollback for {} (stored {}, candidate {head_version})",
                chain.user_id, prev.head_version
            )));
        }
        if head_version == prev.head_version
            && let (Some(prev_h), Some(next_h)) = (
                prev.state_hashes_by_version.get(&head_version),
                chain.head_state_hash.as_deref(),
            )
            && prev_h != next_h
        {
            return Err(SyncError::Protocol(format!(
                "device chain snapshot equivocation at version {head_version} for {}",
                chain.user_id
            )));
        }
        merge_snapshot_into_history(prev, head_version, chain, verified_devices)
    } else {
        let mut state_hashes_by_version = BTreeMap::new();
        if let Some(ref head_sh) = chain.head_state_hash {
            let _ = state_hashes_by_version.insert(head_version, head_sh.clone());
        }
        let devices = verified_devices
            .into_iter()
            .map(|dev| TrackedChainDevice {
                device_id: dev.device_id,
                signing_key_fingerprint: dev.signing_key_fingerprint,
                signing_public_key: dev.signing_public_key,
                added_version: head_version,
                removed_version: if dev.active { None } else { Some(head_version) },
            })
            .collect();
        TrustedUserChainHistory {
            user_id: chain.user_id.clone(),
            root_signing_key_fingerprint: root_fp,
            root_signing_public_key: root_signing_public_key.to_vec(),
            state_hashes_by_version,
            devices,
            head_version,
        }
    };

    rebuild_user_signers_from_history(&next_history, signers);
    let _ = histories.insert(chain.user_id.clone(), next_history);
    Ok(())
}

fn verify_root_fingerprint(
    root_signing_public_key: &[u8],
    chain: &UserDeviceChain,
) -> Result<String, SyncError> {
    let root_fp = hex_lower(&sha256_bytes(root_signing_public_key));
    if root_fp != chain.root_signing_key_fingerprint {
        return Err(SyncError::Crypto(format!(
            "root signing public key fingerprint disagrees with device chain for {}",
            chain.user_id
        )));
    }
    Ok(root_fp)
}

fn verify_snapshot_devices(chain: &UserDeviceChain) -> Result<Vec<SnapshotDevice>, SyncError> {
    let mut out = Vec::with_capacity(chain.devices.len());
    for dev in &chain.devices {
        if let HeldSigningKey::Bytes(ref pk) = dev.signing_public_key {
            let actual_fp = hex_lower(&sha256_bytes(pk));
            if actual_fp != dev.signing_key_fingerprint {
                return Err(SyncError::Crypto(format!(
                    "device {} signing public key disagrees with signed chain fingerprint",
                    dev.device_id
                )));
            }
            out.push(SnapshotDevice {
                device_id: dev.device_id.clone(),
                signing_key_fingerprint: dev.signing_key_fingerprint.clone(),
                signing_public_key: pk.clone(),
                active: dev.active,
            });
        }
    }
    Ok(out)
}

fn build_history_from_genesis(
    prev: Option<&TrustedUserChainHistory>,
    root_signing_public_key: &[u8],
    root_fp: &str,
    head_version: u64,
    synced: &SyncedUserDeviceChain,
) -> Result<TrustedUserChainHistory, SyncError> {
    let user_id = &synced.chain.user_id;
    let mut state_hashes_by_version = BTreeMap::new();
    for (idx, hash_bytes) in synced.advance.state_hashes.iter().enumerate() {
        let ver = u64::try_from(idx)
            .ok()
            .and_then(|n| n.checked_add(1))
            .ok_or_else(|| SyncError::Protocol("device chain version overflow".to_owned()))?;
        let _ = state_hashes_by_version.insert(ver, hex_lower(hash_bytes));
    }
    if let Some(prev_hist) = prev {
        if prev_hist.root_signing_key_fingerprint != root_fp {
            return Err(SyncError::Crypto(format!(
                "device chain root key fingerprint changed for {user_id}"
            )));
        }
        if head_version < prev_hist.head_version {
            return Err(SyncError::Protocol(format!(
                "device chain rollback for {user_id} (stored {}, candidate {head_version})",
                prev_hist.head_version
            )));
        }
        for (ver, prev_hash) in &prev_hist.state_hashes_by_version {
            if state_hashes_by_version.get(ver) != Some(prev_hash) {
                return Err(SyncError::Protocol(format!(
                    "device chain equivocation at version {ver} for {user_id}"
                )));
            }
        }
    }
    let mut devices = Vec::with_capacity(synced.advance.added_devices.len());
    for added in &synced.advance.added_devices {
        devices.push(decode_added_device(added)?);
    }
    Ok(TrustedUserChainHistory {
        user_id: user_id.clone(),
        root_signing_key_fingerprint: root_fp.to_owned(),
        root_signing_public_key: root_signing_public_key.to_vec(),
        state_hashes_by_version,
        devices,
        head_version,
    })
}

fn extend_history_incrementally(
    prev: Option<&TrustedUserChainHistory>,
    root_fp: &str,
    start_version: u64,
    head_version: u64,
    synced: &SyncedUserDeviceChain,
) -> Result<TrustedUserChainHistory, SyncError> {
    let user_id = &synced.chain.user_id;
    let Some(prev_hist) = prev else {
        return Err(SyncError::Protocol(format!(
            "cannot apply incremental device chain advance from version {start_version} for {user_id} without prior history; sync from genesis first"
        )));
    };
    if prev_hist.root_signing_key_fingerprint != root_fp {
        return Err(SyncError::Crypto(format!(
            "device chain root key fingerprint changed for {user_id}"
        )));
    }
    if prev_hist.head_version != start_version {
        return Err(SyncError::Protocol(format!(
            "incremental device chain advance starts at version {start_version} but stored history is at {} for {user_id}",
            prev_hist.head_version
        )));
    }
    let mut next = prev_hist.clone();
    for (idx, hash_bytes) in synced.advance.state_hashes.iter().enumerate() {
        let offset = u64::try_from(idx)
            .ok()
            .and_then(|n| n.checked_add(1))
            .and_then(|n| start_version.checked_add(n))
            .ok_or_else(|| SyncError::Protocol("device chain version overflow".to_owned()))?;
        let _ = next
            .state_hashes_by_version
            .insert(offset, hex_lower(hash_bytes));
    }
    for &(pos, rem_f64) in &synced.advance.removals {
        let rem_ver = f64_to_u64(rem_f64)?;
        let dev = next.devices.get_mut(pos).ok_or_else(|| {
            SyncError::Protocol(format!(
                "device chain removal index {pos} out of bounds for {user_id}"
            ))
        })?;
        if dev.removed_version.is_some() {
            return Err(SyncError::Protocol(format!(
                "device {} already removed in stored history for {user_id}",
                dev.device_id
            )));
        }
        dev.removed_version = Some(rem_ver);
    }
    for added in &synced.advance.added_devices {
        next.devices.push(decode_added_device(added)?);
    }
    next.head_version = head_version;
    Ok(next)
}

fn decode_added_device(
    added: &tearleads_core::keying::device::progress::AddedDevice,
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

fn validate_history_matches_chain(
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

fn merge_snapshot_into_history(
    prev: &TrustedUserChainHistory,
    head_version: u64,
    chain: &UserDeviceChain,
    verified_devices: Vec<SnapshotDevice>,
) -> TrustedUserChainHistory {
    let mut next = prev.clone();
    if let Some(ref head_sh) = chain.head_state_hash {
        let _ = next
            .state_hashes_by_version
            .insert(head_version, head_sh.clone());
    }
    for existing in &mut next.devices {
        if existing.removed_version.is_none()
            && !verified_devices.iter().any(|d| {
                d.active
                    && d.device_id == existing.device_id
                    && d.signing_key_fingerprint == existing.signing_key_fingerprint
            })
        {
            existing.removed_version = Some(head_version);
        }
    }
    for dev in verified_devices {
        if !next.devices.iter().any(|d| {
            d.device_id == dev.device_id && d.signing_key_fingerprint == dev.signing_key_fingerprint
        }) {
            next.devices.push(TrackedChainDevice {
                device_id: dev.device_id,
                signing_key_fingerprint: dev.signing_key_fingerprint,
                signing_public_key: dev.signing_public_key,
                added_version: head_version,
                removed_version: if dev.active { None } else { Some(head_version) },
            });
        }
    }
    next.head_version = head_version;
    next
}

fn rebuild_user_signers_from_history(
    history: &TrustedUserChainHistory,
    signers: &mut BTreeMap<WriterKeyIdentity, Vec<u8>>,
) {
    signers.retain(|id, _| id.writer_user_id != history.user_id);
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
        for (&ver, state_hash) in &history.state_hashes_by_version {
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
        if dev.removed_version.is_none() {
            let _ = signers.insert(
                WriterKeyIdentity::new(
                    &history.user_id,
                    &dev.device_id,
                    &dev.signing_key_fingerprint,
                ),
                dev.signing_public_key.clone(),
            );
        }
    }
}
