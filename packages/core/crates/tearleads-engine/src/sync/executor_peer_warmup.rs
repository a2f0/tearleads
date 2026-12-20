//! On-demand peer user identity-pin and device-chain warming
//! (`GET /auth/user-identity/{userId}` + `GET /auth/device-states/{userId}`)
//! for [`super::executor::DefaultSyncLaneExecutor`].

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::fmt;

use tearleads_client::ports::{HttpMethod, HttpResponse, PortError};
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, TrustedUserIdentityPin, get_trusted_user_identity_pin,
};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_core::pqc::{ML_DSA87_PUBLIC_KEY_BYTES, ML_KEM1024_PUBLIC_KEY_BYTES};

use super::auth::{
    ExpectedUserIdentityFingerprints, verify_and_pin_user_identity_response,
    verify_user_identity_response_unpinned,
};
use super::device_chain_step::{ChainSyncProgress, DeviceChainSyncStep, DeviceChainTarget};
use super::document_sync_types::WriterKeyIdentity;
use super::executor::DefaultSyncLaneExecutor;
use super::named_identity::UnstoredIdentity;
use super::step_http::{
    StepPorts, StepRuntimeDeps, SyncStepProgress, decode_step_json_response,
    require_incoming_response,
};
use super::step_projection_checkpoints::record_keying_security_incident;
use super::{SyncError, hex_lower, validate_path_segment};

/// Maximum distinct collaborator user chains warmed during a single sync pass.
const MAX_PEER_WARMUPS_PER_PASS: usize = 64;

struct DeviceChainFetchState {
    user_id: String,
    root_signing_pk: Vec<u8>,
    chain: DeviceChainSyncStep,
}

enum PeerWarmupPhase {
    NextUser,
    AwaitIdentity {
        user_id: String,
    },
    SyncDeviceChain(Box<DeviceChainFetchState>),
    /// Reads the devices of an identity that is not stored yet.
    AwaitDevices(Box<UnstoredIdentity>),
}

/// Resumable step sub-machine warming peer user identity pins and verified
/// device chains on demand into [`DefaultSyncLaneExecutor`].
pub(super) struct PeerChainWarmupStep {
    remaining: VecDeque<String>,
    device_chain_users: Option<BTreeSet<String>>,
    named_states: BTreeMap<String, Vec<String>>,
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
            named_states: BTreeMap::new(),
            phase: PeerWarmupPhase::NextUser,
        }
    }

    #[must_use]
    pub(super) fn with_device_chain_filter(mut self, users: BTreeSet<String>) -> Self {
        self.device_chain_users = Some(users);
        self
    }

    /// The states of people's devices that verified folders name. Such a person's
    /// identity is stored only if its devices have them.
    #[must_use]
    pub(super) fn with_named_states(mut self, states: BTreeMap<String, Vec<String>>) -> Self {
        self.named_states = states;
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
                        self.phase = sync_device_chain(deps.exec, user_id, root_sig, root_rec);
                        continue;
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
                    if let Some(named_states) = self.named_states.remove(&user_id) {
                        let pin = verify_user_identity_response_unpinned(
                            deps.env.api_origin,
                            &user_id,
                            &resp,
                            IdentityPinProvenance::Observed,
                            deps.env.now_iso,
                            ExpectedUserIdentityFingerprints::default(),
                        )?;
                        let keys = decode_pin_public_keys(&pin)?;
                        let read = UnstoredIdentity::new(pin, keys, named_states);
                        return self.read_devices(deps, Box::new(read));
                    }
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
                    self.phase = sync_device_chain(deps.exec, user_id, root_sig, root_rec);
                }
                PeerWarmupPhase::SyncDeviceChain(mut state) => {
                    match state.chain.step_with_deps(deps, incoming.take())? {
                        ChainSyncProgress::NeedHttp(req) => {
                            self.phase = PeerWarmupPhase::SyncDeviceChain(state);
                            return Ok(SyncStepProgress::NeedHttp(req));
                        }
                        ChainSyncProgress::NoChain => register_root_signer_keys(
                            deps.exec,
                            &state.user_id,
                            &state.root_signing_pk,
                        )?,
                        ChainSyncProgress::Synced(_) => {}
                    }
                }
                PeerWarmupPhase::AwaitDevices(mut read) => {
                    let raw = require_incoming_response(incoming.take(), "peer_warmup_devices")?;
                    let page = match decode_step_json_response(raw) {
                        Ok(page) => page,
                        Err(SyncError::HttpStatus { status: 404, .. }) => continue,
                        Err(err) => return Err(err),
                    };
                    if !read.devices.add_page(&page)? {
                        return self.read_devices(deps, read);
                    }
                    let user_id = read.user_id().to_owned();
                    // The app can have stored an identity meanwhile. That one stays.
                    if get_trusted_user_identity_pin(deps.storage, deps.env.api_origin, &user_id)?
                        .is_some()
                    {
                        let _ = attempted_users.remove(&user_id);
                        self.remaining.push_front(user_id);
                        continue;
                    }
                    if !read.devices.fetched.links.is_empty() {
                        store_named_identity(deps, *read)?;
                    }
                }
            }
        }
    }

    fn read_devices<P: StepPorts>(
        &mut self,
        deps: &StepRuntimeDeps<'_, P>,
        read: Box<UnstoredIdentity>,
    ) -> Result<SyncStepProgress<()>, SyncError> {
        let path = read.devices.path();
        self.phase = PeerWarmupPhase::AwaitDevices(read);
        deps.env
            .build_json_request(HttpMethod::Get, &path, None, true)
            .map(SyncStepProgress::NeedHttp)
    }
}

/// Stores `read` and hands it to the executor, or records why it was refused.
fn store_named_identity<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    read: UnstoredIdentity,
) -> Result<(), SyncError> {
    let user_id = read.user_id().to_owned();
    let root_signing_pk = read.root_signing_pk.clone();
    let synced = read
        .store(deps.storage, deps.env.now_iso)
        .inspect_err(|err| {
            record_keying_security_incident(
                deps.storage,
                Some(deps.env.api_origin),
                "container.recipient.verify",
                "user",
                Some(&user_id),
                None,
                err,
                deps.env.now_iso,
            );
        })?;
    deps.exec.note_trust_commit();
    deps.exec
        .register_synced_user_chain(&root_signing_pk, &synced)
}

fn sync_device_chain(
    exec: &DefaultSyncLaneExecutor,
    user_id: String,
    root_signing_pk: Vec<u8>,
    root_recovery_pk: Vec<u8>,
) -> PeerWarmupPhase {
    let chain = DeviceChainSyncStep::new(DeviceChainTarget {
        user_id: user_id.clone(),
        root_signing_public_key: root_signing_pk.clone(),
        root_recovery_public_key: root_recovery_pk,
        starting_chain: exec.trusted_user_chain(&user_id).cloned(),
    });
    PeerWarmupPhase::SyncDeviceChain(Box::new(DeviceChainFetchState {
        user_id,
        root_signing_pk,
        chain,
    }))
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
