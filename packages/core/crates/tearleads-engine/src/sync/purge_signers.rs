//! Decides whether this device may take over the key of a person whom it first
//! meets in a purge proof.
//!
//! The server's directory names a key for every person, so a first sight proves
//! nothing where the server has an interest in the answer. Signed states can: a
//! group's state commits to the identity of each member, and a folder's state to
//! the devices of each person whom it is shared with directly. If a state that this
//! device has verified commits to the key, it is taken over. If none does, the
//! proof stays unproven, which an honest person can cause as well. If one commits
//! to another key, the server has made the person up.

use std::fmt;

use serde_json::Value;
use tearleads_client::ports::{HttpMethod, HttpRequest, HttpResponse, PortError, StoragePort};
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, TrustedUserIdentityPin, get_effective_user_identity_pin,
    upsert_org_observed_identity_pin,
};
use tearleads_client::repos::principal_policy::get_current_principal_policy_bundle;
use tearleads_core::canonical::{StringMap, StringSet};
use tearleads_core::identity::user_identity_bundle_fingerprint;
use tearleads_core::keying::KeyingVerificationCode;

use super::auth::{ExpectedUserIdentityFingerprints, verify_user_identity_response_with_pop};
use super::device_chain::{SyncUserDeviceChainParams, verify_chain_links};
use super::device_chain_step::DeviceChainPager;
use super::executor_peer_warmup::decode_pin_public_keys;
use super::executor_principal_signers::collect_projection_group_refs;
use super::mutations::author::GroupPrincipalPolicyRef;
use super::purge_path::path_of;
use super::purge_standing::contradiction;
use super::step_http::{
    StepPorts, StepRuntimeDeps, SyncStepProgress, decode_step_json_response,
    require_incoming_response,
};
use super::transparency_gate::{
    advance_concurrent_pin_retry, capture_global_transparency_request,
    enforce_root_identity_transparency_with_commit,
};
use super::{SyncError, hex_lower, validate_path_segment};
use crate::transparency::{CapturedTransparencyPins, TransparencyEnforcementOutcome};

/// What the signed states on a folder's path commit to for one person.
#[derive(Debug, Default)]
struct Commitments {
    identities: StringSet,
    device_states: StringSet,
}

impl Commitments {
    /// Reads the devices from `verified`, a path whose heads this device has
    /// verified, and the identities from the stored states of the groups that
    /// `evidence` names. Each of these is verified by its own history, whoever names
    /// it. An earlier state counts too: it tells who a person was who has left since.
    fn of<S: StoragePort + ?Sized>(
        storage: &mut S,
        group_policies: &StringMap<GroupPrincipalPolicyRef>,
        organization_id: &str,
        verified: &Value,
        evidence: &Value,
        user_id: &str,
    ) -> Result<Self, SyncError> {
        let is_person =
            |entry: &&Value| entry.get("userId").and_then(Value::as_str) == Some(user_id);
        let field =
            |entry: &Value, name| entry.get(name).and_then(Value::as_str).map(str::to_owned);
        let mut found = Self::default();
        for bundle in path_of(verified) {
            let shared_with = bundle.pointer("/state/referencedUserDeviceHeads");
            let people = shared_with.and_then(Value::as_array).into_iter().flatten();
            found.device_states.extend(
                people
                    .filter(is_person)
                    .filter_map(|person| field(person, "userDeviceStateHash")),
            );
        }
        let mut groups = Vec::new();
        collect_projection_group_refs(verified, &mut groups);
        collect_projection_group_refs(evidence, &mut groups);
        groups.retain(|group| group.organization_id == organization_id);
        let mut seen = StringSet::new();
        groups.retain(|group| seen.insert(group.head.principal_id.clone()));
        for group in groups {
            let id = &group.head.principal_id;
            if let Some(policy_ref) = group_policies.get(id) {
                if let Some(fp) = policy_ref.member_identities.get(user_id) {
                    let _ = found.identities.insert(fp.clone());
                }
                for hist in &policy_ref.historical_heads {
                    if let Some(fp) = hist.member_identities.get(user_id) {
                        let _ = found.identities.insert(fp.clone());
                    }
                }
            }
            let Some(policy) = get_current_principal_policy_bundle(storage, "group", id)? else {
                continue;
            };
            let parse = |raw: &str| {
                serde_json::from_str::<Value>(raw)
                    .map_err(|err| SyncError::Protocol(format!("stored group members: {err}")))
            };
            let earlier = parse(&policy.previous_states_json)?;
            let earlier = earlier.as_array().into_iter().flatten();
            let current = parse(&policy.current_projection_json)?;
            let members = earlier
                .filter_map(|state| state.get("projection"))
                .chain([&current])
                .filter_map(Value::as_array)
                .flatten();
            found.identities.extend(
                members
                    .filter(is_person)
                    .filter_map(|member| field(member, "identityBundleFingerprint")),
            );
        }
        Ok(found)
    }
}

enum Phase {
    NextPerson,
    AwaitIdentity {
        user_id: String,
        committed: Commitments,
        captured_pins: Option<Box<CapturedTransparencyPins>>,
        concurrent_retries: u8,
    },
    AwaitDevices {
        pin: Box<TrustedUserIdentityPin>,
        committed: Commitments,
        pager: DeviceChainPager,
    },
}

/// Pins every person of a purge proof who is new to this device, or ends without
/// pinning one whose key nothing commits to.
pub(super) struct VouchForSignersStep {
    organization_id: String,
    people: Vec<String>,
    verified: Value,
    evidence: Value,
    phase: Phase,
}

impl fmt::Debug for VouchForSignersStep {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("VouchForSignersStep")
            .field("remaining", &self.people.len())
            .finish_non_exhaustive()
    }
}

impl VouchForSignersStep {
    /// `verified` is `{ path }` with folder states that this device has verified.
    /// `evidence` names the groups, which have to be stored already with their members.
    pub(super) const fn new(
        organization_id: String,
        people: Vec<String>,
        verified: Value,
        evidence: Value,
    ) -> Self {
        Self {
            organization_id,
            people,
            verified,
            evidence,
            phase: Phase::NextPerson,
        }
    }

    fn request_identity<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        user_id: String,
        committed: Commitments,
        concurrent_retries: u8,
    ) -> Result<SyncStepProgress<()>, SyncError> {
        let path = format!("/auth/user-identity/{user_id}");
        let (captured_pins, req) = if let Some(manifest) =
            deps.exec.transparency_manifest().cloned()
        {
            let (captured, header) = capture_global_transparency_request(deps.storage, &manifest)?;
            let req = deps.env.build_json_request_with_headers(
                HttpMethod::Get,
                &path,
                None,
                true,
                &[header],
            )?;
            (Some(Box::new(captured)), req)
        } else {
            let req = deps
                .env
                .build_json_request(HttpMethod::Get, &path, None, true)?;
            (None, req)
        };
        self.phase = Phase::AwaitIdentity {
            user_id,
            committed,
            captured_pins,
            concurrent_retries,
        };
        Ok(SyncStepProgress::NeedHttp(req))
    }

    pub(super) fn step<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<SyncStepProgress<()>, SyncError> {
        loop {
            match std::mem::replace(&mut self.phase, Phase::NextPerson) {
                Phase::NextPerson => {
                    let Some(user_id) = self.people.pop() else {
                        return Ok(SyncStepProgress::Done(()));
                    };
                    let origin = deps.env.api_origin;
                    if get_effective_user_identity_pin(
                        deps.storage,
                        origin,
                        Some(&self.organization_id),
                        &user_id,
                    )?
                    .is_some()
                    {
                        continue;
                    }
                    let committed = Commitments::of(
                        deps.storage,
                        deps.exec.group_policies(),
                        &self.organization_id,
                        &self.verified,
                        &self.evidence,
                        &user_id,
                    )?;
                    if committed.identities.is_empty() && committed.device_states.is_empty() {
                        return Err(SyncError::MissingPurgeProof);
                    }
                    validate_path_segment(&user_id, "userId")?;
                    return self.request_identity(deps, user_id, committed, 0);
                }
                Phase::AwaitIdentity {
                    user_id,
                    committed,
                    captured_pins,
                    concurrent_retries,
                } => {
                    if let Some(progress) = self.step_await_identity(
                        deps,
                        user_id,
                        committed,
                        captured_pins.as_deref(),
                        concurrent_retries,
                        incoming.take(),
                    )? {
                        return Ok(progress);
                    }
                }
                Phase::AwaitDevices {
                    pin,
                    committed,
                    pager,
                } => {
                    if let Some(req) =
                        self.step_await_devices(deps, pin, committed, pager, incoming.take())?
                    {
                        return Ok(SyncStepProgress::NeedHttp(req));
                    }
                }
            }
        }
    }

    fn step_await_identity<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        user_id: String,
        committed: Commitments,
        captured_pins: Option<&CapturedTransparencyPins>,
        concurrent_retries: u8,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<Option<SyncStepProgress<()>>, SyncError> {
        let raw = require_incoming_response(incoming, "purge_signer")?;
        let served = decode_step_json_response(raw).map_err(unproven_if_missing)?;
        let (pin, verified_pop) = verify_user_identity_response_with_pop(
            deps.env.api_origin,
            &user_id,
            &served,
            IdentityPinProvenance::Observed,
            deps.env.now_iso,
            ExpectedUserIdentityFingerprints::default(),
        )?;
        let (signing_pk, recovery_pk) = decode_pin_public_keys(&pin)?;
        let identity = user_identity_bundle_fingerprint(
            deps.env.api_origin,
            &user_id,
            &signing_pk,
            &recovery_pk,
        );
        let will_pin_now =
            !committed.identities.is_empty() && committed.identities.contains(&identity);
        if let Some(manifest) = deps.exec.transparency_manifest().cloned() {
            let captured = captured_pins.ok_or_else(|| {
                SyncError::protocol("purge signer identity missing captured transparency pins")
            })?;
            match enforce_root_identity_transparency_with_commit(
                deps.storage,
                &manifest,
                captured,
                deps.env.api_origin,
                Some(&self.organization_id),
                deps.env.now_iso,
                &verified_pop,
                &served,
                |tx| {
                    if will_pin_now {
                        let _ = upsert_org_observed_identity_pin(tx, &self.organization_id, &pin)?;
                    }
                    Ok(())
                },
            )? {
                TransparencyEnforcementOutcome::Committed { .. } => {
                    if will_pin_now {
                        return Ok(None);
                    }
                }
                TransparencyEnforcementOutcome::ConcurrentPinAdvance { moved_log_ids } => {
                    let mut retries = concurrent_retries;
                    advance_concurrent_pin_retry(
                        "auth.user_identity",
                        &mut retries,
                        &moved_log_ids,
                    )?;
                    return self
                        .request_identity(deps, user_id, committed, retries)
                        .map(Some);
                }
            }
        } else if will_pin_now {
            let _ = upsert_org_observed_identity_pin(deps.storage, &self.organization_id, &pin)?;
            return Ok(None);
        }
        if !committed.identities.is_empty() || committed.device_states.is_empty() {
            return Err(made_up());
        }
        let pager = DeviceChainPager::new(&user_id, 0);
        let path = pager.path();
        self.phase = Phase::AwaitDevices {
            pin: Box::new(pin),
            committed,
            pager,
        };
        deps.env
            .build_json_request(HttpMethod::Get, &path, None, true)
            .map(|req| Some(SyncStepProgress::NeedHttp(req)))
    }

    fn step_await_devices<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        pin: Box<TrustedUserIdentityPin>,
        committed: Commitments,
        mut pager: DeviceChainPager,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<Option<HttpRequest>, SyncError> {
        let raw = require_incoming_response(incoming, "purge_signer_devices")?;
        let page = decode_step_json_response(raw).map_err(unproven_if_missing)?;
        if !pager.add_page(&page)? {
            let path = pager.path();
            self.phase = Phase::AwaitDevices {
                pin,
                committed,
                pager,
            };
            return deps
                .env
                .build_json_request(HttpMethod::Get, &path, None, true)
                .map(Some);
        }
        let (signing_pk, recovery_pk) = decode_pin_public_keys(&pin)?;
        let devices = verify_chain_links(
            &SyncUserDeviceChainParams {
                user_id: &pin.user_id,
                root_signing_public_key: &signing_pk,
                root_recovery_public_key: &recovery_pk,
                starting_chain: None,
                now_iso: deps.env.now_iso,
            },
            &pager.fetched.links,
        )?;
        let mut states = devices.state_hashes.iter().map(|hash| hex_lower(hash));
        if !states.any(|state| committed.device_states.contains(&state)) {
            return Err(made_up());
        }
        let _ = upsert_org_observed_identity_pin(deps.storage, &self.organization_id, &pin)?;
        Ok(None)
    }
}

fn made_up() -> SyncError {
    contradiction(
        KeyingVerificationCode::HashMismatch,
        "a verified folder names another key for the person who signed it",
    )
}

/// Without the answer the proof is not proven, whoever is at fault.
fn unproven_if_missing(err: SyncError) -> SyncError {
    match err {
        SyncError::HttpStatus(http) if http.status == 404 => SyncError::MissingPurgeProof,
        err => err,
    }
}
