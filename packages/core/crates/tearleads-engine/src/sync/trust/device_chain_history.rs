//! In-memory verified device-chain history (`ChainHistory`) for staged
//! recipient admission and historical signer verification without mutating
//! durable SQLite pins or checkpoints before admission succeeds.

use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, TrustedUserIdentityPin, get_user_device_chain_checkpoint,
};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::device::head::{ChainHistory, HistoryDevice, HistoryKeyEpoch};
use tearleads_core::keying::device::progress::{ChainAdvance, UserDeviceChain};

use crate::sync::transport::http::SyncHttpClient;
use crate::sync::trust::auth::{
    ExpectedUserIdentityFingerprints, verify_user_identity_response_unpinned,
    verify_user_identity_response_with_pop,
};
use crate::sync::trust::device_chain::{
    SyncUserDeviceChainParams, apply_advance_to_chain, fetch_device_chain_pages,
    verify_chain_extends_checkpoint, verify_chain_links,
};
use crate::sync::trust::parse::auth_parse::UserIdentityResponseWire;
use crate::sync::trust::parse::device_chain_parse::DeviceChainLinksWire;
use crate::sync::trust::transparency_gate::{
    RootIdentityTransparencyCheck, TransparencyResponseWire, advance_concurrent_pin_retry,
    capture_global_transparency_request_with_tape, enforce_root_identity_transparency_with_tape,
};
use crate::sync::{SyncError, f64_to_u64, hex_lower, validate_path_segment};
use crate::transparency::TransparencyEnforcementOutcome;

/// Staged verified user device chain together with its full genesis-to-head
/// [`ChainHistory`] and [`ChainAdvance`].
#[derive(Debug, Clone)]
pub struct StagedVerifiedDeviceChain {
    /// Verified user device chain at head.
    pub chain: UserDeviceChain,
    /// Full genesis-to-head history for signer and key-epoch reference checks.
    pub history: ChainHistory,
    /// Verified genesis-to-head advance (carries `head`, `added_devices`, `opened_key_epochs`).
    pub advance: ChainAdvance,
}

/// Builds a [`ChainHistory`] from a verified genesis-to-head `(chain, advance)`.
///
/// # Errors
/// Returns [`SyncError`] if the advance does not cover `1..=chain.head_version`.
pub fn chain_history_from_genesis(
    chain: &UserDeviceChain,
    advance: &ChainAdvance,
) -> Result<ChainHistory, SyncError> {
    let head_version = f64_to_u64(chain.head_version)?;
    let advance_len = u64::try_from(advance.state_hashes.len())
        .map_err(|_| SyncError::protocol("device chain advance length exceeds u64"))?;
    if advance_len != head_version {
        return Err(SyncError::Protocol(format!(
            "genesis device chain advance length {advance_len} != head version {head_version} for {}",
            chain.user_id
        )));
    }
    let state_hashes: Vec<String> = advance.state_hashes.iter().map(|h| hex_lower(h)).collect();
    let devices: Vec<HistoryDevice> = advance
        .added_devices
        .iter()
        .map(|d| HistoryDevice {
            device_id: d.device_id.clone(),
            signing_key_fingerprint: d.signing_key_fingerprint.clone(),
            added_version: d.added_version,
            removed_version: d.removed_version,
        })
        .collect();
    let key_epochs: Vec<HistoryKeyEpoch> = advance
        .opened_key_epochs
        .iter()
        .map(|e| HistoryKeyEpoch {
            key_epoch: e.key_epoch,
            user_encryption_key_fingerprint: e.user_encryption_key_fingerprint.clone(),
            opened_version: e.opened_version,
        })
        .collect();
    Ok(ChainHistory {
        user_id: chain.user_id.clone(),
        head_version: chain.head_version,
        head_key_epoch: chain.head_key_epoch,
        head_user_encryption_key_fingerprint: chain.head_user_encryption_key_fingerprint.clone(),
        state_hashes,
        devices,
        key_epochs,
    })
}

/// Fetches and validates `GET /auth/user-identity/{userId}` without writing
/// `trusted_user_identity_pins`. Enforces transparency inclusion, consistency,
/// witness freshness, and monotonic log pins when `client` has a configured
/// trust manifest. Returns `Ok(None)` on HTTP 404.
///
/// # Errors
/// Returns [`SyncError`] on non-404 HTTP error, cryptographic validation
/// failure, or transparency proof refusal/violation/freshness expiry.
pub fn fetch_user_identity_unpinned<S, H, K>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    user_id: &str,
    provenance: IdentityPinProvenance,
    now_iso: &str,
    expected: ExpectedUserIdentityFingerprints<'_>,
) -> Result<Option<TrustedUserIdentityPin>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    validate_path_segment(user_id, "userId")?;
    let path = format!("/auth/user-identity/{user_id}");
    let Some(manifest) = client.transparency_manifest().cloned() else {
        let resp = match client.get_json(&path, true) {
            Ok(val) => val,
            Err(SyncError::HttpStatus(http)) if http.status == 404 => return Ok(None),
            Err(err) => return Err(err),
        };
        let pin = verify_user_identity_response_unpinned(
            client.api_origin(),
            user_id,
            UserIdentityResponseWire::from_wire(&resp),
            provenance,
            now_iso,
            expected,
        )?;
        return Ok(Some(pin));
    };
    let mut retries = 0u8;
    loop {
        let mut tape = client.http_mut().take_transparency_tape();
        let captured_res =
            capture_global_transparency_request_with_tape(storage, &manifest, &path, tape.as_mut());
        if let Some(t) = tape {
            client.http_mut().restore_transparency_tape(t);
        }
        let (captured, header) = captured_res?;
        let resp = match client.get_json_with_headers(&path, true, &[header]) {
            Ok(val) => val,
            Err(SyncError::HttpStatus(http)) if http.status == 404 => return Ok(None),
            Err(err) => return Err(err),
        };
        let (pin, verified_pop) = verify_user_identity_response_with_pop(
            client.api_origin(),
            user_id,
            UserIdentityResponseWire::from_wire(&resp),
            provenance,
            now_iso,
            expected,
        )?;
        let answer_now_iso = client.answered_now_iso(now_iso);
        let mut tape = client.http_mut().take_transparency_tape();
        let check = RootIdentityTransparencyCheck {
            manifest: &manifest,
            api_origin: client.api_origin(),
            organization_id: None,
            now_iso: answer_now_iso.as_ref(),
            verified_pop: &verified_pop,
        };
        let outcome_res = enforce_root_identity_transparency_with_tape(
            storage,
            &captured,
            tape.as_mut(),
            &check,
            TransparencyResponseWire::from_response(&resp),
            |_tx| Ok(()),
        );
        if let Some(t) = tape {
            client.http_mut().restore_transparency_tape(t);
        }
        match outcome_res? {
            TransparencyEnforcementOutcome::Committed { .. } => return Ok(Some(pin)),
            TransparencyEnforcementOutcome::ConcurrentPinAdvance { moved_log_ids } => {
                advance_concurrent_pin_retry("auth.user_identity", &mut retries, &moved_log_ids)?;
            }
        }
    }
}

/// Fetches and cryptographically verifies a user's device chain from genesis
/// against `(root_signing_public_key, root_recovery_public_key)` WITHOUT
/// persisting `user_device_chain_checkpoints`. Still checks any existing durable
/// checkpoint for rollback/equivocation. Returns `Ok(None)` when the server has
/// no device chain (`404` or empty `links`).
///
/// # Errors
/// Returns [`SyncError`] on non-404 HTTP failure, invalid signatures/links,
/// server head disagreement, or rollback/equivocation against a stored checkpoint.
pub fn fetch_and_verify_staged_device_chain_history<S, H, K>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    user_id: &str,
    root_signing_public_key: &[u8],
    root_recovery_public_key: &[u8],
    now_iso: &str,
) -> Result<Option<StagedVerifiedDeviceChain>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    validate_path_segment(user_id, "userId")?;
    let root_signing_fp = hex_lower(&sha256_bytes(root_signing_public_key));
    let root_recovery_fp = hex_lower(&sha256_bytes(root_recovery_public_key));
    let stored_cp = get_user_device_chain_checkpoint(
        storage,
        client.api_origin(),
        user_id,
        &root_signing_fp,
        &root_recovery_fp,
    )?;
    let pages = match fetch_device_chain_pages(storage, client, user_id, 0) {
        Ok(p) => p,
        Err(SyncError::HttpStatus(http)) if http.status == 404 => {
            if stored_cp.is_some() {
                return Err(SyncError::Protocol(format!(
                    "device chain for {user_id} disappeared (404) despite stored checkpoint"
                )));
            }
            return Ok(None);
        }
        Err(err) => return Err(err),
    };
    if pages.links.is_empty() {
        if stored_cp.is_some() {
            return Err(SyncError::Protocol(format!(
                "device chain for {user_id} returned empty links despite stored checkpoint"
            )));
        }
        return Ok(None);
    }
    let params = SyncUserDeviceChainParams {
        user_id,
        root_signing_public_key,
        root_recovery_public_key,
        starting_chain: None,
        now_iso,
    };
    let advance = verify_chain_links(&params, DeviceChainLinksWire::from_wire(&pages.links))?;
    let chain =
        apply_advance_to_chain(None, user_id, &root_signing_fp, &root_recovery_fp, &advance)?;
    let head_ver_i64 = i64::try_from(f64_to_u64(chain.head_version)?)
        .map_err(|_| SyncError::protocol("device chain head version out of i64 range"))?;
    let head_hash = chain
        .head_state_hash
        .as_deref()
        .ok_or_else(|| SyncError::protocol("verified device chain missing head state hash"))?;
    if let Some(srv_ver) = pages.server_head_version
        && i64::try_from(srv_ver).ok() != Some(head_ver_i64)
    {
        return Err(SyncError::Protocol(format!(
            "device-states server head version {srv_ver} disagreed with verified version {head_ver_i64}"
        )));
    }
    if let Some(srv_hash) = pages.server_head_hash.as_deref()
        && srv_hash != head_hash
    {
        return Err(SyncError::protocol(
            "device-states server head stateHash disagreed with verified head hash",
        ));
    }
    if let Some(cp) = &stored_cp {
        verify_chain_extends_checkpoint(
            client.api_origin(),
            user_id,
            cp,
            0,
            None,
            head_ver_i64,
            &advance.state_hashes,
        )?;
    }
    let history = chain_history_from_genesis(&chain, &advance)?;
    Ok(Some(StagedVerifiedDeviceChain {
        chain,
        history,
        advance,
    }))
}
