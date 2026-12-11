//! Per-state principal-policy signer resolution and device-chain monotonicity
//! enforcement (matching TypeScript `principalPolicySigners.ts`).

use std::collections::BTreeMap;

use serde_json::Value;
use tearleads_core::canonical::{ArtifactSigner, parse_artifact_signer};

use super::SyncError;
use super::document_sync_types::WriterKeyIdentity;
use super::executor_chains::TrustedUserChainHistory;
use super::principal_sync::PrincipalPolicySignerKey;

/// Resolves and validates the exact per-state [`PrincipalPolicySignerKey`] set
/// for every state in a fetched principal policy bundle (`previousStates` +
/// `currentState`), binding each state's `signerDeviceId` to the verified user
/// device chain and enforcing device-chain monotonicity across policy versions:
///
/// - `ArtifactSigner::Root` verifies ONLY against the user's root signing key
///   (a device key cannot pose as a root signer).
/// - `ArtifactSigner::Device { device_id, state_hash }` requires the device to
///   have been active at `state_hash` in the user's verified device chain.
/// - Ordered states (`version` ascending) enforce monotonicity: once an earlier
///   policy state cites a chain version `>= dev.removed_version`, no later
///   policy state may be signed by `dev`.
pub(super) fn resolve_policy_signers_for_bundle(
    bundle: &Value,
    signer_public_keys: &BTreeMap<WriterKeyIdentity, Vec<u8>>,
    histories: &BTreeMap<String, TrustedUserChainHistory>,
) -> Result<Vec<PrincipalPolicySignerKey>, SyncError> {
    let mut ordered_states: Vec<(u64, &Value)> = Vec::new();
    if let Some(prev_arr) = bundle.get("previousStates").and_then(Value::as_array) {
        for entry in prev_arr {
            let state = entry.get("state").ok_or_else(|| {
                SyncError::Protocol("policy previousStates entry missing state".to_owned())
            })?;
            let ver = req_state_version(state)?;
            ordered_states.push((ver, state));
        }
    }
    let cur_state = bundle
        .get("currentState")
        .ok_or_else(|| SyncError::Protocol("policy bundle missing currentState".to_owned()))?;
    let cur_ver = req_state_version(cur_state)?;
    ordered_states.push((cur_ver, cur_state));
    ordered_states.sort_by_key(|(ver, _)| *ver);

    let mut high_water_by_user: BTreeMap<&str, u64> = BTreeMap::new();
    let mut resolved: BTreeMap<(String, String), PrincipalPolicySignerKey> = BTreeMap::new();

    for (_ver, state) in ordered_states {
        let uid = req_state_str(state, "signerUserId")?;
        let device_id = req_state_str(state, "signerDeviceId")?;
        let fp = req_state_str(state, "signerUserKeyFingerprint")?;

        let pk = match parse_artifact_signer(device_id) {
            ArtifactSigner::Root => {
                resolve_root_policy_signer(uid, device_id, fp, signer_public_keys, histories)?
            }
            ArtifactSigner::Device {
                device_id: dev_id,
                state_hash,
            } => {
                let hist = histories.get(uid).ok_or_else(|| {
                    SyncError::Crypto(format!(
                        "policy state device signer {uid}/{device_id} lacks verified device chain"
                    ))
                })?;
                let (cited_ver, removed_ver, dev_pk) = hist
                    .resolve_device_citation(dev_id, state_hash, fp)
                    .ok_or_else(|| {
                        SyncError::Crypto(format!(
                            "policy state signer {uid}/{device_id} ({fp}) is not active at cited chain state"
                        ))
                    })?;
                if let Some(rem_ver) = removed_ver
                    && high_water_by_user.get(uid).is_some_and(|&hw| hw >= rem_ver)
                {
                    return Err(SyncError::Crypto(format!(
                        "policy state signer device {uid}/{dev_id} was already removed in an earlier policy state"
                    )));
                }
                let entry = high_water_by_user.entry(uid).or_insert(0);
                *entry = (*entry).max(cited_ver);
                dev_pk.to_vec()
            }
        };

        let key = (uid.to_owned(), fp.to_owned());
        let _ = resolved
            .entry(key)
            .or_insert_with(|| PrincipalPolicySignerKey {
                user_id: uid.to_owned(),
                signing_key_fingerprint: fp.to_owned(),
                signing_public_key: pk,
            });
    }

    Ok(resolved.into_values().collect())
}

fn resolve_root_policy_signer(
    uid: &str,
    device_id: &str,
    fp: &str,
    signer_public_keys: &BTreeMap<WriterKeyIdentity, Vec<u8>>,
    histories: &BTreeMap<String, TrustedUserChainHistory>,
) -> Result<Vec<u8>, SyncError> {
    if let Some(hist) = histories.get(uid) {
        let (root_fp, root_pk) = hist.root_signer();
        if root_fp != fp {
            return Err(SyncError::Crypto(format!(
                "policy state root signer {uid}/{device_id} fingerprint {fp} disagrees with root key {root_fp}"
            )));
        }
        return Ok(root_pk.to_vec());
    }
    if let Some(pk) = signer_public_keys.get(&WriterKeyIdentity::new(uid, device_id, fp)) {
        return Ok(pk.clone());
    }
    if let Some(pk) = signer_public_keys.get(&WriterKeyIdentity::new(uid, "root", fp)) {
        return Ok(pk.clone());
    }
    let root_label = format!("signing-key:{fp}");
    if let Some(pk) = signer_public_keys.get(&WriterKeyIdentity::new(uid, &root_label, fp)) {
        return Ok(pk.clone());
    }
    if parse_artifact_signer(device_id) == ArtifactSigner::Root
        && let Some((_, pk)) = signer_public_keys.iter().find(|(id, _)| {
            id.writer_user_id == uid
                && id.writer_key_fingerprint == fp
                && parse_artifact_signer(&id.writer_device_id) == ArtifactSigner::Root
        })
    {
        return Ok(pk.clone());
    }
    Err(SyncError::Crypto(format!(
        "missing trusted root policy signer key for {uid}/{device_id} ({fp})"
    )))
}

fn req_state_version(state: &Value) -> Result<u64, SyncError> {
    state
        .get("version")
        .and_then(Value::as_u64)
        .filter(|&v| v >= 1)
        .ok_or_else(|| SyncError::Protocol("policy state missing positive version".to_owned()))
}

fn req_state_str<'a>(state: &'a Value, field: &str) -> Result<&'a str, SyncError> {
    state
        .get(field)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| SyncError::Protocol(format!("policy state missing {field}")))
}
