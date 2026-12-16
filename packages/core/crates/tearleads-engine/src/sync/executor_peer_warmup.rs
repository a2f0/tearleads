//! On-demand peer user identity-pin and device-chain warming
//! (`GET /auth/user-identity/{userId}` + `GET /auth/device-states/{userId}`)
//! for [`super::executor::DefaultSyncLaneExecutor`].

use std::collections::{BTreeSet, VecDeque};
use std::fmt;

use serde_json::Value;
use tearleads_client::ports::{HttpMethod, HttpRequest, HttpResponse, PortError};
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, TrustedUserIdentityPin, get_trusted_user_identity_pin,
};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_core::keying::device::progress::UserDeviceChain;
use tearleads_core::pqc::{ML_DSA87_PUBLIC_KEY_BYTES, ML_KEM1024_PUBLIC_KEY_BYTES};

use super::auth::verify_and_pin_user_identity_response;
use super::device_chain::{
    FetchedDeviceChainPages, MAX_DEVICE_CHAIN_PAGES, PreparedDeviceChainSync,
    SyncUserDeviceChainParams, device_chain_page_path, finalize_device_chain_sync,
    parse_device_chain_page, prepare_device_chain_sync,
};
use super::document_sync_types::WriterKeyIdentity;
use super::executor::DefaultSyncLaneExecutor;
use super::step_http::{
    StepPorts, StepRuntimeDeps, SyncStepProgress, decode_step_json_response,
    require_incoming_response,
};
use super::{SyncError, hex_lower, validate_path_segment};

/// Maximum distinct collaborator user chains warmed during a single sync pass.
const MAX_PEER_WARMUPS_PER_PASS: usize = 64;

struct DeviceChainFetchState {
    user_id: String,
    root_signing_pk: Vec<u8>,
    root_recovery_pk: Vec<u8>,
    starting_chain: Option<UserDeviceChain>,
    prep: PreparedDeviceChainSync,
    after_version: u64,
    page_count: usize,
    links: Vec<Value>,
    server_head_version: Option<u64>,
    server_head_hash: Option<String>,
}

enum PeerWarmupPhase {
    NextUser,
    AwaitIdentity { user_id: String },
    AwaitDeviceChainPage(Box<DeviceChainFetchState>),
}

/// Resumable step sub-machine warming peer user identity pins and verified
/// device chains on demand into [`DefaultSyncLaneExecutor`].
pub(super) struct PeerChainWarmupStep {
    remaining: VecDeque<String>,
    device_chain_users: Option<BTreeSet<String>>,
    phase: PeerWarmupPhase,
}

impl fmt::Debug for PeerChainWarmupStep {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PeerChainWarmupStep")
            .field("remaining", &self.remaining.len())
            .finish_non_exhaustive()
    }
}

impl PeerChainWarmupStep {
    #[must_use]
    pub(super) fn new(candidates: Vec<String>, attempted_users: &BTreeSet<String>) -> Self {
        let mut remaining = VecDeque::new();
        let mut queued = BTreeSet::new();
        for uid in candidates {
            if attempted_users.len().saturating_add(remaining.len()) >= MAX_PEER_WARMUPS_PER_PASS {
                break;
            }
            if !attempted_users.contains(&uid)
                && queued.insert(uid.clone())
                && validate_path_segment(&uid, "userId").is_ok()
            {
                remaining.push_back(uid);
            }
        }
        Self {
            remaining,
            device_chain_users: None,
            phase: PeerWarmupPhase::NextUser,
        }
    }

    #[must_use]
    pub(super) fn with_device_chain_filter(mut self, users: BTreeSet<String>) -> Self {
        self.device_chain_users = Some(users);
        self
    }

    #[must_use]
    pub(super) fn is_empty(&self) -> bool {
        self.remaining.is_empty() && matches!(self.phase, PeerWarmupPhase::NextUser)
    }

    #[inline(never)]
    pub(super) fn step<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut incoming: Option<Result<HttpResponse, PortError>>,
        attempted_users: &mut BTreeSet<String>,
    ) -> Result<SyncStepProgress<()>, SyncError> {
        loop {
            match std::mem::replace(&mut self.phase, PeerWarmupPhase::NextUser) {
                PeerWarmupPhase::NextUser => {
                    let Some(user_id) = self.remaining.pop_front() else {
                        return Ok(SyncStepProgress::Done(()));
                    };
                    if !attempted_users.insert(user_id.clone()) {
                        continue;
                    }
                    if let Some(pin) =
                        get_trusted_user_identity_pin(deps.storage, deps.env.api_origin, &user_id)?
                    {
                        let (root_sig, root_rec) = decode_pin_public_keys(&pin)?;
                        let req =
                            self.begin_device_chain_fetch(deps, user_id, root_sig, root_rec)?;
                        return Ok(SyncStepProgress::NeedHttp(req));
                    }
                    let req = deps.env.build_json_request(
                        HttpMethod::Get,
                        &format!("/auth/user-identity/{user_id}"),
                        None,
                        true,
                    )?;
                    self.phase = PeerWarmupPhase::AwaitIdentity { user_id };
                    return Ok(SyncStepProgress::NeedHttp(req));
                }
                PeerWarmupPhase::AwaitIdentity { user_id } => {
                    let raw = require_incoming_response(incoming.take(), "peer_warmup_identity")?;
                    let resp = match decode_step_json_response(raw) {
                        Ok(val) => val,
                        Err(SyncError::HttpStatus { status: 404, .. }) => continue,
                        Err(err) => return Err(err),
                    };
                    let pin = verify_and_pin_user_identity_response(
                        deps.storage,
                        deps.env.api_origin,
                        &user_id,
                        &resp,
                        IdentityPinProvenance::Observed,
                        deps.env.now_iso,
                    )?;
                    let (root_sig, root_rec) = decode_pin_public_keys(&pin)?;
                    register_root_signer_keys(deps.exec, &user_id, &root_sig)?;
                    if self
                        .device_chain_users
                        .as_ref()
                        .is_some_and(|needed| !needed.contains(&user_id))
                    {
                        let _ = attempted_users.remove(&user_id);
                        continue;
                    }
                    let req = self.begin_device_chain_fetch(deps, user_id, root_sig, root_rec)?;
                    return Ok(SyncStepProgress::NeedHttp(req));
                }
                PeerWarmupPhase::AwaitDeviceChainPage(state) => {
                    let raw = require_incoming_response(incoming.take(), "peer_warmup_chain")?;
                    if let Some(req) = self.handle_device_chain_page(deps, state, raw)? {
                        return Ok(SyncStepProgress::NeedHttp(req));
                    }
                }
            }
        }
    }

    fn handle_device_chain_page<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut state: Box<DeviceChainFetchState>,
        raw: Result<HttpResponse, PortError>,
    ) -> Result<Option<HttpRequest>, SyncError> {
        let resp = match decode_step_json_response(raw) {
            Ok(val) => val,
            Err(SyncError::HttpStatus { status: 404, .. })
                if state.page_count == 0 && state.starting_chain.is_none() =>
            {
                register_root_signer_keys(deps.exec, &state.user_id, &state.root_signing_pk)?;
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
            self.phase = PeerWarmupPhase::AwaitDeviceChainPage(state);
            return Ok(Some(req));
        }
        if state.links.is_empty() && state.starting_chain.is_none() {
            register_root_signer_keys(deps.exec, &state.user_id, &state.root_signing_pk)?;
            return Ok(None);
        }
        let synced = finalize_device_chain_sync(
            deps.storage,
            deps.env.api_origin,
            SyncUserDeviceChainParams {
                user_id: &state.user_id,
                root_signing_public_key: &state.root_signing_pk,
                root_recovery_public_key: &state.root_recovery_pk,
                starting_chain: state.starting_chain,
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
        Ok(None)
    }

    fn begin_device_chain_fetch<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        user_id: String,
        root_signing_pk: Vec<u8>,
        root_recovery_pk: Vec<u8>,
    ) -> Result<HttpRequest, SyncError> {
        let starting_chain = deps.exec.trusted_user_chain(&user_id).cloned();
        let prep = prepare_device_chain_sync(
            deps.storage,
            deps.env.api_origin,
            &user_id,
            &root_signing_pk,
            &root_recovery_pk,
            starting_chain.as_ref(),
        )?;
        let start_version = prep.start_version;
        let path = device_chain_page_path(&user_id, start_version);
        let req = deps
            .env
            .build_json_request(HttpMethod::Get, &path, None, true)?;
        self.phase = PeerWarmupPhase::AwaitDeviceChainPage(Box::new(DeviceChainFetchState {
            user_id,
            root_signing_pk,
            root_recovery_pk,
            starting_chain,
            prep,
            after_version: start_version,
            page_count: 0,
            links: Vec::new(),
            server_head_version: None,
            server_head_hash: None,
        }));
        Ok(req)
    }
}

/// Pre-registers root ML-DSA-87 signing keys for any candidate `user_id`
/// already pinned in `trusted_user_identity_pins`, avoiding an unnecessary
/// `GET /auth/device-states/{userId}` round trip when cited signatures were
/// authored by the user's root key rather than an enrolled device.
pub(super) fn warm_pinned_root_signers_from_storage<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    candidates: &[String],
) -> Result<(), SyncError> {
    for uid in candidates {
        if let Some(pin) = get_trusted_user_identity_pin(deps.storage, deps.env.api_origin, uid)?
            && let Ok((root_sig, _)) = decode_pin_public_keys(&pin)
        {
            let _ = register_root_signer_keys(deps.exec, uid, &root_sig);
        }
    }
    Ok(())
}

fn decode_pin_public_keys(pin: &TrustedUserIdentityPin) -> Result<(Vec<u8>, Vec<u8>), SyncError> {
    let signing_pk = decode_canonical_base64(&pin.signing_public_key)
        .ok_or_else(|| SyncError::crypto("pinned signing_public_key is not canonical base64"))?;
    let recovery_pk = decode_canonical_base64(&pin.encapsulation_public_key).ok_or_else(|| {
        SyncError::crypto("pinned encapsulation_public_key is not canonical base64")
    })?;
    if signing_pk.len() != ML_DSA87_PUBLIC_KEY_BYTES
        || recovery_pk.len() != ML_KEM1024_PUBLIC_KEY_BYTES
    {
        return Err(SyncError::crypto(
            "pinned user identity keys have invalid lengths",
        ));
    }
    Ok((signing_pk, recovery_pk))
}

fn register_root_signer_keys(
    exec: &mut DefaultSyncLaneExecutor,
    user_id: &str,
    root_signing_pk: &[u8],
) -> Result<(), SyncError> {
    let fp = hex_lower(&sha256_bytes(root_signing_pk));
    exec.register_trusted_signer_key(
        WriterKeyIdentity::new(user_id, "root", &fp),
        root_signing_pk.to_vec(),
    )?;
    exec.register_trusted_signer_key(
        WriterKeyIdentity::new(user_id, &format!("signing-key:{fp}"), &fp),
        root_signing_pk.to_vec(),
    )?;
    Ok(())
}
