//! Projection-commitment verification for unpinned principal policy signers.
//!
//! Shared by [`super::policy_history_step`] and [`super::roster_vouching_cache`]
//! so both enforce the same authorizing-projection and non-self-vouching rules.

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::identity_pins::{
    TrustedUserIdentityPin, get_effective_user_identity_pin,
};
use tearleads_core::canonical::{ArtifactSigner, StringSet, parse_artifact_signer};
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_core::keying::device::progress::HeldSigningKey;
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};

use super::policy_history::VerifiedPolicyAuthority;
use super::policy_history_walk::{HistoryWalkState, VerifiedPageSlice};
use super::roster_vouching::assert_identity_commitment;
use super::roster_vouching_cache::StagedAdmissionCache;
use super::roster_vouching_history::{
    VerifiedExternalAuthority, VerifiedMembersHistory, VerifiedPolicyEntry,
};
use crate::sync::SyncError;
use crate::sync::device_chain::SyncedUserDeviceChain;
use crate::sync::device_chain_step::DeviceChainTarget;
use crate::sync::named_identity::UnstoredIdentity;
use crate::sync::principal_sync::PrincipalPolicySignerKey;

pub(super) fn knows_signer(
    signers: &[PrincipalPolicySignerKey],
    user_id: &str,
    fingerprint: &str,
) -> bool {
    signers
        .iter()
        .any(|s| s.user_id == user_id && s.signing_key_fingerprint == fingerprint)
}

pub(super) fn push_signer(
    signers: &mut Vec<PrincipalPolicySignerKey>,
    key: PrincipalPolicySignerKey,
) {
    if !knows_signer(signers, &key.user_id, &key.signing_key_fingerprint) {
        signers.push(key);
    }
}

pub(super) fn pinned_chain_target<S: StoragePort + ?Sized>(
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

pub(super) fn add_device_signers(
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

pub(super) fn device_signed_users(walk: &HistoryWalkState, page: &VerifiedPageSlice) -> StringSet {
    walk.leaf_entries
        .iter()
        .map(|(_, entry)| entry)
        .chain(page.entries.iter())
        .filter_map(|entry| entry.get("state"))
        .filter_map(|state| {
            let uid = state.get("signerUserId").and_then(Value::as_str)?;
            let dev_id = state.get("signerDeviceId").and_then(Value::as_str)?;
            matches!(parse_artifact_signer(dev_id), ArtifactSigner::Device { .. })
                .then(|| uid.to_owned())
        })
        .collect()
}

/// Borrowed view of a policy projection array (unverified during warmup or
/// verified once walked).
#[derive(Clone, Copy)]
#[repr(transparent)]
pub(super) struct ProjectionView<'a>(pub(super) &'a Value);

/// Borrowed member entry inside a [`ProjectionView`].
#[derive(Clone, Copy)]
#[repr(transparent)]
pub(super) struct ProjectionMemberView<'a>(&'a Value);

impl<'a> ProjectionMemberView<'a> {
    pub(super) fn identity_bundle_fingerprint(self) -> Option<&'a str> {
        self.0
            .get("identityBundleFingerprint")
            .and_then(Value::as_str)
    }
}

impl<'a> ProjectionView<'a> {
    pub(super) fn has_member(self, user_id: &str) -> bool {
        self.find_member(user_id).is_some()
    }

    pub(super) fn find_member(self, user_id: &str) -> Option<ProjectionMemberView<'a>> {
        self.0
            .as_array()?
            .iter()
            .find(|m| m.get("userId").and_then(Value::as_str) == Some(user_id))
            .map(ProjectionMemberView)
    }

    pub(super) fn member_user_ids(self) -> Vec<String> {
        self.0
            .as_array()
            .map(|arr| {
                arr.iter()
                    .filter_map(|item| {
                        item.get("userId")
                            .and_then(Value::as_str)
                            .map(str::to_owned)
                    })
                    .collect()
            })
            .unwrap_or_default()
    }
}

/// Projections of all states inside a verified `externalAuthority`.
pub(super) fn external_authority_projections(
    external_authority: Option<&VerifiedPolicyAuthority>,
) -> impl Iterator<Item = ProjectionView<'_>> {
    external_authority
        .into_iter()
        .flat_map(VerifiedPolicyAuthority::projections)
        .map(ProjectionView)
}

/// Authorizing projection for `entry`: the cited `externalAuthority` state's
/// projection when `externalAuthority` is set, otherwise `prev_entry`'s projection.
/// Never returns `entry` itself, so genesis states cannot self-vouch.
fn entry_authorizing_projection<'a>(
    state: &'a serde_json::Map<String, Value>,
    prev_projection: Option<ProjectionView<'a>>,
    external_authority: Option<&'a VerifiedPolicyAuthority>,
) -> Option<ProjectionView<'a>> {
    if let Some(ea) = state.get("externalAuthority").filter(|v| v.is_object()) {
        let ea_hash = ea.get("stateHash").and_then(Value::as_str)?;
        let ea_ver = ea.get("version").and_then(Value::as_u64)?;
        return external_authority?
            .projection_for_head(ea_hash, ea_ver)
            .map(ProjectionView);
    }
    prev_projection
}

/// Authorizing projection for `page.entries[idx]` across `walk.leaf_entries` + `page.entries`.
pub(super) fn authorizing_projection<'a>(
    walk: &'a HistoryWalkState,
    page: &'a VerifiedPageSlice,
    idx: usize,
    external_authority: Option<&'a VerifiedPolicyAuthority>,
) -> Option<ProjectionView<'a>> {
    let state = page.entries.get(idx)?.get("state")?.as_object()?;
    let prev_projection = if idx > 0 {
        page.entries.get(idx - 1)
    } else {
        walk.leaf_entries.last().map(|(_, prev)| prev)
    }
    .and_then(|prev| prev.get("projection"))
    .map(ProjectionView);
    entry_authorizing_projection(state, prev_projection, external_authority)
}

/// Projections of all entries in `walk.leaf_entries` plus `page.entries[..=idx]`.
pub(super) fn walk_and_page_projections<'a>(
    walk: &'a HistoryWalkState,
    page: &'a VerifiedPageSlice,
    inclusive_end_idx: usize,
) -> impl Iterator<Item = ProjectionView<'a>> {
    walk.leaf_entries
        .iter()
        .map(|(_, entry)| entry)
        .chain(page.entries.iter().take(inclusive_end_idx + 1))
        .filter_map(|entry| entry.get("projection"))
        .map(ProjectionView)
}

/// Verifies every held (unpinned) signer against its authorizing projection, its
/// root/device signing key citation, and every verified projection in `walk`
/// or `external_authority` naming that signer.
///
/// Genesis entries (`idx == 0`, no `externalAuthority`) are exempt from requiring a
/// prior projection ONLY when the signing key or the signer's root key was already
/// supplied by the caller in `seed_signers`; root/device-chain authorization and
/// projection commitments are still verified below.
pub(super) fn check_held_signer_identities(
    held: &[UnstoredIdentity],
    walk: &HistoryWalkState,
    seed_signers: &[PrincipalPolicySignerKey],
    external_authority: Option<&VerifiedPolicyAuthority>,
) -> Result<(), SyncError> {
    if held.is_empty() {
        return Ok(());
    }
    let leaf_entries = &walk.leaf_entries;
    let mismatch = |uid: &str, detail: &str| {
        SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::HashMismatch,
            format!("the identity served for policy signer {uid} {detail}"),
        ))
    };
    for (idx, (_, entry)) in leaf_entries.iter().enumerate() {
        let Some(state) = entry.get("state").and_then(Value::as_object) else {
            continue;
        };
        let (Some(uid), Some(dev_id), Some(fp)) = (
            state.get("signerUserId").and_then(Value::as_str),
            state.get("signerDeviceId").and_then(Value::as_str),
            state
                .get("signerUserKeyFingerprint")
                .and_then(Value::as_str),
        ) else {
            continue;
        };
        let Some(person) = held.iter().find(|p| p.user_id() == uid) else {
            continue;
        };
        let cites_ea = state.get("externalAuthority").is_some_and(Value::is_object);
        let seeded_genesis = idx == 0
            && !cites_ea
            && (knows_signer(seed_signers, uid, fp)
                || knows_signer(seed_signers, uid, person.root_signing_key_fingerprint()));
        if !seeded_genesis {
            let prev_projection = idx
                .checked_sub(1)
                .and_then(|prev_idx| leaf_entries.get(prev_idx))
                .and_then(|(_, prev)| prev.get("projection"))
                .map(ProjectionView);
            let expected_fp =
                entry_authorizing_projection(state, prev_projection, external_authority)
                    .and_then(|proj| proj.find_member(uid))
                    .and_then(ProjectionMemberView::identity_bundle_fingerprint);
            if !expected_fp.is_some_and(|expected| person.matches_identity(expected)) {
                return Err(mismatch(uid, "does not match the authorizing policy"));
            }
        }
        let signer_valid = match parse_artifact_signer(dev_id) {
            ArtifactSigner::Root => person.root_signing_key_fingerprint() == fp,
            ArtifactSigner::Device {
                device_id,
                state_hash,
            } => person.resolves_device_signer(state_hash, device_id, fp),
        };
        if !signer_valid {
            return Err(mismatch(
                uid,
                "does not authorize the key that signed the policy",
            ));
        }
    }
    for person in held {
        let uid = person.user_id();
        for proj in leaf_entries
            .iter()
            .filter_map(|(_, e)| e.get("projection"))
            .map(ProjectionView)
            .chain(external_authority_projections(external_authority))
        {
            if let Some(member) = proj.find_member(uid)
                && !member
                    .identity_bundle_fingerprint()
                    .is_some_and(|fp| person.matches_identity(fp))
            {
                return Err(mismatch(uid, "disagrees with a verified policy projection"));
            }
        }
    }
    Ok(())
}

/// Retains only held signers who actually signed at least one entry in `walk`.
pub(super) fn retain_used_held_signers(held: &mut Vec<UnstoredIdentity>, walk: &HistoryWalkState) {
    let used: StringSet = walk
        .leaf_entries
        .iter()
        .filter_map(|(_, entry)| entry.pointer("/state/signerUserId")?.as_str())
        .map(str::to_owned)
        .collect();
    held.retain(|person| used.contains(person.user_id()));
}

/// Whether nobody who signed one of `page.entries` with a key that `signers` lacks is
/// pinned here or held from a vouched read. This install cannot check their
/// signatures then, which is no evidence against the server.
pub(super) fn lacks_only_unpinned_signers<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    organization_id: &str,
    page: &VerifiedPageSlice,
    signers: &[PrincipalPolicySignerKey],
    held: &[UnstoredIdentity],
) -> bool {
    let mut unknown = StringSet::new();
    for state in page.entries.iter().filter_map(|entry| entry.get("state")) {
        let (Some(uid), Some(fp)) = (
            state.get("signerUserId").and_then(Value::as_str),
            state
                .get("signerUserKeyFingerprint")
                .and_then(Value::as_str),
        ) else {
            continue;
        };
        if !knows_signer(signers, uid, fp) {
            let _ = unknown.insert(uid.to_owned());
        }
    }
    !unknown.is_empty()
        && unknown.iter().all(|user_id| {
            !held.iter().any(|p| p.user_id() == user_id)
                && matches!(
                    get_effective_user_identity_pin(
                        storage,
                        api_origin,
                        Some(organization_id),
                        user_id
                    ),
                    Ok(None)
                )
        })
}

/// Marks staged signers of `entries` as corroborated ONLY when they are inductively
/// named by an anchored prior state or an anchored `external_authority` state and
/// match its committed `identityBundleFingerprint`. Returns the state hashes of all
/// anchored entries.
fn corroborate_history_signers<S: StoragePort + ?Sized>(
    storage: &mut S,
    cache: &mut StagedAdmissionCache,
    entries: &[VerifiedPolicyEntry],
    external_authority: Option<&VerifiedExternalAuthority>,
    anchored_users: &mut StringSet,
    anchored_external_hashes: Option<&StringSet>,
) -> Result<StringSet, SyncError> {
    let mut anchored_hashes = StringSet::new();
    let mut prev_anchored = false;
    for (idx, entry) in entries.iter().enumerate() {
        let Some(state) = entry.state_opt() else {
            prev_anchored = false;
            continue;
        };
        let Some(uid) = state.signer_user_id_opt() else {
            prev_anchored = false;
            continue;
        };
        let entry_anchored = if anchored_users.contains(uid)
            || cache.has_verified_durable_pin(storage, uid)?
        {
            let _ = anchored_users.insert(uid.to_owned());
            true
        } else if let Some((ea_hash, ea_ver)) = state.external_authority_ref() {
            let ea_anchored = ea_hash
                .is_some_and(|h| anchored_external_hashes.is_some_and(|hashes| hashes.contains(h)));
            if ea_anchored
                && let Some(pin) = cache.known_pin(storage, uid)?
                && let Some(member) = ea_hash
                    .zip(ea_ver)
                    .and_then(|(hash, ver)| {
                        external_authority.and_then(|ea| ea.projection_for_head(hash, ver))
                    })
                    .and_then(|proj| proj.find_member(uid))
            {
                assert_identity_commitment(cache.api_origin(), member, &pin)?;
                cache.mark_corroborated(uid);
                let _ = anchored_users.insert(uid.to_owned());
                true
            } else {
                false
            }
        } else if idx > 0
            && prev_anchored
            && let Some(pin) = cache.known_pin(storage, uid)?
            && let Some(member) = entries
                .get(idx - 1)
                .and_then(VerifiedPolicyEntry::projection_opt)
                .and_then(|proj| proj.find_member(uid))
        {
            assert_identity_commitment(cache.api_origin(), member, &pin)?;
            cache.mark_corroborated(uid);
            let _ = anchored_users.insert(uid.to_owned());
            true
        } else {
            false
        };
        if entry_anchored && let Some(hash) = state.state_hash_opt() {
            let _ = anchored_hashes.insert(hash.to_owned());
        }
        prev_anchored = entry_anchored;
    }
    Ok(anchored_hashes)
}

/// Corroborates the vouched recipient chain and inductively anchored signers of
/// `members` (and its verified `Admins` external authority) before committing pins.
pub(super) fn corroborate_vouched_signers<S: StoragePort + ?Sized>(
    storage: &mut S,
    cache: &mut StagedAdmissionCache,
    members: &VerifiedMembersHistory,
    vouched_pins: &[TrustedUserIdentityPin],
) -> Result<(), SyncError> {
    let mut anchored = StringSet::new();
    if let Some((founder_uid, _)) = &members.verified_founder {
        let _ = anchored.insert(founder_uid.clone());
    }
    for pin in vouched_pins {
        cache.record_corroborated_pin(pin);
        let _ = anchored.insert(pin.user_id.clone());
    }
    let admins_anchored = match &members.admins_entries {
        Some(entries) => Some(corroborate_history_signers(
            storage,
            cache,
            entries,
            None,
            &mut anchored,
            None,
        )?),
        None => None,
    };
    let _ = corroborate_history_signers(
        storage,
        cache,
        &members.entries,
        members.external_authority.as_ref(),
        &mut anchored,
        admins_anchored.as_ref(),
    )?;
    for uid in cache.corroborated_user_ids() {
        let Some(pin) = cache.known_pin(storage, &uid)? else {
            continue;
        };
        for proj in members
            .entries
            .iter()
            .filter_map(VerifiedPolicyEntry::projection_opt)
            .chain(
                members
                    .external_authority
                    .iter()
                    .flat_map(VerifiedExternalAuthority::projections),
            )
        {
            if let Some(member) = proj.find_member(&uid) {
                assert_identity_commitment(cache.api_origin(), member, &pin)?;
            }
        }
    }
    Ok(())
}
