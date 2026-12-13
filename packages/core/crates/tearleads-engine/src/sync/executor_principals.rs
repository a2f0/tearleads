//! Automatic cryptographic warming of referenced `group` principal policies
//! and caller group ML-KEM-1024 unwrap keys from live container/document
//! writer projections (`GET /principals/group/{id}/policy`).

use std::collections::BTreeMap;

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::checkpoints::{
    advance_principal_policy_checkpoint, pin_principal_policy_owner,
};
use tearleads_client::repos::run_in_savepoint;
use tearleads_core::envelope::dek::{WrappedDekRef, unwrap_dek};
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_core::pqc::{
    ML_KEM1024_SECRET_KEY_BYTES, ml_kem1024_decapsulate, ml_kem1024_encapsulate,
};
use zeroize::Zeroizing;

use super::SyncError;
use super::crypto_kek_wrap::derive_principal_recipient_key_epoch_id;
use super::mutations::author::{GroupPrincipalPolicyRef, HistoricalGroupPrincipalHead};
use super::mutations::wraps::CallerUnwrapKeys;
use super::principal_sync::ExpectedPrincipalHead;

#[derive(Debug)]
pub(super) struct StagedPolicyCheckpoint {
    pub(super) principal_id: String,
    pub(super) organization_id: String,
    pub(super) version: i64,
    pub(super) state_hash: String,
}

/// Cryptographically verified group policies & unwrapped KEM keys staged in
/// memory until the citing container/document projection itself verifies, so a
/// forged projection can NEVER pin a group to an attacker-chosen organization.
#[derive(Default)]
pub(super) struct StagedGroupPolicyWarmup {
    pub(super) policies: BTreeMap<String, GroupPrincipalPolicyRef>,
    pub(super) group_secret_keys_by_epoch_id: BTreeMap<String, Zeroizing<Vec<u8>>>,
    pub(super) checkpoints: Vec<StagedPolicyCheckpoint>,
}

impl std::fmt::Debug for StagedGroupPolicyWarmup {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("StagedGroupPolicyWarmup")
            .field("policies", &self.policies.len())
            .field("group_keys", &self.group_secret_keys_by_epoch_id.len())
            .field("checkpoints", &self.checkpoints.len())
            .finish()
    }
}

/// Atomically commits staged group policy checkpoints (pinning organization
/// ownership ONLY after the citing projection has been cryptographically
/// verified) and merges verified group policies & KEM keys into the executor.
pub(super) fn commit_warmed_group_policies<S: StoragePort + ?Sized>(
    storage: &mut S,
    staged: StagedGroupPolicyWarmup,
    group_policies: &mut BTreeMap<String, GroupPrincipalPolicyRef>,
    caller_keys: &mut CallerUnwrapKeys,
    now_iso: &str,
) -> Result<(), SyncError> {
    if !staged.checkpoints.is_empty() {
        run_in_savepoint(storage, "commit_group_policies", |tx| {
            for cp in &staged.checkpoints {
                let _ =
                    pin_principal_policy_owner(tx, "group", &cp.principal_id, &cp.organization_id)?;
                let _ = advance_principal_policy_checkpoint(
                    tx,
                    "group",
                    &cp.principal_id,
                    &cp.organization_id,
                    cp.version,
                    &cp.state_hash,
                    now_iso,
                )?;
            }
            Ok(())
        })?;
    }
    group_policies.extend(staged.policies);
    caller_keys
        .group_secret_keys_by_epoch_id
        .extend(staged.group_secret_keys_by_epoch_id);
    Ok(())
}

pub(super) fn group_epoch_id(pid: &str, key_epoch: u64, state_hash: &str) -> String {
    derive_principal_recipient_key_epoch_id("group", pid, key_epoch, state_hash)
}

pub(super) fn policy_satisfies_target(
    group_policies: &BTreeMap<String, GroupPrincipalPolicyRef>,
    caller_keys: &CallerUnwrapKeys,
    target: &ExpectedPrincipalHead,
    author_user_id: &str,
) -> bool {
    let Some(existing) = group_policies.get(&target.principal_id) else {
        return false;
    };
    let (matched, caller_is_member) = if existing.version == target.version
        && existing.key_epoch == target.key_epoch
        && existing.state_hash == target.state_hash
        && existing.key_fingerprint == target.key_fingerprint
    {
        (
            true,
            existing.member_user_ids.iter().any(|u| u == author_user_id),
        )
    } else if let Some(hist) = existing.historical_heads.iter().find(|h| {
        h.version == target.version
            && h.key_epoch == target.key_epoch
            && h.state_hash == target.state_hash
            && h.key_fingerprint == target.key_fingerprint
    }) {
        (
            true,
            hist.member_user_ids.iter().any(|u| u == author_user_id),
        )
    } else {
        (false, false)
    };
    if !matched {
        return false;
    }
    if !caller_is_member {
        return true;
    }
    let epoch_id = group_epoch_id(&target.principal_id, target.key_epoch, &target.state_hash);
    caller_keys
        .group_secret_keys_by_epoch_id
        .contains_key(&epoch_id)
}

pub(super) fn parse_verified_group_policy_ref(
    bundle: &Value,
    expected_principal_id: &str,
) -> Result<GroupPrincipalPolicyRef, SyncError> {
    let cur = bundle
        .get("currentState")
        .ok_or_else(|| SyncError::Protocol("policy bundle missing currentState".to_owned()))?;
    let req_u64 = |k: &str| {
        cur.get(k)
            .and_then(Value::as_u64)
            .ok_or_else(|| SyncError::Protocol(format!("currentState missing {k}")))
    };
    let req_str = |k: &str| {
        cur.get(k)
            .and_then(Value::as_str)
            .map(str::to_owned)
            .ok_or_else(|| SyncError::Protocol(format!("currentState missing {k}")))
    };
    let mut historical_heads = Vec::new();
    if let Some(prev) = bundle.get("previousStates").and_then(Value::as_array) {
        for entry in prev {
            if let Some(st) = entry.get("state")
                && let (Some(ver), Some(ep), Some(sh), Some(fp)) = (
                    st.get("version").and_then(Value::as_u64),
                    st.get("keyEpoch").and_then(Value::as_u64),
                    st.get("stateHash").and_then(Value::as_str),
                    st.get("keyFingerprint").and_then(Value::as_str),
                )
            {
                historical_heads.push(HistoricalGroupPrincipalHead {
                    version: ver,
                    key_epoch: ep,
                    state_hash: sh.to_owned(),
                    key_fingerprint: fp.to_owned(),
                    member_user_ids: extract_projection_user_ids(entry.get("projection")),
                });
            }
        }
    }
    Ok(GroupPrincipalPolicyRef {
        principal_id: expected_principal_id.to_owned(),
        version: req_u64("version")?,
        key_epoch: req_u64("keyEpoch")?,
        state_hash: req_str("stateHash")?,
        key_fingerprint: req_str("keyFingerprint")?,
        encapsulation_public_key_b64: req_str("encapsulationPublicKey")?,
        member_user_ids: extract_projection_user_ids(bundle.get("currentProjection")),
        historical_heads,
    })
}

pub(super) fn extract_projection_user_ids(projection: Option<&Value>) -> Vec<String> {
    projection
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|m| m.get("userId").and_then(Value::as_str).map(str::to_owned))
                .collect()
        })
        .unwrap_or_default()
}

pub(super) fn unwrap_current_group_kem_key(
    bundle: &Value,
    policy: &GroupPrincipalPolicyRef,
    author_user_id: &str,
    caller_keys: &mut CallerUnwrapKeys,
) -> Result<(), SyncError> {
    if !policy.member_user_ids.iter().any(|u| u == author_user_id) {
        return Ok(());
    }
    let epoch_id = group_epoch_id(&policy.principal_id, policy.key_epoch, &policy.state_hash);
    if caller_keys
        .group_secret_keys_by_epoch_id
        .contains_key(&epoch_id)
    {
        return Ok(());
    }
    let Some(envs) = bundle.get("currentMemberEnvelopes").and_then(|v| {
        v.get("envelopes")
            .and_then(Value::as_array)
            .or_else(|| v.as_array())
    }) else {
        return Ok(());
    };
    if let Some(sk) = unwrap_matching_member_envelope(
        envs,
        author_user_id,
        &policy.encapsulation_public_key_b64,
        caller_keys,
    )? {
        let _ = caller_keys
            .group_secret_keys_by_epoch_id
            .insert(epoch_id, sk);
    }
    Ok(())
}

pub(super) fn unwrap_matching_member_envelope(
    envelopes: &[Value],
    author_user_id: &str,
    expected_public_key_b64: &str,
    caller_keys: &CallerUnwrapKeys,
) -> Result<Option<Zeroizing<Vec<u8>>>, SyncError> {
    let expected_pk = decode_canonical_base64(expected_public_key_b64).ok_or_else(|| {
        SyncError::Crypto("invalid base64 group encapsulationPublicKey".to_owned())
    })?;
    for env in envelopes {
        if env.get("userId").and_then(Value::as_str) != Some(author_user_id) {
            continue;
        }
        let (Some(fp), Some(kem_b64), Some(wk_b64)) = (
            env.get("memberKeyFingerprint").and_then(Value::as_str),
            env.get("kemCipherText").and_then(Value::as_str),
            env.get("wrappedKey").and_then(Value::as_str),
        ) else {
            continue;
        };
        let Some(user_sk) = caller_keys.user_secret_keys_by_fingerprint.get(fp) else {
            continue;
        };
        let kem_ct = decode_canonical_base64(kem_b64).ok_or_else(|| {
            SyncError::Crypto("invalid base64 memberEnvelope kemCipherText".to_owned())
        })?;
        let wrapped = decode_canonical_base64(wk_b64).ok_or_else(|| {
            SyncError::Crypto("invalid base64 memberEnvelope wrappedKey".to_owned())
        })?;
        let sk = unwrap_dek(
            vec![WrappedDekRef {
                key_fingerprint: fp,
                kem_ciphertext: &kem_ct,
                wrapped_key: &wrapped,
            }],
            user_sk,
        )
        .map_err(|err| SyncError::Crypto(format!("failed to unwrap group KEM key: {err:?}")))?;
        if sk.len() != ML_KEM1024_SECRET_KEY_BYTES {
            return Err(SyncError::Crypto(format!(
                "unwrapped group KEM key has invalid length {}",
                sk.len()
            )));
        }
        let (probe_ct, probe_ss) = ml_kem1024_encapsulate(&expected_pk, &[0x5A; 32])
            .map_err(|err| SyncError::Crypto(format!("group KEM probe encaps failed: {err}")))?;
        let recovered_ss =
            Zeroizing::new(ml_kem1024_decapsulate(&probe_ct, &sk).map_err(|err| {
                SyncError::Crypto(format!("group KEM probe decaps failed: {err}"))
            })?);
        if recovered_ss.as_slice() != probe_ss.as_slice() {
            return Err(SyncError::Crypto(
                "unwrapped group KEM secret key does not match signed encapsulationPublicKey"
                    .to_owned(),
            ));
        }
        return Ok(Some(sk));
    }
    Ok(None)
}
