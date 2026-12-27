//! Signers that a policy history page needs and the caller did not supply.
//!
//! Pinned users' device chains sync directly via [`DeviceChainSyncStep`]. Unpinned
//! signers who are named by an authorizing projection (an anchored prior state or
//! verified `externalAuthority`) are fetched strictly into memory as
//! [`UnstoredIdentity`] values, checked against every authorizing projection after
//! signature verification, and committed atomically with the policy checkpoint.

use std::collections::VecDeque;

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::identity_pins::get_effective_user_identity_pin;
use tearleads_core::canonical::{ArtifactSigner, StringSet, parse_artifact_signer};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_core::keying::device::progress::HeldSigningKey;

use super::policy_history_walk::VerifiedPageSlice;
use super::policy_signer_identities::{authorizing_projection, knows_signer, projection_member};
use crate::sync::device_chain::SyncedUserDeviceChain;
use crate::sync::device_chain_step::{DeviceChainPager, DeviceChainSyncStep, DeviceChainTarget};
use crate::sync::named_identity::UnstoredIdentity;
use crate::sync::principal_sync::PrincipalPolicySignerKey;
use crate::sync::verified_read::{
    VerifiedReadProgress, VerifiedReadStep, as_certain_contradiction, take_read_response,
};
use crate::sync::vouched_users::of_devices;
use crate::sync::{SyncError, hex_lower, validate_path_segment};

enum ActiveWarmup {
    PinnedChain {
        user_id: String,
        step: Box<DeviceChainSyncStep>,
    },
    HeldIdentity {
        user_id: String,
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
    active: Option<ActiveWarmup>,
}

impl SignerWarmup {
    #[allow(clippy::too_many_arguments)]
    pub(super) fn begin<S: StoragePort + ?Sized>(
        storage: &mut S,
        api_origin: &str,
        organization_id: &str,
        prior_entries: &[(String, Value)],
        page: VerifiedPageSlice,
        signers: &mut Vec<PrincipalPolicySignerKey>,
        held: &[UnstoredIdentity],
        warmed_users: &StringSet,
        external_authority: Option<&Value>,
    ) -> Self {
        add_pinned_root_signers(storage, api_origin, organization_id, &page.entries, signers);
        let remaining = collect_page_signer_candidates(
            storage,
            api_origin,
            organization_id,
            prior_entries,
            &page.entries,
            signers,
            held,
            warmed_users,
            external_authority,
        );
        let needs_devices = device_signed_users(prior_entries, &page.entries);
        Self {
            organization_id: organization_id.to_owned(),
            page,
            remaining,
            needs_devices,
            active: None,
        }
    }

    fn start_next<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        api_origin: &str,
        held: &mut Vec<UnstoredIdentity>,
        warmed_users: &mut StringSet,
    ) -> Option<VerifiedReadProgress<()>> {
        loop {
            let Some(user_id) = self.remaining.pop_front() else {
                return Some(VerifiedReadProgress::Done(()));
            };
            if let Some(target) =
                pinned_chain_target(storage, api_origin, &self.organization_id, &user_id)
            {
                let _ = warmed_users.insert(user_id.clone());
                self.active = Some(ActiveWarmup::PinnedChain {
                    user_id,
                    step: Box::new(DeviceChainSyncStep::new(target)),
                });
                return None;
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
                return Some(VerifiedReadProgress::Get(path));
            }
            let path = format!("/auth/user-identity/{user_id}");
            self.active = Some(ActiveWarmup::HeldIdentity { user_id });
            return Some(VerifiedReadProgress::Get(path));
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn step<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        api_origin: &str,
        now_iso: &str,
        signers: &mut Vec<PrincipalPolicySignerKey>,
        held: &mut Vec<UnstoredIdentity>,
        warmed_users: &mut StringSet,
        mut incoming: Option<Result<Value, SyncError>>,
    ) -> Result<VerifiedReadProgress<()>, SyncError> {
        loop {
            if self.active.is_none()
                && let Some(progress) = self.start_next(storage, api_origin, held, warmed_users)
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
                Some(ActiveWarmup::HeldIdentity { user_id }) => {
                    let body = match take_read_response(incoming.take()) {
                        Ok(val) => val,
                        Err(err) if err.is_temporary() || matches!(err, SyncError::Keying(_)) => {
                            return Err(err);
                        }
                        Err(_) => {
                            let _ = warmed_users.insert(user_id);
                            continue;
                        }
                    };
                    let person = UnstoredIdentity::served_for_org(
                        api_origin,
                        Some(self.organization_id.clone()),
                        &user_id,
                        &body,
                        now_iso,
                    )?;
                    push_signer(signers, person.root_signer_key());
                    if self.needs_devices.contains(&user_id) {
                        let _ = warmed_users.insert(user_id.clone());
                        let pager = DeviceChainPager::new(&user_id, 0);
                        let path = pager.path();
                        self.active = Some(ActiveWarmup::HeldDevices {
                            person: Box::new(person),
                            pager,
                        });
                        return Ok(VerifiedReadProgress::Get(path));
                    }
                    held.push(person);
                }
                Some(ActiveWarmup::HeldDevices {
                    mut person,
                    mut pager,
                }) => {
                    let is_last = match take_read_response(incoming.take()) {
                        Ok(body) => pager.add_page(&body)?,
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

/// Adds the pinned root key of every user who signed one of `entries` with it.
fn add_pinned_root_signers<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    organization_id: &str,
    entries: &[Value],
    signers: &mut Vec<PrincipalPolicySignerKey>,
) {
    for state in entries.iter().filter_map(|entry| entry.get("state")) {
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

fn push_signer(signers: &mut Vec<PrincipalPolicySignerKey>, key: PrincipalPolicySignerKey) {
    if !knows_signer(signers, &key.user_id, &key.signing_key_fingerprint) {
        signers.push(key);
    }
}

fn device_signed_users(prior_entries: &[(String, Value)], entries: &[Value]) -> StringSet {
    prior_entries
        .iter()
        .map(|(_, entry)| entry)
        .chain(entries.iter())
        .filter_map(|entry| entry.get("state"))
        .filter_map(|state| {
            let uid = state.get("signerUserId").and_then(Value::as_str)?;
            let dev_id = state.get("signerDeviceId").and_then(Value::as_str)?;
            matches!(parse_artifact_signer(dev_id), ArtifactSigner::Device { .. })
                .then(|| uid.to_owned())
        })
        .collect()
}

/// Collects pinned signers needing device chains plus unpinned signers that are
/// inductively named by an anchored prior state or verified `externalAuthority`.
#[allow(clippy::too_many_arguments)]
fn collect_page_signer_candidates<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    organization_id: &str,
    prior_entries: &[(String, Value)],
    entries: &[Value],
    signers: &[PrincipalPolicySignerKey],
    held: &[UnstoredIdentity],
    warmed_users: &StringSet,
    external_authority: Option<&Value>,
) -> VecDeque<String> {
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
            && authorizing_projection(prior_entries, entries, idx, external_authority)
                .is_some_and(|proj| projection_member(proj, uid).is_some())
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

fn pinned_chain_target<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    organization_id: &str,
    user_id: &str,
) -> Option<DeviceChainTarget> {
    let pin = get_effective_user_identity_pin(storage, api_origin, Some(organization_id), user_id)
        .ok()??;
    Some(DeviceChainTarget {
        organization_id: Some(organization_id.to_owned()),
        user_id: user_id.to_owned(),
        root_signing_public_key: decode_canonical_base64(&pin.signing_public_key)?,
        root_recovery_public_key: decode_canonical_base64(&pin.encapsulation_public_key)?,
        starting_chain: None,
    })
}

fn add_device_signers(
    signers: &mut Vec<PrincipalPolicySignerKey>,
    user_id: &str,
    synced: &SyncedUserDeviceChain,
) {
    for device in &synced.chain.devices {
        if let HeldSigningKey::Bytes(ref public_key) = device.signing_public_key
            && !knows_signer(signers, user_id, &device.signing_key_fingerprint)
        {
            signers.push(PrincipalPolicySignerKey {
                user_id: user_id.to_owned(),
                signing_key_fingerprint: device.signing_key_fingerprint.clone(),
                signing_public_key: public_key.clone(),
            });
        }
    }
}
