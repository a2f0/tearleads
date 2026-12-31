//! Signers that a policy history page needs and the caller did not supply.
//!
//! Pinned users' device chains sync directly via [`DeviceChainSyncStep`]. Unpinned
//! signers who are named by an authorizing projection (an anchored prior state or
//! verified `externalAuthority`) are fetched strictly into memory as
//! [`UnstoredIdentity`] values, checked against every authorizing projection after
//! signature verification, and committed atomically with the policy checkpoint.

use std::collections::VecDeque;

use serde_json::Value;
use tearleads_client::ports::{HttpHeader, StoragePort, TransparencyStepTape};
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, get_effective_user_identity_pin,
};
use tearleads_core::canonical::{ArtifactSigner, StringSet, parse_artifact_signer};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::transparency::TransparencyTrustManifest;

use super::policy_history::VerifiedPolicyAuthority;
use super::policy_history_walk::{HistoryWalkState, VerifiedPageSlice};
use super::policy_signer_identities::{
    add_device_signers, authorizing_projection, device_signed_users, knows_signer,
    pinned_chain_target, push_signer,
};
use crate::sync::auth::{
    ExpectedUserIdentityFingerprints, UserIdentityResponseWire,
    verify_user_identity_response_with_pop,
};
use crate::sync::device_chain_step::{DeviceChainPageWire, DeviceChainPager, DeviceChainSyncStep};
use crate::sync::named_identity::UnstoredIdentity;
use crate::sync::principal_sync::PrincipalPolicySignerKey;
use crate::sync::transparency_gate::{
    RootIdentityTransparencyCheck, TapeCapturedTransparency, TransparencyResponseWire,
    advance_concurrent_pin_retry, capture_global_transparency_request_with_tape,
    enforce_root_identity_transparency_with_tape,
};
use crate::sync::verified_read::{
    VerifiedReadCall, VerifiedReadProgress, VerifiedReadStep, as_certain_contradiction,
    take_read_response,
};
use crate::sync::vouched_users::of_devices;
use crate::sync::{SyncError, hex_lower, validate_path_segment};
use crate::transparency::TransparencyEnforcementOutcome;

struct WarmupTargets<'a> {
    signers: &'a mut Vec<PrincipalPolicySignerKey>,
    held: &'a mut Vec<UnstoredIdentity>,
    warmed_users: &'a mut StringSet,
}

enum HeldIdentityGate {
    Plain,
    Enforced {
        captured: Box<TapeCapturedTransparency>,
        header: HttpHeader,
        retries: u8,
    },
}

enum ActiveWarmup {
    PinnedChain {
        user_id: String,
        step: Box<DeviceChainSyncStep>,
    },
    HeldIdentity {
        user_id: String,
        gate: HeldIdentityGate,
    },
    HeldDevices {
        person: Box<UnstoredIdentity>,
        pager: DeviceChainPager,
    },
}

/// Signer identities and device chains still to read before a page's signatures
/// can be checked.
pub(super) struct SignerWarmup {
    organization_id: String,
    pub(super) page: VerifiedPageSlice,
    remaining: VecDeque<String>,
    needs_devices: StringSet,
    transparency_manifest: Option<TransparencyTrustManifest>,
    active: Option<ActiveWarmup>,
}

/// Context inputs for starting a [`SignerWarmup`] pass over a fetched page.
pub(super) struct SignerWarmupInput<'a> {
    pub(super) api_origin: &'a str,
    pub(super) organization_id: &'a str,
    pub(super) walk: &'a HistoryWalkState,
    pub(super) held: &'a [UnstoredIdentity],
    pub(super) warmed_users: &'a StringSet,
    pub(super) external_authority: Option<&'a VerifiedPolicyAuthority>,
    pub(super) transparency_manifest: Option<TransparencyTrustManifest>,
}

impl SignerWarmup {
    pub(super) fn begin<S: StoragePort + ?Sized>(
        storage: &mut S,
        input: &SignerWarmupInput<'_>,
        page: VerifiedPageSlice,
        signers: &mut Vec<PrincipalPolicySignerKey>,
    ) -> Self {
        add_pinned_root_signers(
            storage,
            input.api_origin,
            input.organization_id,
            &page,
            signers,
        );
        let remaining = collect_page_signer_candidates(storage, input, &page, signers);
        let needs_devices = device_signed_users(input.walk, &page);
        Self {
            organization_id: input.organization_id.to_owned(),
            page,
            remaining,
            needs_devices,
            transparency_manifest: input.transparency_manifest.clone(),
            active: None,
        }
    }

    pub(super) fn request_headers(&self) -> Vec<HttpHeader> {
        match &self.active {
            Some(ActiveWarmup::HeldIdentity {
                gate: HeldIdentityGate::Enforced { header, .. },
                ..
            }) => vec![header.clone()],
            _ => Vec::new(),
        }
    }

    fn begin_held_identity<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        user_id: String,
        retries: u8,
        tape: Option<&mut TransparencyStepTape>,
    ) -> Result<VerifiedReadProgress<()>, SyncError> {
        let path = format!("/auth/user-identity/{user_id}");
        let gate = if let Some(ref manifest) = self.transparency_manifest {
            let (captured, header) =
                capture_global_transparency_request_with_tape(storage, manifest, &path, tape)?;
            HeldIdentityGate::Enforced {
                captured: Box::new(captured),
                header,
                retries,
            }
        } else {
            HeldIdentityGate::Plain
        };
        self.active = Some(ActiveWarmup::HeldIdentity { user_id, gate });
        Ok(VerifiedReadProgress::Get(path))
    }

    fn start_next<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        api_origin: &str,
        held: &mut Vec<UnstoredIdentity>,
        warmed_users: &mut StringSet,
        tape: Option<&mut TransparencyStepTape>,
    ) -> Result<Option<VerifiedReadProgress<()>>, SyncError> {
        loop {
            let Some(user_id) = self.remaining.pop_front() else {
                return Ok(Some(VerifiedReadProgress::Done(())));
            };
            if let Some(target) =
                pinned_chain_target(storage, api_origin, &self.organization_id, &user_id)
            {
                let _ = warmed_users.insert(user_id.clone());
                self.active = Some(ActiveWarmup::PinnedChain {
                    user_id,
                    step: Box::new(DeviceChainSyncStep::new(target)),
                });
                return Ok(None);
            }
            if let Some(pos) = held.iter().position(|p| p.user_id() == user_id) {
                if held.get(pos).is_some_and(UnstoredIdentity::has_devices)
                    || !self.needs_devices.contains(&user_id)
                {
                    continue;
                }
                let _ = warmed_users.insert(user_id.clone());
                let person = Box::new(held.remove(pos));
                let pager = DeviceChainPager::new(&user_id, 0);
                let path = pager.path();
                self.active = Some(ActiveWarmup::HeldDevices { person, pager });
                return Ok(Some(VerifiedReadProgress::Get(path)));
            }
            return self
                .begin_held_identity(storage, user_id, 0, tape)
                .map(Some);
        }
    }

    fn step_held_identity<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        call: VerifiedReadCall<'_>,
        user_id: String,
        gate: HeldIdentityGate,
        targets: WarmupTargets<'_>,
    ) -> Result<Option<VerifiedReadProgress<()>>, SyncError> {
        let VerifiedReadCall {
            api_origin,
            now_iso,
            incoming,
            mut tape,
        } = call;
        let WarmupTargets {
            signers,
            held,
            warmed_users,
        } = targets;
        let body = match take_read_response(incoming) {
            Ok(val) => val,
            Err(err) if err.is_temporary() || matches!(err, SyncError::Keying(_)) => {
                return Err(err);
            }
            Err(_) => {
                let _ = warmed_users.insert(user_id);
                return Ok(None);
            }
        };
        let person = match gate {
            HeldIdentityGate::Plain => UnstoredIdentity::served_for_org(
                api_origin,
                Some(self.organization_id.clone()),
                &user_id,
                UserIdentityResponseWire::from_wire(&body),
                now_iso,
            )?,
            HeldIdentityGate::Enforced {
                captured,
                mut retries,
                ..
            } => {
                let (pin, verified_pop) = verify_user_identity_response_with_pop(
                    api_origin,
                    &user_id,
                    UserIdentityResponseWire::from_wire(&body),
                    IdentityPinProvenance::Observed,
                    now_iso,
                    ExpectedUserIdentityFingerprints::default(),
                )?;
                let manifest = self.transparency_manifest.as_ref().ok_or_else(|| {
                    SyncError::protocol("signer warmup proof phase missing manifest")
                })?;
                let check = RootIdentityTransparencyCheck {
                    manifest,
                    api_origin,
                    organization_id: Some(&self.organization_id),
                    now_iso,
                    verified_pop: &verified_pop,
                };
                match enforce_root_identity_transparency_with_tape(
                    storage,
                    &captured,
                    tape.as_deref_mut(),
                    &check,
                    TransparencyResponseWire::from_response(&body),
                    |_| Ok(()),
                )? {
                    TransparencyEnforcementOutcome::Committed { .. } => {
                        UnstoredIdentity::from_verified_pin(
                            Some(self.organization_id.clone()),
                            pin,
                        )?
                    }
                    TransparencyEnforcementOutcome::ConcurrentPinAdvance { moved_log_ids } => {
                        advance_concurrent_pin_retry(
                            "auth.user_identity",
                            &mut retries,
                            &moved_log_ids,
                        )?;
                        return self
                            .begin_held_identity(storage, user_id, retries, tape)
                            .map(Some);
                    }
                }
            }
        };
        push_signer(signers, person.root_signer_key());
        if self.needs_devices.contains(&user_id) {
            let _ = warmed_users.insert(user_id.clone());
            let pager = DeviceChainPager::new(&user_id, 0);
            let path = pager.path();
            self.active = Some(ActiveWarmup::HeldDevices {
                person: Box::new(person),
                pager,
            });
            return Ok(Some(VerifiedReadProgress::Get(path)));
        }
        held.push(person);
        Ok(None)
    }

    pub(super) fn step<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        call: VerifiedReadCall<'_>,
        signers: &mut Vec<PrincipalPolicySignerKey>,
        held: &mut Vec<UnstoredIdentity>,
        warmed_users: &mut StringSet,
    ) -> Result<VerifiedReadProgress<()>, SyncError> {
        let VerifiedReadCall {
            api_origin,
            now_iso,
            mut incoming,
            mut tape,
        } = call;
        loop {
            if self.active.is_none()
                && let Some(progress) =
                    self.start_next(storage, api_origin, held, warmed_users, tape.as_deref_mut())?
            {
                return Ok(progress);
            }
            match self.active.take() {
                None => {}
                Some(ActiveWarmup::PinnedChain { user_id, mut step }) => {
                    match step.step(storage, api_origin, now_iso, incoming.take()) {
                        Ok(VerifiedReadProgress::Get(path)) => {
                            self.active = Some(ActiveWarmup::PinnedChain { user_id, step });
                            return Ok(VerifiedReadProgress::Get(path));
                        }
                        Ok(VerifiedReadProgress::Done(synced)) => {
                            add_device_signers(signers, &user_id, &synced);
                        }
                        Err(err) => {
                            let err = as_certain_contradiction(err);
                            if err.is_temporary() || matches!(err, SyncError::Keying(_)) {
                                return Err(of_devices(&user_id, err));
                            }
                        }
                    }
                }
                Some(ActiveWarmup::HeldIdentity { user_id, gate }) => {
                    if let Some(progress) = self.step_held_identity(
                        storage,
                        VerifiedReadCall {
                            api_origin,
                            now_iso,
                            incoming: incoming.take(),
                            tape: tape.as_deref_mut(),
                        },
                        user_id,
                        gate,
                        WarmupTargets {
                            signers,
                            held,
                            warmed_users,
                        },
                    )? {
                        return Ok(progress);
                    }
                }
                Some(ActiveWarmup::HeldDevices {
                    mut person,
                    mut pager,
                }) => {
                    let is_last = match take_read_response(incoming.take()) {
                        Ok(body) => pager.add_page(DeviceChainPageWire::from_wire(&body))?,
                        Err(SyncError::HttpStatus(http))
                            if http.status == 404 && pager.is_at_first_page() =>
                        {
                            true
                        }
                        Err(err) if err.is_temporary() || matches!(err, SyncError::Keying(_)) => {
                            return Err(err);
                        }
                        Err(_) => {
                            held.push(*person);
                            continue;
                        }
                    };
                    if !is_last {
                        let path = pager.path();
                        self.active = Some(ActiveWarmup::HeldDevices { person, pager });
                        return Ok(VerifiedReadProgress::Get(path));
                    }
                    person.add_devices(pager.fetched)?;
                    if let Some(synced) = person.synced_devices() {
                        add_device_signers(signers, person.user_id(), synced);
                    }
                    held.push(*person);
                }
            }
        }
    }
}

/// Adds the pinned root key of every user who signed one of `page.entries` with it.
fn add_pinned_root_signers<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    organization_id: &str,
    page: &VerifiedPageSlice,
    signers: &mut Vec<PrincipalPolicySignerKey>,
) {
    for state in page.entries.iter().filter_map(|entry| entry.get("state")) {
        let text = |field| state.get(field).and_then(Value::as_str);
        let (Some(user_id), Some(device_id), Some(fingerprint)) = (
            text("signerUserId"),
            text("signerDeviceId"),
            text("signerUserKeyFingerprint"),
        ) else {
            continue;
        };
        if !matches!(parse_artifact_signer(device_id), ArtifactSigner::Root)
            || knows_signer(signers, user_id, fingerprint)
        {
            continue;
        }
        if let Some(target) = pinned_chain_target(storage, api_origin, organization_id, user_id)
            && hex_lower(&sha256_bytes(&target.root_signing_public_key)) == fingerprint
        {
            signers.push(PrincipalPolicySignerKey {
                user_id: user_id.to_owned(),
                signing_key_fingerprint: fingerprint.to_owned(),
                signing_public_key: target.root_signing_public_key,
            });
        }
    }
}

/// Collects pinned signers needing device chains plus unpinned signers that are
/// inductively named by an anchored prior state or verified `externalAuthority`.
fn collect_page_signer_candidates<S: StoragePort + ?Sized>(
    storage: &mut S,
    input: &SignerWarmupInput<'_>,
    page: &VerifiedPageSlice,
    signers: &[PrincipalPolicySignerKey],
) -> VecDeque<String> {
    let prior_entries = &input.walk.leaf_entries;
    let entries = &page.entries;
    let (api_origin, organization_id) = (input.api_origin, input.organization_id);
    let (held, warmed_users, external_authority) =
        (input.held, input.warmed_users, input.external_authority);
    let mut anchored: StringSet = signers.iter().map(|s| s.user_id.clone()).collect();
    for state in entries.iter().filter_map(|entry| entry.get("state")) {
        if let Some(uid) = state.get("signerUserId").and_then(Value::as_str)
            && !anchored.contains(uid)
            && matches!(
                get_effective_user_identity_pin(storage, api_origin, Some(organization_id), uid),
                Ok(Some(_))
            )
        {
            let _ = anchored.insert(uid.to_owned());
        }
    }
    let mut prev_anchored = !prior_entries.is_empty();
    let mut unanchored_unpinned = StringSet::new();
    let mut queued = StringSet::new();
    let mut missing = VecDeque::new();
    for (idx, entry) in entries.iter().enumerate() {
        let Some(state) = entry.get("state") else {
            prev_anchored = false;
            continue;
        };
        let (Some(uid), Some(dev_id), Some(fp)) = (
            state.get("signerUserId").and_then(Value::as_str),
            state.get("signerDeviceId").and_then(Value::as_str),
            state
                .get("signerUserKeyFingerprint")
                .and_then(Value::as_str),
        ) else {
            prev_anchored = false;
            continue;
        };
        let has_ea = state.get("externalAuthority").is_some_and(Value::is_object);
        let entry_anchored = if anchored.contains(uid) {
            true
        } else if !unanchored_unpinned.contains(uid)
            && (has_ea || prev_anchored)
            && authorizing_projection(input.walk, page, idx, external_authority)
                .is_some_and(|proj| proj.has_member(uid))
        {
            let _ = anchored.insert(uid.to_owned());
            true
        } else {
            let _ = unanchored_unpinned.insert(uid.to_owned());
            false
        };
        if entry_anchored
            && !warmed_users.contains(uid)
            && !knows_signer(signers, uid, fp)
            && validate_path_segment(uid, "userId").is_ok()
            && (!held.iter().any(|p| p.user_id() == uid)
                || matches!(parse_artifact_signer(dev_id), ArtifactSigner::Device { .. }))
            && queued.insert(uid.to_owned())
        {
            missing.push_back(uid.to_owned());
        }
        prev_anchored = entry_anchored;
    }
    missing
}
