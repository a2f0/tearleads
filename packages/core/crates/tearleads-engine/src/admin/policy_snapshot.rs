//! Verified policy snapshots: parsed from a verified history, or read back from
//! the local cache to author the next policy on top of.

use std::collections::BTreeSet;

use tearleads_core::canonical::StringMap;

use serde_json::{Value, json};
use tearleads_client::ports::StoragePort;
use zeroize::Zeroizing;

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
use crate::sync::recipient_checkpoints::extract_member_identities;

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
    // The client reloads and tries again when an error says `stale`: the
    // directory may have moved on since the client loaded this policy.
    let summary =
        try_load_cached_principal_history(storage, principal_type, principal_id, state_hash)?
            .ok_or_else(|| {
                SyncError::Protocol(format!(
                    "the cached {principal_type} policy of {principal_id} is missing or stale"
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
pub(super) struct NextGroupPolicy<'a> {
    pub(super) head: &'a PrincipalHeadRef,
    pub(super) encapsulation_public_key: &'a str,
    pub(super) member_user_ids: &'a [String],
    pub(super) member_identities: StringMap<String>,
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
    parse_entries(val, "currentProjection", |entry| {
        let obj = req_obj(entry, "projection")?;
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
}

pub(super) fn parse_grant_entries(
    val: Option<&Value>,
) -> Result<Vec<PrincipalGrantEntry>, SyncError> {
    parse_entries(val, "currentGrants", |entry| {
        let obj = req_obj(entry, "grant")?;
        Ok(PrincipalGrantEntry {
            container_id: req_non_empty_str(obj, "containerId", "grant")?,
            access_level: req_non_empty_str(obj, "accessLevel", "grant")?,
        })
    })
}

fn parse_entries<T>(
    val: Option<&Value>,
    field: &str,
    parse: impl Fn(&Value) -> Result<T, SyncError>,
) -> Result<Vec<T>, SyncError> {
    val.and_then(Value::as_array)
        .ok_or_else(|| SyncError::Protocol(format!("policy bundle missing {field} array")))?
        .iter()
        .map(parse)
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
    let bundle = summary.current_bundle.as_ref();
    let named = extract_member_identities(bundle.and_then(|it| it.get("currentProjection")));
    let (head, enc_pk, member_user_ids, member_identities) = if let Some(next) = next {
        let _ = seen.insert(next.head.state_hash.clone());
        let _ = seen.insert(summary.head.state_hash.clone());
        historical_heads.push(HistoricalGroupPrincipalHead {
            version: summary.head.version,
            key_epoch: summary.head.key_epoch,
            state_hash: summary.head.state_hash.clone(),
            key_fingerprint: summary.head.key_fingerprint.clone(),
            member_user_ids: summary.member_user_ids.clone(),
            member_identities: named,
        });
        (
            next.head,
            next.encapsulation_public_key,
            next.member_user_ids,
            next.member_identities,
        )
    } else {
        let _ = seen.insert(summary.head.state_hash.clone());
        (
            &summary.head,
            summary.encapsulation_public_key.as_str(),
            summary.member_user_ids.as_slice(),
            named,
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
                member_identities: extract_member_identities(entry.get("projection")),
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
        member_identities,
        historical_heads,
    }
}

/// What a verified group policy lets its members open containers with.
#[must_use]
pub fn group_policy_ref(summary: &VerifiedPrincipalHistorySummary) -> GroupPrincipalPolicyRef {
    build_group_policy_ref(summary, None)
}

/// Loads the group policy that `loadPolicyHistory` or a commit left in the cache.
///
/// # Errors
/// Returns [`SyncError`] if the group's current policy is not cached under
/// `state_hash`, or no longer matches it.
pub fn load_cached_group_policy<S: StoragePort + ?Sized>(
    storage: &mut S,
    group_id: &str,
    state_hash: &str,
) -> Result<VerifiedPrincipalHistorySummary, SyncError> {
    Ok(load_cached_policy(storage, "group", group_id, state_hash)?.summary)
}

/// The group's secret key, if `keys` opens it, by the recipient key epoch of
/// its current state and of every earlier state that had the same key.
#[must_use]
pub fn opened_group_keys(
    summary: &VerifiedPrincipalHistorySummary,
    keys: &CallerUnwrapKeys,
) -> Vec<(String, Zeroizing<Vec<u8>>)> {
    parse_snapshot_from_summary(summary).map_or_else(
        |_| Vec::new(),
        |current| open_group_keys(&current, &group_policy_ref(summary), keys),
    )
}

/// The group's secret key, if `keys` holds or opens it, by the recipient key
/// epoch of every state in `policy` that has it: the next one when a commit
/// keeps the key, and the earlier ones that an older key wrap may name.
fn open_group_keys(
    current: &CurrentPrincipalPolicySnapshot,
    policy: &GroupPrincipalPolicyRef,
    keys: &CallerUnwrapKeys,
) -> Vec<(String, Zeroizing<Vec<u8>>)> {
    let head = &current.head;
    let epoch_id = |key_epoch, state_hash: &str| {
        derive_principal_recipient_key_epoch_id("group", &head.principal_id, key_epoch, state_hash)
    };
    let Some(secret) = keys
        .group_secret_keys_by_epoch_id
        .get(&epoch_id(head.key_epoch, &head.state_hash))
        .cloned()
        .or_else(|| unwrap_group_secret(current, keys))
    else {
        return Vec::new();
    };
    let newest = (
        policy.key_epoch,
        &policy.key_fingerprint,
        &policy.state_hash,
    );
    policy
        .historical_heads
        .iter()
        .map(|h| (h.key_epoch, &h.key_fingerprint, &h.state_hash))
        .chain(std::iter::once(newest))
        .filter(|(key_epoch, key_fingerprint, _)| {
            *key_epoch == head.key_epoch && **key_fingerprint == head.key_fingerprint
        })
        .map(|(key_epoch, _, state_hash)| (epoch_id(key_epoch, state_hash), secret.clone()))
        .collect()
}

fn unwrap_group_secret(
    snapshot: &CurrentPrincipalPolicySnapshot,
    keys: &CallerUnwrapKeys,
) -> Option<Zeroizing<Vec<u8>>> {
    snapshot.member_envelopes.iter().find_map(|env| {
        let secret_key = keys
            .user_secret_keys_by_fingerprint
            .get(&env.member_key_fingerprint)?;
        unwrap_principal_secret_with_key(
            &snapshot.member_envelopes,
            secret_key,
            &snapshot.encapsulation_public_key,
        )
        .ok()
    })
}

/// Files the keys [`open_group_keys`] opens with `caller_keys` beside them.
pub(super) fn file_group_keys(
    current: &CurrentPrincipalPolicySnapshot,
    policy: &GroupPrincipalPolicyRef,
    caller_keys: &mut CallerUnwrapKeys,
) {
    for (epoch_id, secret) in open_group_keys(current, policy, caller_keys) {
        let _ = caller_keys
            .group_secret_keys_by_epoch_id
            .insert(epoch_id, secret);
    }
}
