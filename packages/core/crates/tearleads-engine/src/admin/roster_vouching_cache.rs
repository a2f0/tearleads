//! In-memory staged identity-pin and verified device-chain cache for
//! [`super::roster_vouching`]. Never writes to SQLite until vouching succeeds.

use std::sync::Arc;

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, TrustedUserIdentityPin, get_effective_user_identity_pin,
    upsert_org_observed_identity_pin,
};
use tearleads_client::repos::org_anchors::OrganizationFounderPin;
use tearleads_client::repos::run_in_savepoint;
use tearleads_core::canonical::{ArtifactSigner, StringMap, StringSet, parse_artifact_signer};
use tearleads_core::identity::user_identity_bundle_fingerprint;
use tearleads_core::keying::device::progress::HeldSigningKey;
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};

use super::http::AdminHttpClient;
use super::policy_history_walk::{HistoryWalkState, VerifiedPageSlice};
use super::policy_signer_identities::{
    authorizing_projection, external_authority_projections, projection_member,
};
use super::roster_vouching::{
    assert_admission_signer_matches, assert_identity_commitment, assert_member_fingerprint_matches,
};
use super::roster_vouching_session::{
    RosterAdmissionEnv, VerifiedExternalAuthority, VerifiedPolicyEntry,
};
use crate::sync::SyncError;
use crate::sync::auth::ExpectedUserIdentityFingerprints;
use crate::sync::device_chain_history::{
    StagedVerifiedDeviceChain, fetch_and_verify_staged_device_chain_history,
    fetch_user_identity_unpinned,
};
use crate::sync::principal_sync::PrincipalPolicySignerKey;

/// In-memory staged pin and verified device-chain cache. Never writes to SQLite
/// until [`Self::commit_staged_pins`] is explicitly called after vouching succeeds.
#[derive(Debug, Clone)]
pub(super) struct StagedAdmissionCache {
    api_origin: String,
    organization_id: String,
    now_iso: String,
    durable_pins: StringMap<Option<TrustedUserIdentityPin>>,
    staged_pins: StringMap<TrustedUserIdentityPin>,
    corroborated: StringSet,
    chains: StringMap<Option<Arc<StagedVerifiedDeviceChain>>>,
}

impl StagedAdmissionCache {
    pub(super) fn new(api_origin: String, organization_id: String, now_iso: String) -> Self {
        Self {
            api_origin,
            organization_id,
            now_iso,
            durable_pins: StringMap::new(),
            staged_pins: StringMap::new(),
            corroborated: StringSet::new(),
            chains: StringMap::new(),
        }
    }

    pub(super) fn api_origin(&self) -> &str {
        &self.api_origin
    }

    /// Loads `user_id`'s durable pin if present; otherwise fetches & stages it
    /// in memory (without writing `trusted_user_identity_pins` or
    /// `organization_observed_identity_pins`).
    pub(super) fn load_pin<S, H, K>(
        &mut self,
        storage: &mut S,
        client: &mut AdminHttpClient<'_, H, K>,
        user_id: &str,
    ) -> Result<Option<TrustedUserIdentityPin>, SyncError>
    where
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        K: ClockPort + ?Sized,
    {
        if let Some(pin) = self.known_pin(storage, user_id)? {
            return Ok(Some(pin));
        }
        let fetched = fetch_user_identity_unpinned(
            storage,
            client.as_sync_client_mut(),
            user_id,
            IdentityPinProvenance::Observed,
            &self.now_iso,
            ExpectedUserIdentityFingerprints::default(),
        )?;
        if let Some(ref pin) = fetched {
            let _ = self.staged_pins.insert(user_id.to_owned(), pin.clone());
        }
        Ok(fetched)
    }

    /// Loads or fetches-and-verifies `user_id`'s genesis-to-head device chain
    /// in memory against `pin`'s root keys without mutating SQLite checkpoints.
    pub(super) fn load_chain<S, H, K>(
        &mut self,
        storage: &mut S,
        client: &mut AdminHttpClient<'_, H, K>,
        user_id: &str,
        pin: &TrustedUserIdentityPin,
    ) -> Result<Option<&StagedVerifiedDeviceChain>, SyncError>
    where
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        K: ClockPort + ?Sized,
    {
        if !self.chains.contains_key(user_id) {
            let (root_sig, root_rec) = decode_pin_root_keys(pin)?;
            let fetched = fetch_and_verify_staged_device_chain_history(
                storage,
                client.as_sync_client_mut(),
                user_id,
                &root_sig,
                &root_rec,
                &self.now_iso,
            )?;
            let _ = self
                .chains
                .insert(user_id.to_owned(), fetched.map(Arc::new));
        }
        Ok(self.chains.get(user_id).and_then(Option::as_deref))
    }

    /// Spares the read of a chain that the caller verified against the durable pin.
    pub(super) fn know_chain(&mut self, user_id: &str, chain: StagedVerifiedDeviceChain) {
        let _ = self
            .chains
            .insert(user_id.to_owned(), Some(Arc::new(chain)));
    }

    /// Forgets identities that nobody vouched for, so that a later recipient's
    /// success does not pin them.
    pub(super) fn forget_staged(&mut self) {
        self.corroborated.clear();
        for user_id in std::mem::take(&mut self.staged_pins).keys() {
            let _ = self.chains.remove(user_id);
        }
    }

    pub(super) fn known_pin<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        user_id: &str,
    ) -> Result<Option<TrustedUserIdentityPin>, SyncError> {
        if let Some(cached) = self.durable_pins.get(user_id) {
            if let Some(pin) = cached {
                return Ok(Some(pin.clone()));
            }
        } else {
            let durable = get_effective_user_identity_pin(
                storage,
                &self.api_origin,
                Some(&self.organization_id),
                user_id,
            )?;
            let _ = self
                .durable_pins
                .insert(user_id.to_owned(), durable.clone());
            if let Some(pin) = durable {
                return Ok(Some(pin));
            }
        }
        Ok(self.staged_pins.get(user_id).cloned())
    }

    pub(super) fn has_verified_durable_pin<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        user_id: &str,
    ) -> Result<bool, SyncError> {
        Ok(self
            .known_pin(storage, user_id)?
            .is_some_and(|pin| pin.provenance >= IdentityPinProvenance::Link))
    }

    /// Marks an already-staged user as corroborated against a verified projection.
    pub(super) fn mark_corroborated(&mut self, user_id: &str) {
        if self.staged_pins.contains_key(user_id) {
            let _ = self.corroborated.insert(user_id.to_owned());
        }
    }

    pub(super) fn corroborated_user_ids(&self) -> Vec<String> {
        self.corroborated.iter().cloned().collect()
    }

    /// Records a vouched pin for commit unless a durable pin already exists.
    pub(super) fn record_corroborated_pin(&mut self, pin: &TrustedUserIdentityPin) {
        if self
            .durable_pins
            .get(&pin.user_id)
            .is_some_and(Option::is_some)
        {
            return;
        }
        if !self.staged_pins.contains_key(&pin.user_id) {
            let _ = self.staged_pins.insert(pin.user_id.clone(), pin.clone());
        }
        let _ = self.corroborated.insert(pin.user_id.clone());
    }

    /// Persists ONLY corroborated staged `Observed` pins atomically after vouching
    /// succeeds, and drops any uncorroborated staged identities.
    pub(super) fn commit_staged_pins<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
    ) -> Result<(), SyncError> {
        let to_commit: Vec<TrustedUserIdentityPin> = self
            .staged_pins
            .iter()
            .filter(|(uid, _)| self.corroborated.contains(uid.as_str()))
            .map(|(_, pin)| pin.clone())
            .collect();
        if to_commit.is_empty() {
            self.forget_staged();
            return Ok(());
        }
        let org_id = self.organization_id.clone();
        run_in_savepoint(storage, "commit_vouched_pins", |tx| {
            for pin in &to_commit {
                let _ = upsert_org_observed_identity_pin(tx, &org_id, pin)?;
            }
            Ok(())
        })?;
        for pin in to_commit {
            let user_id = pin.user_id.clone();
            let _ = self.staged_pins.remove(&user_id);
            let _ = self.durable_pins.insert(user_id, Some(pin));
        }
        self.forget_staged();
        Ok(())
    }
}

pub(super) use crate::sync::executor_peer_warmup::decode_pin_public_keys as decode_pin_root_keys;

/// The fingerprint of a pinned identity that identity links and signed policies name.
///
/// # Errors
/// Returns [`SyncError::Crypto`] if the pinned keys are not usable.
pub fn pin_bundle_fingerprint(
    api_origin: &str,
    pin: &TrustedUserIdentityPin,
) -> Result<String, SyncError> {
    let (signing_pk, recovery_pk) = decode_pin_root_keys(pin)?;
    Ok(user_identity_bundle_fingerprint(
        api_origin,
        &pin.user_id,
        &signing_pk,
        &recovery_pk,
    ))
}

/// Resolves signer keys for `slice.entries` into `signers`. Whenever an unpinned
/// signer appears in its authorizing projection (including cited `external_authority`)
/// or any projection across `walk.leaf_entries`, `slice.entries[..=idx]`, and
/// `external_authority`, enforces its committed `identityBundleFingerprint` before
/// trusting its server-served key.
pub(super) fn populate_staged_signers_for_entries<S, H, K>(
    env: &mut RosterAdmissionEnv<'_, '_, S, H, K>,
    signers: &mut Vec<PrincipalPolicySignerKey>,
    walk: &HistoryWalkState,
    slice: &VerifiedPageSlice,
    external_authority: Option<&VerifiedExternalAuthority>,
) -> Result<(), SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let prior_entries = &walk.leaf_entries;
    let entries = &slice.entries;
    let ext_val = external_authority.map(VerifiedExternalAuthority::as_value);
    let dedup_key = |uid: &str, fp: &str| format!("{}:{uid}:{fp}", uid.len());
    let mut existing: StringSet = signers
        .iter()
        .map(|s| dedup_key(&s.user_id, &s.signing_key_fingerprint))
        .collect();
    for (idx, entry) in entries.iter().enumerate() {
        let Some(state) = entry.get("state") else {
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
        let signer_key = dedup_key(uid, fp);
        let already_known = existing.contains(&signer_key);
        let pin = if already_known {
            env.cache.known_pin(env.storage, uid)?
        } else {
            env.cache.load_pin(env.storage, env.client, uid)?
        };
        let Some(pin) = pin else {
            continue;
        };
        if pin.provenance < IdentityPinProvenance::Link {
            let cites_ea = state.get("externalAuthority").is_some_and(Value::is_object);
            if cites_ea && ext_val.is_some() {
                let auth_member = authorizing_projection(prior_entries, entries, idx, ext_val)
                    .and_then(|proj| projection_member(proj, uid));
                let Some(member) = auth_member else {
                    return Err(SyncError::Keying(KeyingRefusal::verification(
                        KeyingVerificationCode::HashMismatch,
                        "Members external authority does not name signer",
                    )));
                };
                assert_member_fingerprint_matches(
                    env.cache.api_origin(),
                    member
                        .get("identityBundleFingerprint")
                        .and_then(Value::as_str),
                    &pin,
                )?;
            }
            for proj in prior_entries
                .iter()
                .map(|(_, entry)| entry)
                .chain(entries.iter().take(idx + 1))
                .filter_map(|e| e.get("projection"))
                .chain(external_authority_projections(ext_val))
            {
                if let Some(member) = projection_member(proj, uid) {
                    assert_member_fingerprint_matches(
                        env.cache.api_origin(),
                        member
                            .get("identityBundleFingerprint")
                            .and_then(Value::as_str),
                        &pin,
                    )?;
                }
            }
        }
        if already_known {
            continue;
        }
        let maybe_pk = match parse_artifact_signer(dev_id) {
            ArtifactSigner::Root if pin.signing_key_fingerprint == fp => {
                decode_pin_root_keys(&pin).ok().map(|(sig, _)| sig)
            }
            ArtifactSigner::Device {
                device_id,
                state_hash,
            } => env
                .cache
                .load_chain(env.storage, env.client, uid, &pin)?
                .and_then(|sc| {
                    let resolved = sc.history.resolve_signer(state_hash, device_id, fp).ok()?;
                    match sc.chain.devices.get(resolved.device)?.signing_public_key {
                        HeldSigningKey::Bytes(ref bytes) => Some(bytes.clone()),
                        _ => None,
                    }
                }),
            ArtifactSigner::Root => None,
        };
        if let Some(pk) = maybe_pk {
            let _ = existing.insert(signer_key);
            signers.push(PrincipalPolicySignerKey {
                user_id: uid.to_owned(),
                signing_key_fingerprint: fp.to_owned(),
                signing_public_key: pk,
            });
        }
    }
    Ok(())
}

/// Verifies that an organization's genesis policy entry matches `founder` for
/// both root-signed and device-signed genesis states, returning the founder's
/// verified `(user_id, root_signing_key_fingerprint)` anchor.
pub(super) fn verify_org_genesis_founder<S, H, K>(
    env: &mut RosterAdmissionEnv<'_, '_, S, H, K>,
    genesis_entry: Option<&VerifiedPolicyEntry>,
    founder: &OrganizationFounderPin,
) -> Result<(String, String), SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let equivocation = || {
        SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::Equivocation,
            "organization policy genesis disagrees with pinned founder",
        ))
    };
    let Some(entry) = genesis_entry else {
        return Err(equivocation());
    };
    let Some(state) = entry.state_opt() else {
        return Err(equivocation());
    };
    if state.signer_user_id_opt() != Some(founder.user_id.as_str())
        || state.state_hash_opt() != Some(founder.genesis_state_hash.as_str())
    {
        return Err(equivocation());
    }
    let Some(founder_pin) = env
        .cache
        .load_pin(env.storage, env.client, &founder.user_id)?
    else {
        return Err(equivocation());
    };
    if let Err(err) = assert_admission_signer_matches(env, state, &founder_pin) {
        return Err(match err {
            SyncError::Keying(_) | SyncError::Crypto(_) => equivocation(),
            other => other,
        });
    }
    let Some(member) = entry
        .projection_opt()
        .and_then(|proj| proj.find_member(&founder.user_id))
    else {
        return Err(equivocation());
    };
    if let Err(err) = assert_identity_commitment(env.cache.api_origin(), member, &founder_pin) {
        return Err(match err {
            SyncError::Keying(_) | SyncError::Crypto(_) => equivocation(),
            other => other,
        });
    }
    let signer_fp = state.signer_user_key_fingerprint_opt();
    let matches_pin = founder_pin.signing_key_fingerprint == founder.signing_key_fingerprint
        || signer_fp == Some(founder.signing_key_fingerprint.as_str());
    if !matches_pin {
        return Err(equivocation());
    }
    Ok((founder.user_id.clone(), founder_pin.signing_key_fingerprint))
}
