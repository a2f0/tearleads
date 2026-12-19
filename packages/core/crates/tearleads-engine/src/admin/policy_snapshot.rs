//! Verified policy snapshots: parsed from a verified history, or read back from
//! the local cache to author the next policy on top of.

use std::collections::BTreeSet;

use serde_json::{Value, json};
use tearleads_client::ports::StoragePort;

use super::policy_history::VerifiedPrincipalHistorySummary;
use super::policy_history_bundle::try_load_cached_principal_history;
use super::policy_mutations::{
    CurrentPrincipalPolicySnapshot, PrincipalGrantEntry, PrincipalHeadRef, PrincipalMemberEnvelope,
    PrincipalProjectionEntry, compute_authored_policy_head, compute_policy_collection_roots,
    unwrap_principal_secret_with_key,
};
use super::wire::{req_non_empty_str, req_obj, req_u64};
use crate::sync::SyncError;
use crate::sync::crypto_kek_wrap::derive_principal_recipient_key_epoch_id;
use crate::sync::mutations::{
    CallerUnwrapKeys, GroupPrincipalPolicyRef, HistoricalGroupPrincipalHead,
};

/// A principal's current policy read back from the local cache.
pub(super) struct CachedPolicy {
    pub(super) summary: VerifiedPrincipalHistorySummary,
    pub(super) snapshot: CurrentPrincipalPolicySnapshot,
}

/// Loads the policy of a principal that `loadPolicyHistory` verified earlier.
///
/// The next policy copies this one's members, grants and envelopes and is then
/// signed, so each of them is checked against the principal and the state hash
/// the caller names before it is returned. The cache loader has checked the
/// payload and the envelopes against the state already.
///
/// The earlier states in `summary` are not checked again. `loadPolicyHistory`
/// walked their chain before it saved them, and after a commit the engine adds
/// only the state that the commit replaced.
pub(super) fn load_cached_policy<S: StoragePort + ?Sized>(
    storage: &mut S,
    principal_type: &str,
    principal_id: &str,
    state_hash: &str,
) -> Result<CachedPolicy, SyncError> {
    let summary =
        try_load_cached_principal_history(storage, principal_type, principal_id, state_hash)?
            .ok_or_else(|| {
                SyncError::Protocol(format!(
                    "no verified {principal_type} policy is cached for {principal_id}"
                ))
            })?;
    let snapshot = parse_snapshot_from_summary(&summary)?;
    if snapshot.head.principal_type != principal_type || snapshot.head.principal_id != principal_id
    {
        return Err(SyncError::protocol(
            "cached policy belongs to another principal",
        ));
    }
    let state = summary
        .current_bundle
        .as_ref()
        .and_then(|bundle| bundle.get("currentState"))
        .ok_or_else(|| SyncError::protocol("cached policy is missing its state"))?;
    if compute_authored_policy_head(&json!({ "state": state }))? != snapshot.head {
        return Err(SyncError::protocol(
            "cached policy state does not match its hash",
        ));
    }
    let (_, _, _, roots) = compute_policy_collection_roots(
        &snapshot.projection,
        &snapshot.grants,
        &snapshot.member_envelopes,
        &snapshot.payload_ciphertext,
    )?;
    let state = req_obj(state, "cached_policy.state")?;
    for (field, root) in [
        ("membershipRoot", &roots.membership_root),
        ("projectionRoot", &roots.projection_root),
        ("grantRoot", &roots.grant_root),
    ] {
        if req_non_empty_str(state, field, "cached_policy.state")? != *root {
            return Err(SyncError::Protocol(format!(
                "cached policy does not match its signed {field}"
            )));
        }
    }
    Ok(CachedPolicy { summary, snapshot })
}

/// The policy a commit is about to make current for a group.
#[derive(Clone, Copy)]
pub(super) struct NextGroupPolicy<'a> {
    pub(super) head: &'a PrincipalHeadRef,
    pub(super) encapsulation_public_key: &'a str,
    pub(super) member_user_ids: &'a [String],
}

pub(super) fn parse_snapshot_from_summary(
    summary: &VerifiedPrincipalHistorySummary,
) -> Result<CurrentPrincipalPolicySnapshot, SyncError> {
    let bundle = summary
        .current_bundle
        .as_ref()
        .ok_or_else(|| SyncError::protocol("verified policy summary missing currentBundle"))?;
    let payload_ciphertext = bundle
        .pointer("/currentPayload/ciphertext")
        .and_then(Value::as_str)
        .ok_or_else(|| SyncError::protocol("policy bundle missing currentPayload.ciphertext"))?
        .to_owned();
    Ok(CurrentPrincipalPolicySnapshot {
        head: summary.head.clone(),
        encapsulation_public_key: summary.encapsulation_public_key.clone(),
        payload_ciphertext,
        projection: parse_projection_entries(bundle.get("currentProjection"))?,
        grants: parse_grant_entries(bundle.get("currentGrants"))?,
        member_envelopes: parse_envelope_entries(bundle.get("currentMemberEnvelopes"))?,
    })
}

pub(super) fn parse_projection_entries(
    val: Option<&Value>,
) -> Result<Vec<PrincipalProjectionEntry>, SyncError> {
    let arr = val
        .and_then(Value::as_array)
        .ok_or_else(|| SyncError::protocol("policy bundle missing currentProjection array"))?;
    arr.iter()
        .map(|m| {
            let obj = req_obj(m, "projection")?;
            Ok(PrincipalProjectionEntry {
                user_id: req_non_empty_str(obj, "userId", "projection")?,
                role: req_non_empty_str(obj, "role", "projection")?,
                identity_bundle_fingerprint: req_non_empty_str(
                    obj,
                    "identityBundleFingerprint",
                    "projection",
                )?,
            })
        })
        .collect()
}

fn parse_grant_entries(val: Option<&Value>) -> Result<Vec<PrincipalGrantEntry>, SyncError> {
    let arr = val
        .and_then(Value::as_array)
        .ok_or_else(|| SyncError::protocol("policy bundle missing currentGrants array"))?;
    arr.iter()
        .map(|g| {
            let obj = req_obj(g, "grant")?;
            Ok(PrincipalGrantEntry {
                container_id: req_non_empty_str(obj, "containerId", "grant")?,
                access_level: req_non_empty_str(obj, "accessLevel", "grant")?,
            })
        })
        .collect()
}

fn parse_envelope_entries(val: Option<&Value>) -> Result<Vec<PrincipalMemberEnvelope>, SyncError> {
    let arr = val
        .and_then(|v| {
            v.get("envelopes")
                .and_then(Value::as_array)
                .or_else(|| v.as_array())
        })
        .ok_or_else(|| SyncError::protocol("policy bundle missing currentMemberEnvelopes"))?;
    arr.iter()
        .map(|e| {
            let obj = req_obj(e, "envelope")?;
            Ok(PrincipalMemberEnvelope {
                user_id: req_non_empty_str(obj, "userId", "envelope")?,
                user_device_state_hash: req_non_empty_str(obj, "userDeviceStateHash", "envelope")?,
                user_key_epoch: req_u64(obj, "userKeyEpoch", "envelope")?,
                member_key_fingerprint: req_non_empty_str(obj, "memberKeyFingerprint", "envelope")?,
                kem_cipher_text: req_non_empty_str(obj, "kemCipherText", "envelope")?,
                wrapped_key: req_non_empty_str(obj, "wrappedKey", "envelope")?,
            })
        })
        .collect()
}

pub(super) fn build_group_policy_ref(
    summary: &VerifiedPrincipalHistorySummary,
    next: Option<NextGroupPolicy<'_>>,
) -> GroupPrincipalPolicyRef {
    let mut historical_heads = Vec::new();
    let mut seen = BTreeSet::new();
    let (head, enc_pk, member_user_ids) = if let Some(next) = next {
        let _ = seen.insert(next.head.state_hash.clone());
        let _ = seen.insert(summary.head.state_hash.clone());
        historical_heads.push(HistoricalGroupPrincipalHead {
            version: summary.head.version,
            key_epoch: summary.head.key_epoch,
            state_hash: summary.head.state_hash.clone(),
            key_fingerprint: summary.head.key_fingerprint.clone(),
            member_user_ids: summary.member_user_ids.clone(),
        });
        (
            next.head,
            next.encapsulation_public_key,
            next.member_user_ids,
        )
    } else {
        let _ = seen.insert(summary.head.state_hash.clone());
        (
            &summary.head,
            summary.encapsulation_public_key.as_str(),
            summary.member_user_ids.as_slice(),
        )
    };
    for entry in &summary.authority_states {
        if let Some(h) = entry.get("head")
            && let (Some(ver), Some(ep), Some(sh), Some(fp)) = (
                h.get("version").and_then(Value::as_u64),
                h.get("keyEpoch").and_then(Value::as_u64),
                h.get("stateHash").and_then(Value::as_str),
                h.get("keyFingerprint").and_then(Value::as_str),
            )
            && seen.insert(sh.to_owned())
        {
            let member_user_ids = entry
                .get("projection")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|m| m.get("userId").and_then(Value::as_str).map(str::to_owned))
                        .collect()
                })
                .unwrap_or_default();
            historical_heads.push(HistoricalGroupPrincipalHead {
                version: ver,
                key_epoch: ep,
                state_hash: sh.to_owned(),
                key_fingerprint: fp.to_owned(),
                member_user_ids,
            });
        }
    }
    GroupPrincipalPolicyRef {
        principal_id: head.principal_id.clone(),
        version: head.version,
        key_epoch: head.key_epoch,
        state_hash: head.state_hash.clone(),
        key_fingerprint: head.key_fingerprint.clone(),
        encapsulation_public_key_b64: enc_pk.to_owned(),
        member_user_ids: member_user_ids.to_vec(),
        historical_heads,
    }
}

pub(super) fn unwrap_group_secret_into_caller_keys(
    snapshot: &CurrentPrincipalPolicySnapshot,
    caller_keys: &mut CallerUnwrapKeys,
) {
    let ep_id = derive_principal_recipient_key_epoch_id(
        "group",
        &snapshot.head.principal_id,
        snapshot.head.key_epoch,
        &snapshot.head.state_hash,
    );
    if caller_keys
        .group_secret_keys_by_epoch_id
        .contains_key(&ep_id)
    {
        return;
    }
    for env in &snapshot.member_envelopes {
        if let Some(sk) = caller_keys
            .user_secret_keys_by_fingerprint
            .get(&env.member_key_fingerprint)
            && let Ok(group_sk) = unwrap_principal_secret_with_key(
                &snapshot.member_envelopes,
                sk,
                &snapshot.encapsulation_public_key,
            )
        {
            let _ = caller_keys
                .group_secret_keys_by_epoch_id
                .insert(ep_id, group_sk);
            return;
        }
    }
}
