//! In-engine principal member-envelope re-wrapping (keeps enrolled device
//! ML-KEM secret keys inside Rust) and verified group policy/key warming into
//! `DefaultSyncLaneExecutor` after `loadPolicyHistory` and committed mutations.

use std::collections::BTreeSet;

use serde_json::{Value, json};
use tearleads_engine::admin::policy_history::VerifiedPrincipalHistorySummary;
use tearleads_engine::admin::policy_mutations::{
    MemberEncryptionTarget, PrincipalMemberEnvelope, unwrap_principal_secret_with_key,
    wrap_principal_secret_for_members,
};
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::crypto_kek_wrap::derive_principal_recipient_key_epoch_id;
use tearleads_engine::sync::executor::DefaultSyncLaneExecutor;
use tearleads_engine::sync::mutations::{
    CallerUnwrapKeys, GroupPrincipalPolicyRef, HistoricalGroupPrincipalHead,
};

#[cfg(test)]
use crate::commands::req_str;
use crate::commands_remote_containers::merge_caller_keys;
#[cfg(test)]
use crate::commands_remote_containers_parse::parse_caller_keys;
#[cfg(test)]
use crate::commands_remote_org_groups_parse::req_u64_field;
#[cfg(test)]
use crate::commands_remote_org_local::OrgWorkflowSpec;
pub(crate) use crate::commands_remote_org_policy_persist::persist_committed_group_policy_bundles;
use crate::host_bridge::{EngineHostCallbacks, HostRng};
#[cfg(test)]
use crate::remote_tape::req_b64_bytes;

#[cfg(test)]
pub(crate) fn parse_rewrap_envelopes_spec(
    params: &Value,
) -> Result<OrgWorkflowSpec, (&'static str, String)> {
    let expected_encapsulation_public_key =
        req_str(params, "expectedEncapsulationPublicKey")?.to_owned();
    let raw_envelopes = params
        .get("currentMemberEnvelopes")
        .and_then(Value::as_array)
        .ok_or_else(|| {
            (
                "invalid_params",
                "missing 'currentMemberEnvelopes' array".to_owned(),
            )
        })?;
    let mut current_member_envelopes = Vec::with_capacity(raw_envelopes.len());
    for env in raw_envelopes {
        current_member_envelopes.push(PrincipalMemberEnvelope {
            user_id: req_str(env, "userId")?.to_owned(),
            user_device_state_hash: req_str(env, "userDeviceStateHash")?.to_owned(),
            user_key_epoch: req_u64_field(env, "userKeyEpoch")?,
            member_key_fingerprint: req_str(env, "memberKeyFingerprint")?.to_owned(),
            kem_cipher_text: req_str(env, "kemCipherText")?.to_owned(),
            wrapped_key: req_str(env, "wrappedKey")?.to_owned(),
        });
    }
    let raw_targets = params
        .get("targets")
        .and_then(Value::as_array)
        .ok_or_else(|| crate::cmd_errors::err_msg("invalid_params", "missing 'targets' array"))?;
    let mut targets = Vec::with_capacity(raw_targets.len());
    for t in raw_targets {
        targets.push(MemberEncryptionTarget {
            user_id: req_str(t, "userId")?.to_owned(),
            user_device_state_hash: req_str(t, "userDeviceStateHash")?.to_owned(),
            user_key_epoch: req_u64_field(t, "userKeyEpoch")?,
            public_key: req_b64_bytes(t, "publicKeyBase64")?,
        });
    }
    let caller_keys = parse_caller_keys(params)?;
    Ok(OrgWorkflowSpec::RewrapPrincipalMemberEnvelopes {
        current_member_envelopes,
        expected_encapsulation_public_key,
        targets,
        caller_keys,
    })
}

fn try_unwrap_with_caller_keys(
    envelopes: &[PrincipalMemberEnvelope],
    expected_public_key_b64: &str,
    caller_keys: &CallerUnwrapKeys,
) -> Option<zeroize::Zeroizing<Vec<u8>>> {
    let mut tried = BTreeSet::new();
    for env in envelopes {
        if !tried.insert(env.member_key_fingerprint.as_str()) {
            continue;
        }
        let Some(sk) = caller_keys
            .user_secret_keys_by_fingerprint
            .get(&env.member_key_fingerprint)
        else {
            continue;
        };
        if let Ok(secret) = unwrap_principal_secret_with_key(envelopes, sk, expected_public_key_b64)
        {
            return Some(secret);
        }
    }
    None
}

#[inline(never)]
pub(crate) fn exec_rewrap_principal_member_envelopes<H: EngineHostCallbacks>(
    rng: &mut HostRng<'_, H>,
    fallback_keys: Option<&CallerUnwrapKeys>,
    current_member_envelopes: &[PrincipalMemberEnvelope],
    expected_encapsulation_public_key: &str,
    targets: &[MemberEncryptionTarget],
    explicit_caller_keys: &CallerUnwrapKeys,
) -> Result<(Value, Vec<&'static str>), SyncError> {
    let merged_keys = merge_caller_keys(explicit_caller_keys, fallback_keys);
    let Some(secret) = try_unwrap_with_caller_keys(
        current_member_envelopes,
        expected_encapsulation_public_key,
        &merged_keys,
    ) else {
        return Ok((json!({ "unwrapped": false, "envelopes": [] }), Vec::new()));
    };
    let wrapped = wrap_principal_secret_for_members(rng, &secret, targets)?;
    let encoded: Vec<Value> = wrapped
        .iter()
        .map(PrincipalMemberEnvelope::to_json)
        .collect();
    Ok((
        json!({ "unwrapped": true, "envelopes": encoded }),
        Vec::new(),
    ))
}

fn parse_envelopes_from_json(arr: &[Value]) -> Vec<PrincipalMemberEnvelope> {
    arr.iter()
        .filter_map(|e| {
            Some(PrincipalMemberEnvelope {
                user_id: e.get("userId")?.as_str()?.to_owned(),
                user_device_state_hash: e.get("userDeviceStateHash")?.as_str()?.to_owned(),
                user_key_epoch: e.get("userKeyEpoch")?.as_u64()?,
                member_key_fingerprint: e.get("memberKeyFingerprint")?.as_str()?.to_owned(),
                kem_cipher_text: e.get("kemCipherText")?.as_str()?.to_owned(),
                wrapped_key: e.get("wrappedKey")?.as_str()?.to_owned(),
            })
        })
        .collect()
}

fn parse_historical_heads_from_authority(
    authority_states: &[Value],
    current_state_hash: &str,
) -> Vec<HistoricalGroupPrincipalHead> {
    let mut out = Vec::new();
    for entry in authority_states {
        let Some(head) = entry.get("head") else {
            continue;
        };
        let (Some(version), Some(key_epoch), Some(state_hash), Some(key_fingerprint)) = (
            head.get("version").and_then(Value::as_u64),
            head.get("keyEpoch").and_then(Value::as_u64),
            head.get("stateHash").and_then(Value::as_str),
            head.get("keyFingerprint").and_then(Value::as_str),
        ) else {
            continue;
        };
        if state_hash == current_state_hash {
            continue;
        }
        let member_user_ids = entry
            .get("projection")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|m| m.get("userId").and_then(Value::as_str).map(str::to_owned))
                    .collect()
            })
            .unwrap_or_default();
        out.push(HistoricalGroupPrincipalHead {
            version,
            key_epoch,
            state_hash: state_hash.to_owned(),
            key_fingerprint: key_fingerprint.to_owned(),
            member_user_ids,
        });
    }
    out
}

/// Caches a verified group policy history (and unwrapped group secret key for
/// the current epoch plus any historical states sharing that key) onto `executor`.
pub(crate) fn warm_executor_from_verified_group_history(
    executor: &mut DefaultSyncLaneExecutor,
    principal_id: &str,
    summary: &VerifiedPrincipalHistorySummary,
) {
    let historical_heads =
        parse_historical_heads_from_authority(&summary.authority_states, &summary.head.state_hash);
    let policy_ref = GroupPrincipalPolicyRef {
        principal_id: principal_id.to_owned(),
        version: summary.head.version,
        key_epoch: summary.head.key_epoch,
        state_hash: summary.head.state_hash.clone(),
        key_fingerprint: summary.head.key_fingerprint.clone(),
        encapsulation_public_key_b64: summary.encapsulation_public_key.clone(),
        member_user_ids: summary.member_user_ids.clone(),
        historical_heads: historical_heads.clone(),
    };
    executor.merge_group_policy(policy_ref);

    let Some(envs_arr) = summary
        .current_bundle
        .as_ref()
        .and_then(|b| b.get("currentMemberEnvelopes"))
        .and_then(|v| {
            v.get("envelopes")
                .and_then(Value::as_array)
                .or_else(|| v.as_array())
        })
    else {
        return;
    };
    let envelopes = parse_envelopes_from_json(envs_arr);
    let Some(secret) = try_unwrap_with_caller_keys(
        &envelopes,
        &summary.encapsulation_public_key,
        executor.caller_keys(),
    ) else {
        return;
    };
    let current_ep_id = derive_principal_recipient_key_epoch_id(
        "group",
        principal_id,
        summary.head.key_epoch,
        &summary.head.state_hash,
    );
    let _ = executor
        .caller_keys_mut()
        .group_secret_keys_by_epoch_id
        .insert(current_ep_id, secret.clone());
    for hist in &historical_heads {
        if hist.key_epoch == summary.head.key_epoch
            && hist.key_fingerprint == summary.head.key_fingerprint
        {
            let hist_ep_id = derive_principal_recipient_key_epoch_id(
                "group",
                principal_id,
                hist.key_epoch,
                &hist.state_hash,
            );
            if !executor
                .caller_keys()
                .group_secret_keys_by_epoch_id
                .contains_key(&hist_ep_id)
            {
                let _ = executor
                    .caller_keys_mut()
                    .group_secret_keys_by_epoch_id
                    .insert(hist_ep_id, secret.clone());
            }
        }
    }
}

fn warm_single_committed_group_policy(
    executor: &mut DefaultSyncLaneExecutor,
    unwrap_keys: &CallerUnwrapKeys,
    req_pol: &Value,
    resp_pol: &Value,
) {
    let Some(state) = req_pol.get("state") else {
        return;
    };
    if state.get("principalType").and_then(Value::as_str) != Some("group") {
        return;
    }
    let (Some(pid), Some(version), Some(key_epoch), Some(key_fp), Some(enc_pk)) = (
        state.get("principalId").and_then(Value::as_str),
        state.get("version").and_then(Value::as_u64),
        state.get("keyEpoch").and_then(Value::as_u64),
        state.get("keyFingerprint").and_then(Value::as_str),
        state.get("encapsulationPublicKey").and_then(Value::as_str),
    ) else {
        return;
    };
    let Some(state_hash) = resp_pol
        .get("head")
        .and_then(|h| h.get("stateHash"))
        .and_then(Value::as_str)
        .or_else(|| {
            resp_pol
                .get("currentState")
                .and_then(|s| s.get("stateHash"))
                .and_then(Value::as_str)
        })
        .or_else(|| resp_pol.get("stateHash").and_then(Value::as_str))
    else {
        return;
    };
    let member_user_ids = req_pol
        .get("projection")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|m| m.get("userId").and_then(Value::as_str).map(str::to_owned))
                .collect()
        })
        .unwrap_or_default();
    executor.merge_group_policy(GroupPrincipalPolicyRef {
        principal_id: pid.to_owned(),
        version,
        key_epoch,
        state_hash: state_hash.to_owned(),
        key_fingerprint: key_fp.to_owned(),
        encapsulation_public_key_b64: enc_pk.to_owned(),
        member_user_ids,
        historical_heads: Vec::new(),
    });
    if let Some(envs_arr) = req_pol.get("memberEnvelopes").and_then(Value::as_array) {
        let envelopes = parse_envelopes_from_json(envs_arr);
        if let Some(secret) = try_unwrap_with_caller_keys(&envelopes, enc_pk, unwrap_keys) {
            let ep_id =
                derive_principal_recipient_key_epoch_id("group", pid, key_epoch, state_hash);
            let _ = executor
                .caller_keys_mut()
                .group_secret_keys_by_epoch_id
                .insert(ep_id, secret);
        }
    }
}

/// Caches committed `groupPolicy` / `memberPolicy` / `initialGroupPolicy`
/// heads and unwrapped caller group secret keys into `executor`.
pub(crate) fn warm_executor_from_committed_group_policies(
    executor: &mut DefaultSyncLaneExecutor,
    extra_keys: Option<&CallerUnwrapKeys>,
    request: &Value,
    response: &Value,
) {
    let unwrap_keys = match extra_keys {
        Some(extra) => merge_caller_keys(extra, Some(executor.caller_keys())),
        None => executor.caller_keys().clone(),
    };
    for (req_key, resp_key) in [
        ("memberPolicy", "memberPolicy"),
        ("groupPolicy", "groupPolicy"),
        ("initialGroupPolicy", "group"),
    ] {
        if let (Some(req_pol), Some(resp_pol)) = (request.get(req_key), response.get(resp_key)) {
            warm_single_committed_group_policy(executor, &unwrap_keys, req_pol, resp_pol);
        }
    }
}
