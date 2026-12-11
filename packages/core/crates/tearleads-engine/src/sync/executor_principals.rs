//! Automatic cryptographic warming of referenced `group` principal policies
//! and caller group ML-KEM-1024 unwrap keys from live container/document
//! writer projections (`GET /principals/group/{id}/policy`).

use std::collections::{BTreeMap, BTreeSet};

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_client::repos::checkpoints::{
    advance_principal_policy_checkpoint, pin_principal_policy_owner,
};
use tearleads_core::envelope::dek::{WrappedDekRef, unwrap_dek};
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_core::pqc::{
    ML_KEM1024_SECRET_KEY_BYTES, ml_kem1024_decapsulate, ml_kem1024_encapsulate,
};
use zeroize::Zeroizing;

use super::crypto_kek_wrap::derive_principal_recipient_key_epoch_id;
use super::document_sync_types::WriterKeyIdentity;
use super::executor_chains::TrustedUserChainHistory;
use super::executor_principal_signers::resolve_policy_signers_for_bundle;
use super::http::SyncHttpClient;
use super::mutations::author::{GroupPrincipalPolicyRef, HistoricalGroupPrincipalHead};
use super::mutations::wraps::CallerUnwrapKeys;
use super::principal_sync::{
    ExpectedPrincipalHead, fetch_principal_member_envelopes, verify_principal_policy_bundle_json,
};
use super::{SyncError, validate_path_segment};

#[derive(Clone)]
struct ReferencedGroupTarget {
    organization_id: String,
    head: ExpectedPrincipalHead,
}

/// Fetches, cryptographically verifies, checkpoints, and caches every `group`
/// principal policy cited in `projection`'s manifest bundles (plus unwraps the
/// caller's group ML-KEM-1024 secret key whenever the caller is a member).
#[allow(clippy::too_many_arguments)]
pub(super) fn warm_referenced_group_policies_for_projection<S, H, K>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    projection: &Value,
    author_user_id: &str,
    signer_public_keys: &BTreeMap<WriterKeyIdentity, Vec<u8>>,
    histories: &BTreeMap<String, TrustedUserChainHistory>,
    group_policies: &mut BTreeMap<String, GroupPrincipalPolicyRef>,
    caller_keys: &mut CallerUnwrapKeys,
    now_iso: &str,
) -> Result<(), SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let mut targets = Vec::new();
    collect_projection_group_refs(projection, &mut targets);
    if targets.is_empty() {
        return Ok(());
    }
    let mut seen = BTreeSet::new();
    for target in &targets {
        let dedup = (
            target.head.principal_id.clone(),
            target.head.version,
            target.head.state_hash.clone(),
        );
        if !seen.insert(dedup)
            || policy_satisfies_target(group_policies, caller_keys, &target.head, author_user_id)
        {
            continue;
        }
        let pid = &target.head.principal_id;
        validate_path_segment(pid, "principalId")?;
        let existing_cp =
            pin_principal_policy_owner(storage, "group", pid, &target.organization_id)?;
        let bundle = client.get_json(&format!("/principals/group/{pid}/policy"), true)?;
        if bundle.get("unchanged").and_then(Value::as_bool) == Some(true) {
            return Err(SyncError::Protocol(
                "server returned unchanged: true for an unconditional group policy request"
                    .to_owned(),
            ));
        }
        let signers = resolve_policy_signers_for_bundle(&bundle, signer_public_keys, histories)?;
        let head = verify_principal_policy_bundle_json(
            &bundle,
            &signers,
            None,
            Some(&target.head),
            &existing_cp,
        )?;
        let ver_i64 = i64::try_from(head.version)
            .map_err(|_| SyncError::Protocol("principal policy version exceeds i64".to_owned()))?;
        let _ = advance_principal_policy_checkpoint(
            storage,
            "group",
            pid,
            &target.organization_id,
            ver_i64,
            &head.state_hash,
            now_iso,
        )?;
        let policy_ref = parse_verified_group_policy_ref(&bundle, &head.principal_id)?;
        unwrap_current_group_kem_key(&bundle, &policy_ref, author_user_id, caller_keys)?;
        if target.head.state_hash != policy_ref.state_hash
            || target.head.key_epoch != policy_ref.key_epoch
        {
            try_unwrap_historical_group_kem_key(
                client,
                &bundle,
                &target.head,
                author_user_id,
                caller_keys,
            )?;
        }
        let _ = group_policies.insert(policy_ref.principal_id.clone(), policy_ref);
    }
    Ok(())
}

fn group_epoch_id(pid: &str, key_epoch: u64, state_hash: &str) -> String {
    derive_principal_recipient_key_epoch_id("group", pid, key_epoch, state_hash)
}

fn policy_satisfies_target(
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

fn collect_projection_group_refs(projection: &Value, out: &mut Vec<ReferencedGroupTarget>) {
    let top_org = projection.get("organizationId").and_then(Value::as_str);
    let mut visit_array = |arr: Option<&Vec<Value>>| {
        for bundle in arr.into_iter().flatten() {
            collect_bundle_group_refs(bundle, top_org, out);
        }
    };
    for field in [
        "path",
        "documentManifestHistory",
        "documentContainerManifestHistory",
    ] {
        visit_array(projection.get(field).and_then(Value::as_array));
    }
    for level in projection
        .get("containerKeks")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        visit_array(
            level
                .get("containerManifestHistory")
                .and_then(Value::as_array),
        );
    }
    for p in projection
        .get("linkedContainerPublicPaths")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        visit_array(p.get("path").and_then(Value::as_array));
    }
    if let Some(m) = projection.get("documentManifest") {
        collect_bundle_group_refs(m, top_org, out);
    }
    for p in projection
        .get("authorizingContainerPaths")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        collect_projection_group_refs(p, out);
    }
}

fn collect_bundle_group_refs(
    bundle: &Value,
    fallback_org: Option<&str>,
    out: &mut Vec<ReferencedGroupTarget>,
) {
    let org_id = bundle
        .get("manifest")
        .and_then(|m| m.get("state"))
        .and_then(|s| s.get("organizationId"))
        .and_then(Value::as_str)
        .or_else(|| {
            bundle
                .get("event")
                .and_then(|e| e.get("event"))
                .and_then(|e| e.get("organizationId"))
                .and_then(Value::as_str)
        })
        .or(fallback_org);
    let Some(org_id) = org_id else {
        return;
    };
    let sources = [
        bundle
            .get("manifest")
            .and_then(|m| m.get("state"))
            .and_then(|s| s.get("referencedPrincipalHeads")),
        bundle
            .get("event")
            .and_then(|e| e.get("body"))
            .and_then(|b| b.get("referencedPrincipalHeads")),
    ];
    for arr in sources.into_iter().flatten().filter_map(Value::as_array) {
        for h in arr {
            if h.get("principalType").and_then(Value::as_str) != Some("group") {
                continue;
            }
            let (Some(pid), Some(ver), Some(ep), Some(fp), Some(sh)) = (
                h.get("principalId").and_then(Value::as_str),
                h.get("version").and_then(Value::as_u64),
                h.get("keyEpoch").and_then(Value::as_u64),
                h.get("keyFingerprint").and_then(Value::as_str),
                h.get("stateHash").and_then(Value::as_str),
            ) else {
                continue;
            };
            out.push(ReferencedGroupTarget {
                organization_id: org_id.to_owned(),
                head: ExpectedPrincipalHead {
                    principal_type: "group".to_owned(),
                    principal_id: pid.to_owned(),
                    version: ver,
                    key_epoch: ep,
                    key_fingerprint: fp.to_owned(),
                    state_hash: sh.to_owned(),
                },
            });
        }
    }
}

fn parse_verified_group_policy_ref(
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

fn extract_projection_user_ids(projection: Option<&Value>) -> Vec<String> {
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

fn try_unwrap_historical_group_kem_key<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    client: &mut SyncHttpClient<'_, H, K>,
    bundle: &Value,
    target: &ExpectedPrincipalHead,
    author_user_id: &str,
    caller_keys: &mut CallerUnwrapKeys,
) -> Result<(), SyncError> {
    let epoch_id = group_epoch_id(&target.principal_id, target.key_epoch, &target.state_hash);
    if caller_keys
        .group_secret_keys_by_epoch_id
        .contains_key(&epoch_id)
    {
        return Ok(());
    }
    let Some(entry) = bundle
        .get("previousStates")
        .and_then(Value::as_array)
        .and_then(|prev| {
            prev.iter().find(|e| {
                e.get("state")
                    .and_then(|s| s.get("stateHash"))
                    .and_then(Value::as_str)
                    == Some(target.state_hash.as_str())
            })
        })
    else {
        return Ok(());
    };
    if !extract_projection_user_ids(entry.get("projection"))
        .iter()
        .any(|u| u == author_user_id)
    {
        return Ok(());
    }
    let Some(st) = entry.get("state") else {
        return Ok(());
    };
    let (Some(root), Some(enc_pk_b64)) = (
        st.get("memberEnvelopesRoot").and_then(Value::as_str),
        st.get("encapsulationPublicKey").and_then(Value::as_str),
    ) else {
        return Ok(());
    };
    let resp = fetch_principal_member_envelopes(
        client,
        "group",
        &target.principal_id,
        target.key_epoch,
        &target.state_hash,
        root,
    )?;
    if let Some(envs) = resp.get("envelopes").and_then(Value::as_array)
        && let Some(sk) =
            unwrap_matching_member_envelope(envs, author_user_id, enc_pk_b64, caller_keys)?
    {
        let _ = caller_keys
            .group_secret_keys_by_epoch_id
            .insert(epoch_id, sk);
    }
    Ok(())
}

fn unwrap_matching_member_envelope(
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
