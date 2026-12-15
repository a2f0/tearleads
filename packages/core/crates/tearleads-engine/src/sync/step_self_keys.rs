//! Mid-session own-device chain and key-epoch refresh sub-machine
//! (`SelfKeyEpochRefreshStep`), allowing a surviving enrolled device to recover
//! newer user key epochs (`GET /auth/device-states/{self}` +
//! `GET /auth/device-state/keys`) when another device removed a device and
//! rotated personal-org or shared-group keys.

use std::fmt;

use serde_json::Value;
use tearleads_client::ports::{HttpMethod, HttpRequest, HttpResponse, PortError};
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, UserDeviceEnrollment, get_user_device_enrollment,
    save_user_device_enrollment,
};
use tearleads_client::repos::identity_pins::get_trusted_user_identity_pin;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_core::keying::device::progress::UserDeviceChain;
use tearleads_core::keying::device::state::UserDeviceState;
use tearleads_core::pqc::{ML_DSA87_PUBLIC_KEY_BYTES, ML_KEM1024_PUBLIC_KEY_BYTES};
use zeroize::Zeroizing;

use crate::auth::device_enrollment::{
    decode_enrollment_keys, decode_key_epoch_secrets, encode_key_epoch_secrets,
};

use super::crypto::derive_user_encryption_key_pair;
use super::device_chain::{
    FetchedDeviceChainPages, MAX_DEVICE_CHAIN_PAGES, PreparedDeviceChainSync,
    SyncUserDeviceChainParams, device_chain_page_path, finalize_device_chain_sync,
    open_user_device_keys_response, parse_device_chain_page, prepare_device_chain_sync,
};
use super::executor::DefaultSyncLaneExecutor;
use super::mutations::UserEncryptionTarget;
use super::step_http::{
    StepPorts, StepRuntimeDeps, SyncStepProgress, decode_step_json_response,
    require_incoming_response,
};
use super::{SyncError, f64_to_u64, hex_lower};

struct SelfChainFetchState {
    user_id: String,
    enrollment: UserDeviceEnrollment,
    device_id: String,
    device_enc_sk: Zeroizing<Vec<u8>>,
    root_signing_pk: Vec<u8>,
    root_recovery_pk: Vec<u8>,
    prep: PreparedDeviceChainSync,
    after_version: u64,
    page_count: usize,
    links: Vec<Value>,
    server_head_version: Option<u64>,
    server_head_hash: Option<String>,
}

struct AwaitSelfKeysState {
    user_id: String,
    enrollment: UserDeviceEnrollment,
    device_enc_sk: Zeroizing<Vec<u8>>,
    verified_chain: UserDeviceChain,
    verified_head_state: UserDeviceState,
    chain_version: i64,
    chain_state_hash: String,
}

enum SelfKeyRefreshPhase {
    Init,
    AwaitChainPage(Box<SelfChainFetchState>),
    AwaitKeys(Box<AwaitSelfKeysState>),
    Done,
}

/// Resumable step sub-machine refreshing the authenticated user's own device
/// chain and recovering any newer user key epochs wrapped for this enrolled
/// device.
pub(super) struct SelfKeyEpochRefreshStep {
    phase: SelfKeyRefreshPhase,
}

impl fmt::Debug for SelfKeyEpochRefreshStep {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SelfKeyEpochRefreshStep")
            .finish_non_exhaustive()
    }
}

/// Installs recovered `1..=head_epoch` user key epoch secrets into `exec`'s
/// `caller_keys` and updates `user_targets[user_id]` to the latest epoch.
/// Returns `true` if at least one new user ML-KEM secret key was added.
///
/// # Errors
/// Returns [`SyncError`] if deriving any ML-KEM-1024 keypair fails.
pub fn install_user_key_epochs_into_executor(
    exec: &mut DefaultSyncLaneExecutor,
    user_id: &str,
    head_state_hash: &str,
    ordered_secrets: &[[u8; 32]],
) -> Result<bool, SyncError> {
    let mut added_any = false;
    let mut latest: Option<(u32, Vec<u8>, String)> = None;
    for (idx, secret) in ordered_secrets.iter().enumerate() {
        let pair = derive_user_encryption_key_pair(secret)?;
        let fp = hex_lower(&sha256_bytes(&pair.public_key));
        if !exec
            .caller_keys()
            .user_secret_keys_by_fingerprint
            .contains_key(&fp)
        {
            let _ = exec
                .caller_keys_mut()
                .user_secret_keys_by_fingerprint
                .insert(fp.clone(), pair.secret_key);
            added_any = true;
        }
        if let Ok(epoch) = u32::try_from(idx + 1) {
            latest = Some((epoch, pair.public_key, fp));
        }
    }
    if let Some((epoch, public_key, key_fingerprint)) = latest
        && !head_state_hash.is_empty()
    {
        exec.register_user_target(UserEncryptionTarget {
            user_id: user_id.to_owned(),
            user_device_state_hash: head_state_hash.to_owned(),
            user_key_epoch: epoch,
            public_key,
            key_fingerprint,
        });
    }
    Ok(added_any)
}

impl SelfKeyEpochRefreshStep {
    #[must_use]
    pub(super) const fn new() -> Self {
        Self {
            phase: SelfKeyRefreshPhase::Init,
        }
    }

    #[inline(never)]
    pub(super) fn step<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<SyncStepProgress<bool>, SyncError> {
        match std::mem::replace(&mut self.phase, SelfKeyRefreshPhase::Done) {
            SelfKeyRefreshPhase::Init => Ok(self
                .begin_chain_fetch(deps)?
                .map_or(SyncStepProgress::Done(false), SyncStepProgress::NeedHttp)),
            SelfKeyRefreshPhase::AwaitChainPage(state) => {
                let raw = require_incoming_response(incoming.take(), "self_key_refresh_chain")?;
                Ok(self
                    .handle_chain_page(deps, state, raw)?
                    .map_or(SyncStepProgress::Done(false), SyncStepProgress::NeedHttp))
            }
            SelfKeyRefreshPhase::AwaitKeys(state) => {
                let raw = require_incoming_response(incoming.take(), "self_key_refresh_keys")?;
                Ok(SyncStepProgress::Done(Self::handle_keys_response(
                    deps, *state, raw,
                )?))
            }
            SelfKeyRefreshPhase::Done => Ok(SyncStepProgress::Done(false)),
        }
    }

    fn begin_chain_fetch<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
    ) -> Result<Option<HttpRequest>, SyncError> {
        let user_id = deps.exec.author().signer_user_id.clone();
        let Some(enrollment) =
            get_user_device_enrollment(deps.storage, deps.env.api_origin, &user_id)?
        else {
            return Ok(None);
        };
        if enrollment.status != DeviceEnrollmentStatus::Enrolled {
            return Ok(None);
        }
        let Some(pin) = get_trusted_user_identity_pin(deps.storage, deps.env.api_origin, &user_id)?
        else {
            return Ok(None);
        };
        let (Some(root_sig), Some(root_rec)) = (
            decode_canonical_base64(&pin.signing_public_key),
            decode_canonical_base64(&pin.encapsulation_public_key),
        ) else {
            return Ok(None);
        };
        if root_sig.len() != ML_DSA87_PUBLIC_KEY_BYTES
            || root_rec.len() != ML_KEM1024_PUBLIC_KEY_BYTES
        {
            return Ok(None);
        }
        let keys = decode_enrollment_keys(&enrollment)?;
        let prep = prepare_device_chain_sync(
            deps.storage,
            deps.env.api_origin,
            &user_id,
            &root_sig,
            &root_rec,
            None,
        )?;
        let path = device_chain_page_path(&user_id, 0);
        let req = deps
            .env
            .build_json_request(HttpMethod::Get, &path, None, true)?;
        self.phase = SelfKeyRefreshPhase::AwaitChainPage(Box::new(SelfChainFetchState {
            user_id,
            enrollment,
            device_id: keys.device_id,
            device_enc_sk: keys.encapsulation_secret_key,
            root_signing_pk: root_sig,
            root_recovery_pk: root_rec,
            prep,
            after_version: 0,
            page_count: 0,
            links: Vec::new(),
            server_head_version: None,
            server_head_hash: None,
        }));
        Ok(Some(req))
    }

    fn handle_chain_page<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut state: Box<SelfChainFetchState>,
        raw: Result<HttpResponse, PortError>,
    ) -> Result<Option<HttpRequest>, SyncError> {
        let resp = match decode_step_json_response(raw) {
            Ok(val) => val,
            Err(SyncError::HttpStatus { status: 404, .. }) if state.page_count == 0 => {
                return Ok(None);
            }
            Err(err) => return Err(err),
        };
        let (next_ver, srv_ver, srv_hash, done) =
            parse_device_chain_page(&resp, state.after_version, &mut state.links)?;
        state.after_version = next_ver;
        state.server_head_version = srv_ver;
        state.server_head_hash = srv_hash;
        state.page_count = state.page_count.saturating_add(1);
        if !done {
            if state.page_count >= MAX_DEVICE_CHAIN_PAGES {
                return Err(SyncError::Protocol(format!(
                    "device-states pagination exceeded maximum {MAX_DEVICE_CHAIN_PAGES} pages before reaching chain head"
                )));
            }
            let path = device_chain_page_path(&state.user_id, state.after_version);
            let req = deps
                .env
                .build_json_request(HttpMethod::Get, &path, None, true)?;
            self.phase = SelfKeyRefreshPhase::AwaitChainPage(state);
            return Ok(Some(req));
        }
        if state.links.is_empty() {
            return Ok(None);
        }
        let synced = finalize_device_chain_sync(
            deps.storage,
            deps.env.api_origin,
            SyncUserDeviceChainParams {
                user_id: &state.user_id,
                root_signing_public_key: &state.root_signing_pk,
                root_recovery_public_key: &state.root_recovery_pk,
                starting_chain: None,
                now_iso: deps.env.now_iso,
            },
            state.prep,
            FetchedDeviceChainPages {
                links: state.links,
                server_head_version: state.server_head_version,
                server_head_hash: state.server_head_hash,
            },
        )?;
        deps.exec
            .register_synced_user_chain(&state.root_signing_pk, &synced)?;
        let device_still_active = synced
            .chain
            .devices
            .iter()
            .any(|d| d.device_id == state.device_id && d.active);
        if !device_still_active {
            let mut removed = state.enrollment;
            removed.status = DeviceEnrollmentStatus::Removed;
            removed.chain_version = synced.checkpoint.version;
            removed.chain_state_hash = synced.checkpoint.state_hash;
            deps.env.now_iso.clone_into(&mut removed.updated_at);
            let _ = save_user_device_enrollment(deps.storage, &removed, false)?;
            return Ok(None);
        }
        let Some(head_state) = synced.advance.head else {
            return Ok(None);
        };
        let head_epoch = usize::try_from(f64_to_u64(synced.chain.head_key_epoch)?).unwrap_or(0);
        let stored_secrets =
            decode_key_epoch_secrets(&state.enrollment.key_epoch_secrets).unwrap_or_default();
        let head_fp = &synced.chain.head_user_encryption_key_fingerprint;
        if stored_secrets.len() >= head_epoch
            && deps
                .exec
                .caller_keys()
                .user_secret_keys_by_fingerprint
                .contains_key(head_fp)
        {
            return Ok(None);
        }
        let req =
            deps.env
                .build_json_request(HttpMethod::Get, "/auth/device-state/keys", None, true)?;
        self.phase = SelfKeyRefreshPhase::AwaitKeys(Box::new(AwaitSelfKeysState {
            user_id: state.user_id,
            enrollment: state.enrollment,
            device_enc_sk: state.device_enc_sk,
            verified_chain: synced.chain,
            verified_head_state: head_state,
            chain_version: synced.checkpoint.version,
            chain_state_hash: synced.checkpoint.state_hash,
        }));
        Ok(Some(req))
    }

    fn handle_keys_response<P: StepPorts>(
        deps: &mut StepRuntimeDeps<'_, P>,
        state: AwaitSelfKeysState,
        raw: Result<HttpResponse, PortError>,
    ) -> Result<bool, SyncError> {
        let resp = match decode_step_json_response(raw) {
            Ok(val) => val,
            Err(SyncError::HttpStatus {
                status: 403 | 404, ..
            }) => return Ok(false),
            Err(err) => return Err(err),
        };
        let recovered = open_user_device_keys_response(
            &resp,
            deps.crypto,
            &state.verified_chain,
            &state.verified_head_state,
            &state.device_enc_sk,
        )?;
        let ordered_raw: Vec<[u8; 32]> = (1..=recovered.head_key_epoch)
            .map(|ep| {
                recovered
                    .secrets_by_epoch
                    .get(&ep)
                    .map(|s| **s)
                    .ok_or_else(|| SyncError::crypto("recovered user key epochs are incomplete"))
            })
            .collect::<Result<_, _>>()?;
        let mut updated = state.enrollment;
        updated.chain_version = state.chain_version;
        updated.chain_state_hash.clone_from(&state.chain_state_hash);
        updated.key_epoch_secrets = encode_key_epoch_secrets(&ordered_raw)?;
        deps.env.now_iso.clone_into(&mut updated.updated_at);
        let _ = save_user_device_enrollment(deps.storage, &updated, false)?;
        install_user_key_epochs_into_executor(
            deps.exec,
            &state.user_id,
            &state.chain_state_hash,
            &ordered_raw,
        )
    }
}
