//! Verified user device-chain history tracking for
//! [`crate::sync::runner::executor::DefaultSyncLaneExecutor`].
//!
//! Preserves every verified `(version -> stateHash)` head and each device's
//! `[added_version, removed_version)` activity window (matching
//! `@tearleads/crypto::resolveUserDeviceSigner`), so artifacts signed under an
//! earlier chain head (`device:<deviceId>:<earlierStateHash>`) remain verifiable
//! after later enrollments, key-epoch rotations, or device removals, while
//! pre-enrollment and post-removal citations are refused.

use tearleads_core::canonical::StringMap;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::device::progress::{HeldSigningKey, UserDeviceChain};

use crate::sync::mutations::author::UserEncryptionTarget;
use crate::sync::runner::executor_chains_merge::{
    decode_added_device, merge_snapshot_into_history, rebuild_user_signers_from_history,
    validate_history_matches_chain,
};
use crate::sync::trust::device_chain::SyncedUserDeviceChain;
use crate::sync::{SyncError, WriterKeyMap, f64_to_u64, hex_lower};

pub(in crate::sync) struct SnapshotDevice {
    pub(in crate::sync) device_id: String,
    pub(in crate::sync) signing_key_fingerprint: String,
    pub(in crate::sync) signing_public_key: Vec<u8>,
    pub(in crate::sync) active: bool,
}

#[derive(Debug, Clone)]
pub(in crate::sync) struct TrackedChainDevice {
    pub(in crate::sync) device_id: String,
    pub(in crate::sync) signing_key_fingerprint: String,
    pub(in crate::sync) signing_public_key: Vec<u8>,
    pub(in crate::sync) added_version: u64,
    pub(in crate::sync) removed_version: Option<u64>,
}

/// Cumulative verified device-chain history for one user.
#[derive(Debug, Clone)]
pub struct TrustedUserChainHistory {
    pub(in crate::sync) user_id: String,
    pub(in crate::sync) root_signing_key_fingerprint: String,
    pub(in crate::sync) root_signing_public_key: Vec<u8>,
    pub(in crate::sync) state_hashes_by_version: Vec<(u64, String)>,
    pub(in crate::sync) devices: Vec<TrackedChainDevice>,
    pub(in crate::sync) head_version: u64,
}

fn get_version_hash(entries: &[(u64, String)], ver: u64) -> Option<&str> {
    entries
        .iter()
        .find(|(v, _)| *v == ver)
        .map(|(_, h)| h.as_str())
}

pub(in crate::sync) fn put_version_hash(entries: &mut Vec<(u64, String)>, ver: u64, hash: String) {
    if let Some((_, slot)) = entries.iter_mut().find(|(v, _)| *v == ver) {
        *slot = hash;
    } else {
        entries.push((ver, hash));
    }
}

impl TrustedUserChainHistory {
    /// Returns the highest verified device-chain head version recorded in this history.
    #[must_use]
    pub const fn head_version(&self) -> u64 {
        self.head_version
    }

    /// Returns this user's pinned root ML-DSA-87 `(fingerprint, public_key)`.
    #[must_use]
    pub fn root_signer(&self) -> (&str, &[u8]) {
        (
            &self.root_signing_key_fingerprint,
            &self.root_signing_public_key,
        )
    }

    /// Returns `true` iff `state_hash` is a verified chain head hash in this history.
    #[must_use]
    pub fn has_state_hash(&self, state_hash: &str) -> bool {
        self.state_hashes_by_version
            .iter()
            .any(|(_, h)| h.as_str() == state_hash)
    }

    /// Returns every verified `(version, state_hash)` pair recorded in this history.
    pub(in crate::sync) fn versioned_state_hashes(&self) -> &[(u64, String)] {
        &self.state_hashes_by_version
    }

    /// Resolves a cited `device:<device_id>:<state_hash>` signer against this
    /// verified chain history. Returns `(cited_version, removed_version, pk)`
    /// iff `state_hash` is a verified chain state, the device's fingerprint
    /// matches, and the device was active at `cited_version`.
    pub(in crate::sync) fn resolve_device_citation(
        &self,
        device_id: &str,
        state_hash: &str,
        fingerprint: &str,
    ) -> Option<(u64, Option<u64>, &[u8])> {
        let &(cited_ver, _) = self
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

/// Seeds a locally verified 1-state [`TrustedUserChainHistory`] for the
/// authenticated caller's own enrolled device from SQLite `user_device_enrollments`
/// and `trusted_user_identities`, ONLY when no fuller synced history is already
/// present for `user_id`.
pub(in crate::sync) fn register_local_self_enrolled_device_chain(
    histories: &mut StringMap<TrustedUserChainHistory>,
    user_id: &str,
    root_signing_public_key: &[u8],
    device_id: &str,
    chain_version: u64,
    chain_state_hash: &str,
    device_signing_public_key: &[u8],
) {
    if histories.contains_key(user_id) || chain_version == 0 || chain_state_hash.is_empty() {
        return;
    }
    let root_fp = hex_lower(&sha256_bytes(root_signing_public_key));
    let dev_fp = hex_lower(&sha256_bytes(device_signing_public_key));
    let state_hashes_by_version = vec![(chain_version, chain_state_hash.to_owned())];
    let _ = histories.insert(
        user_id.to_owned(),
        TrustedUserChainHistory {
            user_id: user_id.to_owned(),
            root_signing_key_fingerprint: root_fp,
            root_signing_public_key: root_signing_public_key.to_vec(),
            state_hashes_by_version,
            devices: vec![TrackedChainDevice {
                device_id: device_id.to_owned(),
                signing_key_fingerprint: dev_fp,
                signing_public_key: device_signing_public_key.to_vec(),
                added_version: 1,
                removed_version: None,
            }],
            head_version: chain_version,
        },
    );
}

/// Applies a verified [`SyncedUserDeviceChain`] (either full from genesis or an
/// incremental advance from the previously registered head) and atomically
/// rebuilds `signers` for `synced.chain.user_id`.
///
/// # Errors
/// Returns [`SyncError::Crypto`] or [`SyncError::Protocol`] if any public key
/// disagrees with its signed chain fingerprint or the chain rolls back,
/// equivocates, or disagrees with its advance metadata.
pub(crate) fn register_synced_chain_signers(
    histories: &mut StringMap<TrustedUserChainHistory>,
    signers: &mut crate::sync::WriterKeyMap,
    root_signing_public_key: &[u8],
    synced: &SyncedUserDeviceChain,
) -> Result<(), SyncError> {
    let chain = &synced.chain;
    let root_fp = verify_root_fingerprint(root_signing_public_key, chain)?;
    let head_version = f64_to_u64(chain.head_version)?;
    let advance_len = u64::try_from(synced.advance.state_hashes.len())
        .map_err(|_| SyncError::protocol("device chain advance length exceeds u64"))?;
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
/// proven by [`crate::sync::trust::device_chain::sync_user_device_chain`] +
/// [`register_synced_chain_signers`] (preferred).
pub(in crate::sync) fn register_chain_snapshot_signers(
    histories: &mut StringMap<TrustedUserChainHistory>,
    signers: &mut crate::sync::WriterKeyMap,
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
                get_version_hash(&prev.state_hashes_by_version, head_version),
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
        let mut state_hashes_by_version = Vec::new();
        if let Some(ref head_sh) = chain.head_state_hash {
            put_version_hash(&mut state_hashes_by_version, head_version, head_sh.clone());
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
    let mut state_hashes_by_version = Vec::with_capacity(synced.advance.state_hashes.len());
    for (idx, hash_bytes) in synced.advance.state_hashes.iter().enumerate() {
        let ver = u64::try_from(idx)
            .ok()
            .and_then(|n| n.checked_add(1))
            .ok_or_else(|| SyncError::protocol("device chain version overflow"))?;
        put_version_hash(&mut state_hashes_by_version, ver, hex_lower(hash_bytes));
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
            if get_version_hash(&state_hashes_by_version, *ver) != Some(prev_hash.as_str()) {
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
            .ok_or_else(|| SyncError::protocol("device chain version overflow"))?;
        put_version_hash(
            &mut next.state_hashes_by_version,
            offset,
            hex_lower(hash_bytes),
        );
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

/// Mutable trust maps updated by [`carry_over_user_trust_maps`].
pub(in crate::sync) struct UserTrustMapsMut<'a> {
    pub(in crate::sync) histories: &'a mut StringMap<TrustedUserChainHistory>,
    pub(in crate::sync) chains: &'a mut StringMap<UserDeviceChain>,
    pub(in crate::sync) targets: &'a mut StringMap<UserEncryptionTarget>,
    pub(in crate::sync) signers: &'a mut WriterKeyMap,
}

/// Read-only source trust maps copied from by [`carry_over_user_trust_maps`].
#[derive(Clone, Copy)]
pub(in crate::sync) struct UserTrustMapsRef<'a> {
    pub(in crate::sync) histories: &'a StringMap<TrustedUserChainHistory>,
    pub(in crate::sync) chains: &'a StringMap<UserDeviceChain>,
    pub(in crate::sync) targets: &'a StringMap<UserEncryptionTarget>,
    pub(in crate::sync) signers: &'a WriterKeyMap,
}

/// Carries over verified chains, targets, and signer keys from `prev` into
/// `cur`, optionally skipping users already present in `skip_users`.
#[inline(never)]
pub(in crate::sync) fn carry_over_user_trust_maps(
    cur: &mut UserTrustMapsMut<'_>,
    prev: UserTrustMapsRef<'_>,
    skip_users: Option<&StringMap<TrustedUserChainHistory>>,
) {
    let skipped = |uid: &str| skip_users.is_some_and(|m| m.contains_key(uid));
    for (uid, hist) in prev.histories {
        if skipped(uid) {
            continue;
        }
        let cur_h = cur.histories.get(uid);
        if let Some(prev_chain) = prev.chains.get(uid) {
            if cur_h.is_some_and(|c| c.head_version() > hist.head_version()) {
                continue;
            }
            let _ = cur.histories.insert(uid.clone(), hist.clone());
            let _ = cur.chains.insert(uid.clone(), prev_chain.clone());
            if let Some(key) = prev.targets.get(uid)
                && cur
                    .targets
                    .get(uid)
                    .is_none_or(|o| o.user_key_epoch < key.user_key_epoch)
            {
                let _ = cur.targets.insert(uid.clone(), key.clone());
            }
        } else if cur_h.is_none() {
            let _ = cur.histories.insert(uid.clone(), hist.clone());
        }
    }
    for (id, pk) in prev.signers {
        if !skipped(&id.writer_user_id) && !cur.signers.contains_key(id) {
            let _ = cur.signers.insert(id.clone(), pk.clone());
        }
    }
}
