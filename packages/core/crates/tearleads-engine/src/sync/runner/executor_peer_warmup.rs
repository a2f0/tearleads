//! On-demand peer user identity-pin and device-chain warming
//! (`GET /auth/user-identity/{userId}` + `GET /auth/device-states/{userId}`)
//! for [`crate::sync::runner::executor::DefaultSyncLaneExecutor`].

use std::collections::VecDeque;
use std::fmt;

#[path = "executor_peer_warmup_pins.rs"]
mod pins;
pub(crate) use pins::decode_pin_public_keys;
use pins::{
    PeerIdentityTransparencyOutcome, enforce_peer_identity_transparency,
    is_skippable_best_effort_error, new_pinned_device_chain_step, register_root_signer_keys,
};
pub(in crate::sync) use pins::{
    chain_matches_in_scope, lookup_stored_pin, record_refusal, trusted_user_chain_in_scope,
    warm_pinned_root_signers_from_storage,
};

use tearleads_client::ports::{HttpMethod, HttpRequest, HttpResponse, PortError};
use tearleads_client::repos::identity_pins::get_effective_user_identity_pin;
use tearleads_core::canonical::{StringMap, StringSet};

use crate::sync::runner::executor::scoped_user_key;
use crate::sync::runner::executor_trust::with_noop_rng_deps;
use crate::sync::runner::parse::UnverifiedPeerIdentityResponseWire;
use crate::sync::steps::step_http::{
    StepPorts, StepRuntimeDeps, SyncStepProgress, decode_step_json_response,
    require_incoming_response,
};
use crate::sync::trust::device_chain_step::{
    ChainSyncProgress, DeviceChainPageWire, DeviceChainPager, DeviceChainSyncStep,
};
use crate::sync::trust::held_people::HeldPeople;
use crate::sync::trust::named_identity::UnstoredIdentity;
use crate::sync::trust::transparency_gate::{
    TapeCapturedTransparency, advance_concurrent_pin_retry, build_identity_transparency_request,
};
use crate::sync::trust::vouched_users::{check_named_devices, of_devices};
use crate::sync::{SyncError, validate_path_segment};

/// Maximum distinct collaborator user chains warmed during a single sync pass.
const MAX_PEER_WARMUPS_PER_PASS: usize = 64;
/// Maximum distinct unverified `PeerClaim` author chains warmed per pulled page.
pub(in crate::sync) const MAX_CLAIM_AUTHOR_WARMUPS_PER_PAGE: usize = 8;
/// Maximum distinct unverified `PeerClaim` author chains warmed across one pull/verify pass.
pub(in crate::sync) const MAX_CLAIM_AUTHOR_WARMUPS_PER_PASS: usize = 32;

enum PeerWarmupPhase {
    NextUser,
    AwaitIdentity {
        organization_id: Option<String>,
        user_id: String,
        captured_pins: Option<Box<TapeCapturedTransparency>>,
        concurrent_retries: u8,
    },
    SyncDeviceChain(Box<DeviceChainSyncStep>),
    /// Reads the devices of an identity that is not stored yet.
    AwaitDevices(Box<(UnstoredIdentity, DeviceChainPager)>),
}

/// Resumable step sub-machine warming peer user identity pins and verified
/// device chains on demand into [`DefaultSyncLaneExecutor`].
pub(in crate::sync) struct PeerChainWarmupStep {
    remaining: VecDeque<(Option<String>, String)>,
    named_states: StringMap<Vec<String>>,
    /// Whom this device did not know, unless they are stored right away.
    held: Option<HeldPeople>,
    /// When `true` (for unverified `PeerClaim` authors), skip per-user errors instead of aborting.
    best_effort: bool,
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
    pub(in crate::sync) fn new_in(
        organization_id: Option<&str>,
        candidates: Vec<String>,
        attempted_users: &StringSet,
    ) -> Self {
        let left = MAX_PEER_WARMUPS_PER_PASS.saturating_sub(attempted_users.len());
        Self::up_to_org(left, organization_id, candidates, attempted_users)
    }

    /// Warms unverified `PeerClaim` author candidates under a dedicated best-effort cap.
    #[must_use]
    pub(in crate::sync) fn for_claim_authors(
        organization_id: Option<&str>,
        mut candidates: Vec<String>,
        attempted_claim_users: &StringSet,
        per_page_limit: usize,
    ) -> Self {
        let left = MAX_CLAIM_AUTHOR_WARMUPS_PER_PASS.saturating_sub(attempted_claim_users.len());
        candidates.retain(|uid| tearleads_core::keying::device::fields::is_uuid_v4(uid));
        Self::up_to_org(
            per_page_limit.min(left),
            organization_id,
            candidates,
            attempted_claim_users,
        )
        .holding()
        .best_effort()
    }

    /// Reads every candidate in `organization_id`, as none may be left out here.
    #[must_use]
    pub(in crate::sync) fn of_all_in(
        organization_id: Option<&str>,
        candidates: Vec<String>,
        attempted_users: &StringSet,
    ) -> Self {
        Self::up_to_org(usize::MAX, organization_id, candidates, attempted_users)
    }

    /// Reads every `(organization_id, user_id)` candidate across a multi-org batch.
    #[must_use]
    pub(in crate::sync) fn of_scoped(
        candidates: Vec<(Option<String>, String)>,
        attempted_users: &StringSet,
    ) -> Self {
        Self::up_to(usize::MAX, candidates, attempted_users)
    }

    #[inline(never)]
    fn up_to_org(
        limit: usize,
        organization_id: Option<&str>,
        candidates: Vec<String>,
        attempted_users: &StringSet,
    ) -> Self {
        let org = organization_id
            .filter(|id| !id.is_empty())
            .map(str::to_owned);
        let scoped = candidates
            .into_iter()
            .map(|uid| (org.clone(), uid))
            .collect();
        Self::up_to(limit, scoped, attempted_users)
    }

    #[inline(never)]
    fn up_to(
        limit: usize,
        candidates: Vec<(Option<String>, String)>,
        attempted_users: &StringSet,
    ) -> Self {
        let mut remaining = VecDeque::new();
        let mut queued = StringSet::new();
        for (org_id, uid) in candidates {
            if remaining.len() >= limit {
                break;
            }
            let org_id = org_id.filter(|id| !id.is_empty());
            let key = scoped_user_key(org_id.as_deref(), &uid);
            if !attempted_users.contains(&key)
                && queued.insert(key)
                && validate_path_segment(&uid, "userId").is_ok()
            {
                remaining.push_back((org_id, uid));
            }
        }
        Self {
            remaining,
            named_states: StringMap::new(),
            held: None,
            best_effort: false,
            phase: PeerWarmupPhase::NextUser,
        }
    }

    /// Stores nobody whom this device does not know yet. See [`Self::take_held`].
    #[must_use]
    pub(in crate::sync) fn holding(mut self) -> Self {
        self.held = Some(HeldPeople::default());
        self
    }

    /// Makes per-user identity/chain failures non-fatal (used strictly for
    /// unverified `PeerClaim` author warmups so malformed IDs or 4xx/5xx/bad
    /// chains fall back to `direct` instead of stalling sync or `verifyHistory`).
    #[must_use]
    pub(super) const fn best_effort(mut self) -> Self {
        self.best_effort = true;
        self
    }

    /// Whom this device did not know. A later read asks for those who are not stored.
    pub(in crate::sync) fn take_held(&mut self) -> HeldPeople {
        self.held.take().unwrap_or_default()
    }

    /// The states of people's devices that verified folders in `organization_id` name.
    /// The devices that the server gives for them have to have had these, also if their
    /// identity is known.
    #[must_use]
    pub(in crate::sync) fn with_named_states(
        mut self,
        organization_id: Option<&str>,
        states: StringMap<Vec<String>>,
    ) -> Self {
        let org = organization_id.filter(|id| !id.is_empty());
        let mut scoped = StringMap::new();
        for (uid, hashes) in states {
            let _ = scoped.insert(scoped_user_key(org, &uid), hashes);
        }
        self.named_states = scoped;
        self
    }

    #[must_use]
    pub(in crate::sync) fn is_empty(&self) -> bool {
        self.remaining.is_empty() && matches!(self.phase, PeerWarmupPhase::NextUser)
    }

    fn handle_fetched_identity<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        organization_id: Option<String>,
        user_id: String,
        captured_pins: Option<&TapeCapturedTransparency>,
        concurrent_retries: u8,
        resp: UnverifiedPeerIdentityResponseWire<'_>,
    ) -> Result<Option<SyncStepProgress<()>>, SyncError> {
        let named_key = scoped_user_key(organization_id.as_deref(), &user_id);
        let defer_pin = self.named_states.contains_key(&named_key) || self.held.is_some();
        match enforce_peer_identity_transparency(
            deps,
            organization_id.as_deref(),
            &user_id,
            resp,
            captured_pins,
            defer_pin,
        )? {
            PeerIdentityTransparencyOutcome::Deferred(pin) => {
                let person = UnstoredIdentity::from_verified_pin(organization_id, *pin)?;
                // Their devices are compared too, also if their root key signed.
                let pages = DeviceChainPager::new(&user_id, 0);
                self.read_devices(deps, Box::new((person, pages))).map(Some)
            }
            PeerIdentityTransparencyOutcome::Pinned(pin, pin_scope) => {
                self.phase = PeerWarmupPhase::SyncDeviceChain(new_pinned_device_chain_step(
                    deps.exec,
                    organization_id,
                    &pin_scope,
                    user_id,
                    &pin,
                    true,
                )?);
                Ok(None)
            }
            PeerIdentityTransparencyOutcome::ConcurrentPinAdvance(moved_log_ids) => {
                let mut retries = concurrent_retries;
                advance_concurrent_pin_retry("auth.user_identity", &mut retries, &moved_log_ids)?;
                let (next_pins, req) = build_identity_transparency_request(deps, &user_id)?;
                self.phase = PeerWarmupPhase::AwaitIdentity {
                    organization_id,
                    user_id,
                    captured_pins: next_pins,
                    concurrent_retries: retries,
                };
                Ok(Some(SyncStepProgress::NeedHttp(req)))
            }
        }
    }

    pub(in crate::sync) fn step<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        incoming: Option<Result<HttpResponse, PortError>>,
        attempted_users: &mut StringSet,
    ) -> Result<SyncStepProgress<()>, SyncError> {
        with_noop_rng_deps(deps, |norm| {
            self.step_inner(norm, incoming, attempted_users)
        })
    }

    #[inline(never)]
    fn step_inner<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut incoming: Option<Result<HttpResponse, PortError>>,
        attempted_users: &mut StringSet,
    ) -> Result<SyncStepProgress<()>, SyncError> {
        loop {
            match self.step_phase(deps, incoming.take(), attempted_users) {
                Ok(Some(progress)) => return Ok(progress),
                Ok(None) => {}
                Err(err) if self.best_effort && is_skippable_best_effort_error(&err) => {
                    self.phase = PeerWarmupPhase::NextUser;
                }
                Err(err) => return Err(err),
            }
        }
    }

    fn step_phase<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        incoming: Option<Result<HttpResponse, PortError>>,
        attempted_users: &mut StringSet,
    ) -> Result<Option<SyncStepProgress<()>>, SyncError> {
        match std::mem::replace(&mut self.phase, PeerWarmupPhase::NextUser) {
            PeerWarmupPhase::NextUser => {
                let Some((organization_id, user_id)) = self.remaining.pop_front() else {
                    return Ok(Some(SyncStepProgress::Done(())));
                };
                let key = scoped_user_key(organization_id.as_deref(), &user_id);
                if !attempted_users.insert(key) {
                    return Ok(None);
                }
                if let Some((pin, pin_scope)) = lookup_stored_pin(
                    deps.storage,
                    deps.env.api_origin,
                    organization_id.as_deref(),
                    &user_id,
                )? {
                    self.phase = PeerWarmupPhase::SyncDeviceChain(new_pinned_device_chain_step(
                        deps.exec,
                        organization_id,
                        &pin_scope,
                        user_id,
                        &pin,
                        false,
                    )?);
                    return Ok(None);
                }
                let (captured_pins, req) = build_identity_transparency_request(deps, &user_id)?;
                self.phase = PeerWarmupPhase::AwaitIdentity {
                    organization_id,
                    user_id,
                    captured_pins,
                    concurrent_retries: 0,
                };
                Ok(Some(SyncStepProgress::NeedHttp(req)))
            }
            PeerWarmupPhase::AwaitIdentity {
                organization_id,
                user_id,
                captured_pins,
                concurrent_retries,
            } => {
                let raw = require_incoming_response(incoming, "peer_warmup_identity")?;
                let resp = match decode_step_json_response(raw) {
                    Ok(val) => val,
                    Err(SyncError::HttpStatus(http)) if http.status == 404 => return Ok(None),
                    Err(err) => return Err(err),
                };
                self.handle_fetched_identity(
                    deps,
                    organization_id,
                    user_id,
                    captured_pins.as_deref(),
                    concurrent_retries,
                    UnverifiedPeerIdentityResponseWire::from_wire(&resp),
                )
            }
            PeerWarmupPhase::SyncDeviceChain(state) => Ok(self
                .step_known_devices(deps, state, incoming)?
                .map(SyncStepProgress::NeedHttp)),
            PeerWarmupPhase::AwaitDevices(mut read) => {
                let raw = require_incoming_response(incoming, "peer_warmup_devices")?;
                let (person, pages) = &mut *read;
                let is_last = match decode_step_json_response(raw) {
                    // The server has no devices of theirs.
                    Err(SyncError::HttpStatus(http))
                        if http.status == 404 && pages.is_at_first_page() =>
                    {
                        true
                    }
                    page => pages.add_page(DeviceChainPageWire::from_wire(&page?))?,
                };
                if !is_last {
                    return self.read_devices(deps, read).map(Some);
                }
                let org_id = person.organization_id().map(str::to_owned);
                let user_id = person.user_id().to_owned();
                // The app can have stored an identity meanwhile. That one stays.
                if get_effective_user_identity_pin(
                    deps.storage,
                    deps.env.api_origin,
                    org_id.as_deref(),
                    &user_id,
                )?
                .is_some()
                {
                    let _ = attempted_users.remove(&scoped_user_key(org_id.as_deref(), &user_id));
                    self.remaining.push_front((org_id, user_id));
                    return Ok(None);
                }
                let (person, pages) = *read;
                self.finish_newcomer(deps, person, pages, attempted_users)?;
                Ok(None)
            }
        }
    }

    /// Reads the devices of somebody whose identity is stored, and compares them with the
    /// ones that folders name.
    fn step_known_devices<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut chain: Box<DeviceChainSyncStep>,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<Option<HttpRequest>, SyncError> {
        let named_key = {
            let target = chain.target();
            scoped_user_key(target.organization_id.as_deref(), &target.user_id)
        };
        let named = self.named_states.get(&named_key);
        let read = chain.step_with_deps(deps, incoming);
        match read.map_err(|err| match named {
            // An older answer is no refusal if another operation has read on meanwhile.
            Some(_) => record_refusal(deps, &chain.target().user_id, err),
            // Whoever reads what they have signed records it.
            None => of_devices(&chain.target().user_id, err),
        })? {
            ChainSyncProgress::NeedHttp(req) => {
                self.phase = PeerWarmupPhase::SyncDeviceChain(chain);
                return Ok(Some(req));
            }
            ChainSyncProgress::NoChain(fresh_scope) => {
                let target = chain.target();
                register_root_signer_keys(
                    deps.exec,
                    fresh_scope.as_org(),
                    &target.user_id,
                    &target.root_signing_public_key,
                )?;
            }
            ChainSyncProgress::Synced(_) => {}
        }
        let target = chain.target();
        let user_id = &target.user_id;
        if let Some(named) = named
            && *user_id != deps.exec.author().signer_user_id
        {
            let org_id = target.organization_id.as_deref();
            let histories = deps.exec.chain_histories_for_org(org_id);
            let _ = check_named_devices(org_id, &histories, user_id, named)
                .map_err(|err| record_refusal(deps, user_id, err))?;
        }
        Ok(None)
    }

    /// Stores `person` if their devices are the ones that folders name, or holds them
    /// back if no folder does.
    fn finish_newcomer<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut person: UnstoredIdentity,
        pages: DeviceChainPager,
        attempted_users: &mut StringSet,
    ) -> Result<(), SyncError> {
        let added = person.add_devices(pages.fetched);
        let org_id = person.organization_id().map(str::to_owned);
        let user_id = person.user_id().to_owned();
        let named_key = scoped_user_key(org_id.as_deref(), &user_id);
        if let Some(named) = self.named_states.get(&named_key) {
            let vouched = added
                .and_then(|()| {
                    check_named_devices(org_id.as_deref(), &person.histories, &user_id, named)
                })
                .map_err(|err| record_refusal(deps, &user_id, err))?;
            return HeldPeople::of(person).store_vouched(deps, &vouched);
        }
        added.map_err(|err| of_devices(&user_id, err))?;
        if !self.best_effort {
            let _ = attempted_users.remove(&named_key);
        }
        self.held.get_or_insert_default().add(person);
        Ok(())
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
