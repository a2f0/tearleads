//! On-demand peer user identity-pin and device-chain warming
//! (`GET /auth/user-identity/{userId}` + `GET /auth/device-states/{userId}`)
//! for [`super::executor::DefaultSyncLaneExecutor`].

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::fmt;

use tearleads_client::ports::{HttpMethod, HttpRequest, HttpResponse, PortError};
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, TrustedUserIdentityPin, get_trusted_user_identity_pin,
};
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_core::pqc::{ML_DSA87_PUBLIC_KEY_BYTES, ML_KEM1024_PUBLIC_KEY_BYTES};

use super::auth::verify_and_pin_user_identity_response;
use super::device_chain_step::{
    ChainSyncProgress, DeviceChainPager, DeviceChainSyncStep, DeviceChainTarget,
};
use super::executor::DefaultSyncLaneExecutor;
use super::held_people::HeldPeople;
use super::named_identity::{UnstoredIdentity, have_had, root_signers};
use super::step_http::{
    StepPorts, StepRuntimeDeps, SyncStepProgress, decode_step_json_response,
    require_incoming_response,
};
use super::step_projection_checkpoints::record_keying_security_incident;
use super::verified_read::is_rollback_refusal;
use super::vouched_users::check_named_devices;
use super::{SyncError, validate_path_segment};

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
    AwaitDevices(Box<(UnstoredIdentity, DeviceChainPager)>),
}

/// Resumable step sub-machine warming peer user identity pins and verified
/// device chains on demand into [`DefaultSyncLaneExecutor`].
pub(super) struct PeerChainWarmupStep {
    remaining: VecDeque<String>,
    device_chain_users: Option<BTreeSet<String>>,
    named_states: BTreeMap<String, Vec<String>>,
    /// Whom this device did not know, unless they are stored right away.
    held: Option<HeldPeople>,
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
        let left = MAX_PEER_WARMUPS_PER_PASS.saturating_sub(attempted_users.len());
        Self::up_to(left, candidates, attempted_users)
    }

    /// Reads every candidate, as none may be left out here.
    #[must_use]
    pub(super) fn of_all(candidates: Vec<String>, attempted_users: &BTreeSet<String>) -> Self {
        Self::up_to(usize::MAX, candidates, attempted_users)
    }

    fn up_to(limit: usize, candidates: Vec<String>, attempted_users: &BTreeSet<String>) -> Self {
        let mut remaining = VecDeque::new();
        let mut queued = BTreeSet::new();
        for uid in candidates {
            if remaining.len() >= limit {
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
            held: None,
            phase: PeerWarmupPhase::NextUser,
        }
    }

    /// Stores nobody whom this device does not know yet. See [`Self::take_held`].
    #[must_use]
    pub(super) fn holding(mut self) -> Self {
        self.held = Some(HeldPeople::default());
        self
    }

    /// Whom this device did not know. A later read asks for those who are not stored.
    pub(super) fn take_held(&mut self) -> HeldPeople {
        self.held.take().unwrap_or_default()
    }

    #[must_use]
    pub(super) fn with_device_chain_filter(mut self, users: BTreeSet<String>) -> Self {
        self.device_chain_users = Some(users);
        self
    }

    /// The states of people's devices that verified folders name. The devices that the
    /// server gives for them have to have had these, also if their identity is known.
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
                        self.phase = self.sync_devices(deps.exec, user_id, root_sig, root_rec);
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
                    let is_named = self.named_states.contains_key(&user_id);
                    if is_named || self.held.is_some() {
                        let (origin, now_iso) = (deps.env.api_origin, deps.env.now_iso);
                        let person = UnstoredIdentity::served(origin, &user_id, &resp, now_iso)?;
                        let pages = DeviceChainPager::new(&user_id, 0);
                        if is_named || self.needs_devices(&user_id) {
                            return self.read_devices(deps, Box::new((person, pages)));
                        }
                        self.finish_newcomer(deps, person, pages, attempted_users)?;
                        continue;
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
                    if !self.needs_devices(&user_id) {
                        let _ = attempted_users.remove(&user_id);
                        continue;
                    }
                    self.phase = self.sync_devices(deps.exec, user_id, root_sig, root_rec);
                }
                PeerWarmupPhase::SyncDeviceChain(state) => {
                    if let Some(req) = self.step_known_devices(deps, state, incoming.take())? {
                        return Ok(SyncStepProgress::NeedHttp(req));
                    }
                }
                PeerWarmupPhase::AwaitDevices(mut read) => {
                    let raw = require_incoming_response(incoming.take(), "peer_warmup_devices")?;
                    let (person, pages) = &mut *read;
                    let is_last = match decode_step_json_response(raw) {
                        // The server has no devices of theirs.
                        Err(SyncError::HttpStatus { status: 404, .. })
                            if pages.is_at_first_page() =>
                        {
                            true
                        }
                        page => pages.add_page(&page?)?,
                    };
                    if !is_last {
                        return self.read_devices(deps, read);
                    }
                    let user_id = person.user_id();
                    // The app can have stored an identity meanwhile. That one stays.
                    if get_trusted_user_identity_pin(deps.storage, deps.env.api_origin, user_id)?
                        .is_some()
                    {
                        let _ = attempted_users.remove(user_id);
                        self.remaining.push_front(user_id.to_owned());
                        continue;
                    }
                    let (person, pages) = *read;
                    self.finish_newcomer(deps, person, pages, attempted_users)?;
                }
            }
        }
    }

    /// Reads the devices of somebody whose identity is stored, and compares them with the
    /// ones that folders name.
    fn step_known_devices<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut state: Box<DeviceChainFetchState>,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<Option<HttpRequest>, SyncError> {
        let named = self.named_states.get(&state.user_id);
        let read = state.chain.step_with_deps(deps, incoming);
        match read.inspect_err(|err| {
            // Another operation may have read them further meanwhile.
            if named.is_some() && !is_rollback_refusal(err) {
                record_refusal(deps, &state.user_id, err);
            }
        })? {
            ChainSyncProgress::NeedHttp(req) => {
                self.phase = PeerWarmupPhase::SyncDeviceChain(state);
                return Ok(Some(req));
            }
            ChainSyncProgress::NoChain => {
                register_root_signer_keys(deps.exec, &state.user_id, &state.root_signing_pk)?;
            }
            ChainSyncProgress::Synced(_) => {}
        }
        let user_id = &state.user_id;
        if let Some(named) = named
            && *user_id != deps.exec.author().signer_user_id
        {
            let histories = deps.exec.trusted_chain_histories();
            let _ = check_named_devices(histories, user_id, named)
                .inspect_err(|err| record_refusal(deps, user_id, err))?;
        }
        Ok(None)
    }

    fn needs_devices(&self, user_id: &str) -> bool {
        let needed = self.device_chain_users.as_ref();
        needed.is_none_or(|needed| needed.contains(user_id))
    }

    /// Stores `person` if their devices are the ones that folders name, or holds them
    /// back if no folder does.
    fn finish_newcomer<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut person: UnstoredIdentity,
        pages: DeviceChainPager,
        attempted_users: &mut BTreeSet<String>,
    ) -> Result<(), SyncError> {
        let added = person.add_devices(pages.fetched);
        let user_id = person.user_id();
        if let Some(named) = self.named_states.get(user_id) {
            let vouched = added
                .and_then(|()| check_named_devices(&person.histories, user_id, named))
                .inspect_err(|err| record_refusal(deps, user_id, err))?;
            return HeldPeople::of(person).store_vouched(deps, &vouched);
        }
        added?;
        let _ = attempted_users.remove(user_id);
        self.held.get_or_insert_default().add(person);
        Ok(())
    }

    /// Reads the devices of someone whose identity is stored, from the last state that
    /// the executor holds, or from the first if it lacks one that a folder names.
    fn sync_devices(
        &self,
        exec: &DefaultSyncLaneExecutor,
        user_id: String,
        root_signing_pk: Vec<u8>,
        root_recovery_pk: Vec<u8>,
    ) -> PeerWarmupPhase {
        let histories = exec.trusted_chain_histories();
        let named = self.named_states.get(&user_id);
        let goes_on = named.is_none_or(|named| have_had(histories, &user_id, named));
        let held = exec.trusted_user_chain(&user_id).filter(|_| goes_on);
        let chain = DeviceChainSyncStep::new(DeviceChainTarget {
            user_id: user_id.clone(),
            root_signing_public_key: root_signing_pk.clone(),
            root_recovery_public_key: root_recovery_pk,
            starting_chain: held.cloned(),
        });
        PeerWarmupPhase::SyncDeviceChain(Box::new(DeviceChainFetchState {
            user_id,
            root_signing_pk,
            chain,
        }))
    }

    fn read_devices<P: StepPorts>(
        &mut self,
        deps: &StepRuntimeDeps<'_, P>,
        read: Box<(UnstoredIdentity, DeviceChainPager)>,
    ) -> Result<SyncStepProgress<()>, SyncError> {
        let path = read.1.path();
        self.phase = PeerWarmupPhase::AwaitDevices(read);
        deps.env
            .build_json_request(HttpMethod::Get, &path, None, true)
            .map(SyncStepProgress::NeedHttp)
    }
}

/// Records why the devices that the server gave for `user_id` were refused.
fn record_refusal<P: StepPorts>(deps: &mut StepRuntimeDeps<'_, P>, user_id: &str, err: &SyncError) {
    record_keying_security_incident(
        deps.storage,
        Some(deps.env.api_origin),
        "container.recipient.verify",
        "user",
        Some(user_id),
        None,
        err,
        deps.env.now_iso,
    );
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

pub(super) fn decode_pin_public_keys(
    pin: &TrustedUserIdentityPin,
) -> Result<(Vec<u8>, Vec<u8>), SyncError> {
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
    for (id, key) in root_signers(user_id, root_signing_pk) {
        exec.register_trusted_signer_key(id, key)?;
    }
    Ok(())
}
