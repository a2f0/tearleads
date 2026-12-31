//! Automatic cryptographic warming of referenced `group` principal policies
//! and caller group ML-KEM-1024 unwrap keys from live container/document
//! writer projections (`GET /principals/group/{id}/policy`).

use tearleads_core::canonical::{StringMap, StringSet};

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::checkpoints::{
    advance_principal_policy_checkpoint_along, pin_principal_policy_owner,
};
use tearleads_client::repos::principal_policy::PrincipalPolicyBundle;
use tearleads_client::repos::restored_checkpoints::VerifiedState;
use tearleads_core::envelope::dek::{WrappedDekRef, unwrap_dek};
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_core::pqc::{
    ML_KEM1024_SECRET_KEY_BYTES, ml_kem1024_decapsulate, ml_kem1024_encapsulate,
};
use zeroize::Zeroizing;

use crate::admin::policy_history_index_write::persist_policy_bundle_history_index;
use crate::admin::policy_history_persist::store_verified_policy;
use crate::sync::SyncError;
use crate::sync::keys::crypto_kek_wrap::derive_principal_recipient_key_epoch_id;
use crate::sync::mutations::author::{GroupPrincipalPolicyRef, HistoricalGroupPrincipalHead};
use crate::sync::mutations::wraps::CallerUnwrapKeys;
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::transport::remote_reset::run_sync_savepoint;
use crate::sync::trust::held_people::{HeldPeople, StoredPeople};
use crate::sync::trust::organization_admins::VerifiedPolicyBundleRef;
use crate::sync::trust::principal_sync::ExpectedPrincipalHead;
use crate::sync::trust::principal_sync_fetch::{earlier_states, hash_among};
use crate::sync::trust::recipient_checkpoints::extract_member_identities;
use crate::sync::trust::root_founders::Founders;
use crate::sync::trust::vouched_users::VouchedUsers;

pub(in crate::sync) struct StagedPolicyHistory {
    pub(in crate::sync) bundle: PrincipalPolicyBundle,
    pub(in crate::sync) force_full_rewrite: bool,
}

#[derive(Debug)]
pub(in crate::sync) struct StagedPolicyCheckpoint {
    pub(in crate::sync) principal_type: &'static str,
    pub(in crate::sync) principal_id: String,
    pub(in crate::sync) organization_id: String,
    pub(in crate::sync) version: i64,
    pub(in crate::sync) state_hash: String,
}

/// Cryptographically verified group policies & unwrapped KEM keys staged in
/// memory until the citing container/document projection itself verifies, so a
/// forged projection can NEVER pin a group to an attacker-chosen organization.
#[derive(Default)]
pub(in crate::sync) struct StagedGroupPolicyWarmup {
    pub(in crate::sync) policies: tearleads_core::canonical::StringMap<GroupPrincipalPolicyRef>,
    pub(in crate::sync) group_secret_keys_by_epoch_id:
        tearleads_core::canonical::StringMap<Zeroizing<Vec<u8>>>,
    pub(in crate::sync) checkpoints: Vec<StagedPolicyCheckpoint>,
    /// The states that the server gave as its newest ones in this pass, by their hash, with
    /// the ones before each. Any other was stored here, and the server may have later ones.
    pub(in crate::sync) newest: StringMap<Vec<(i64, String)>>,
    /// Verified policies to store if their checkpoint is.
    pub(in crate::sync) histories: Vec<StagedPolicyHistory>,
    pub(in crate::sync) authority_parents: StringMap<String>,
    /// For the root folders that this device has not seen before.
    pub(in crate::sync) founders: Founders,
    /// Unpinned policy signers held until their policy is retained and committed.
    pub(in crate::sync) policy_signers: HeldPeople,
    /// Verified `"{principal_type}:{principal_id}"` -> held signer user IDs.
    pub(in crate::sync) policy_signer_refs:
        tearleads_core::canonical::StringMap<tearleads_core::canonical::StringSet>,
}

impl StagedGroupPolicyWarmup {
    /// The server has answered a request for the current policy with `policy`, which is
    /// verified.
    pub(in crate::sync) fn note_newest(&mut self, policy: &Value) {
        let hash = policy.pointer("/currentState/stateHash");
        if let Some(hash) = hash.and_then(Value::as_str) {
            let earlier = earlier_states(VerifiedPolicyBundleRef::from_verified_json(policy));
            let _ = self.newest.insert(hash.to_owned(), earlier);
        }
    }

    /// The organization that this pass verified the group for.
    pub(in crate::sync) fn organization_of(&self, group_id: &str) -> Option<&str> {
        self.checkpoints
            .iter()
            .find(|it| it.principal_type == "group" && it.principal_id == group_id)
            .map(|it| it.organization_id.as_str())
    }

    /// Stages only the newest state of each policy, and returns whether this is it.
    /// One pass can read a policy twice, and the second answer can be the older one.
    pub(in crate::sync) fn stage_checkpoint(&mut self, checkpoint: StagedPolicyCheckpoint) -> bool {
        let same = |staged: &StagedPolicyCheckpoint| {
            staged.principal_type == checkpoint.principal_type
                && staged.principal_id == checkpoint.principal_id
        };
        let mut staged = self.checkpoints.iter().filter(|it| same(it));
        if staged.any(|it| it.version > checkpoint.version) {
            return false;
        }
        // Two states of one version both stay, so that the commit refuses them.
        self.checkpoints.retain(|it| {
            !same(it)
                || (it.version == checkpoint.version && it.state_hash != checkpoint.state_hash)
        });
        self.checkpoints.push(checkpoint);
        true
    }
    pub(in crate::sync) fn is_empty(&self) -> bool {
        self.checkpoints.is_empty()
            && self.policies.is_empty()
            && self.group_secret_keys_by_epoch_id.is_empty()
            && self.policy_signers.is_empty()
            && self.policy_signer_refs.is_empty()
    }
}

impl std::fmt::Debug for StagedGroupPolicyWarmup {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("StagedGroupPolicyWarmup")
            .field("policies", &self.policies.len())
            .field("group_keys", &self.group_secret_keys_by_epoch_id.len())
            .field("checkpoints", &self.checkpoints.len())
            .field("authority_parents", &self.authority_parents.len())
            .finish_non_exhaustive()
    }
}

/// Persists staged policy checkpoints, organization ownership pins, verified
/// policy bundles, and held signers of retained policies inside a transaction
/// of the caller.
pub(in crate::sync) fn persist_warmed_group_policies<S: StoragePort + ?Sized>(
    tx: &mut S,
    staged: &mut StagedGroupPolicyWarmup,
    policy_vouched: &VouchedUsers,
    now_iso: &str,
) -> Result<StoredPeople, SyncError> {
    for cp in &staged.checkpoints {
        let _ = pin_principal_policy_owner(
            tx,
            cp.principal_type,
            &cp.principal_id,
            &cp.organization_id,
        )?;
        let earlier = staged.newest.get(&cp.state_hash);
        let verified = VerifiedState {
            object_kind: cp.principal_type,
            object_id: &cp.principal_id,
            organization_id: &cp.organization_id,
            position: cp.version,
            hash: &cp.state_hash,
            is_newest: earlier.is_some(),
            now_iso,
        };
        let shown_at = |version| hash_among(earlier?, version);
        let _ = advance_principal_policy_checkpoint_along(tx, &verified, &shown_at)?;
        let history = staged.histories.iter().find(|it| {
            it.bundle.principal_type == cp.principal_type
                && it.bundle.principal_id == cp.principal_id
                && it.bundle.state_hash == cp.state_hash
        });
        if let Some(history) = history {
            store_verified_policy(tx, &cp.organization_id, &history.bundle, cp.version)?;
            crate::sync::error::run_best_effort_savepoint(tx, "persist_warmed_policy_idx", |sp| {
                persist_policy_bundle_history_index(
                    sp,
                    &cp.organization_id,
                    &history.bundle,
                    history.force_full_rewrite,
                )
            })?;
        }
    }
    std::mem::take(&mut staged.policy_signers).store_in(tx, policy_vouched)
}

/// Merges verified group policies and unwrapped KEM keys into executor memory
/// once their checkpoints have committed.
pub(in crate::sync) fn apply_warmed_group_policies(
    staged: StagedGroupPolicyWarmup,
    group_policies: &mut tearleads_core::canonical::StringMap<GroupPrincipalPolicyRef>,
    caller_keys: &mut CallerUnwrapKeys,
) {
    group_policies.extend(staged.policies);
    for (k, v) in staged.group_secret_keys_by_epoch_id.into_sorted_vec() {
        let _ = caller_keys.group_secret_keys_by_epoch_id.insert(k, v);
    }
}

/// Atomically commits staged group policy checkpoints (pinning organization
/// ownership ONLY after the citing projection has been cryptographically
/// verified), persists any held signers of those verified policies, and merges
/// verified group policies & KEM keys into the executor.
pub(in crate::sync) fn commit_warmed_group_policies<S: StoragePort + ?Sized>(
    storage: &mut S,
    mut staged: StagedGroupPolicyWarmup,
    exec: &mut DefaultSyncLaneExecutor,
    now_iso: &str,
) -> Result<(), SyncError> {
    let stored_policy = if !staged.checkpoints.is_empty() || !staged.policy_signers.is_empty() {
        let policy_vouched =
            VouchedUsers::signers_of_retained_policies(&staged, &StringSet::new())?;
        run_sync_savepoint(storage, "commit_group_policies", |tx| {
            persist_warmed_group_policies(tx, &mut staged, &policy_vouched, now_iso)
        })?
    } else {
        StoredPeople::default()
    };
    let (_, _, _, group_policies, caller_keys) = exec.split_trust_mut();
    apply_warmed_group_policies(staged, group_policies, caller_keys);
    stored_policy.register(exec)
}

pub(in crate::sync) fn group_epoch_id(pid: &str, key_epoch: u64, state_hash: &str) -> String {
    derive_principal_recipient_key_epoch_id("group", pid, key_epoch, state_hash)
}

fn missing_held_identities(
    member_user_ids: &[String],
    member_identities: &StringMap<String>,
    held: &HeldPeople,
) -> bool {
    held.iter().any(|person| {
        let uid = person.user_id();
        member_user_ids.iter().any(|member| member == uid) && !member_identities.contains_key(uid)
    })
}

pub(in crate::sync) fn policy_satisfies_target(
    group_policies: &tearleads_core::canonical::StringMap<GroupPrincipalPolicyRef>,
    caller_keys: &CallerUnwrapKeys,
    target: &ExpectedPrincipalHead,
    author_user_id: &str,
    held: &HeldPeople,
) -> bool {
    let Some(existing) = group_policies.get(&target.principal_id) else {
        return false;
    };
    let (matched, caller_is_member, needs_identities) = if existing.version == target.version
        && existing.key_epoch == target.key_epoch
        && existing.state_hash == target.state_hash
        && existing.key_fingerprint == target.key_fingerprint
    {
        (
            true,
            existing.member_user_ids.iter().any(|u| u == author_user_id),
            missing_held_identities(&existing.member_user_ids, &existing.member_identities, held),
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
            missing_held_identities(&hist.member_user_ids, &hist.member_identities, held),
        )
    } else {
        (false, false, false)
    };
    if !matched || needs_identities {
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

pub(in crate::sync) fn parse_verified_group_policy_ref(
    bundle: &Value,
    expected_principal_id: &str,
) -> Result<GroupPrincipalPolicyRef, SyncError> {
    let cur = bundle
        .get("currentState")
        .ok_or_else(|| SyncError::protocol("policy bundle missing currentState"))?;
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
                    member_identities: extract_member_identities(entry.get("projection")),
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
        member_identities: extract_member_identities(bundle.get("currentProjection")),
        historical_heads,
    })
}

pub(in crate::sync) fn extract_projection_user_ids(projection: Option<&Value>) -> Vec<String> {
    projection
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|m| m.get("userId").and_then(Value::as_str).map(str::to_owned))
                .collect()
        })
        .unwrap_or_default()
}

pub(in crate::sync) fn unwrap_current_group_kem_key(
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

pub(in crate::sync) fn unwrap_matching_member_envelope(
    envelopes: &[Value],
    author_user_id: &str,
    expected_public_key_b64: &str,
    caller_keys: &CallerUnwrapKeys,
) -> Result<Option<Zeroizing<Vec<u8>>>, SyncError> {
    let expected_pk = decode_canonical_base64(expected_public_key_b64)
        .ok_or_else(|| SyncError::crypto("invalid base64 group encapsulationPublicKey"))?;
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
        let kem_ct = decode_canonical_base64(kem_b64)
            .ok_or_else(|| SyncError::crypto("invalid base64 memberEnvelope kemCipherText"))?;
        let wrapped = decode_canonical_base64(wk_b64)
            .ok_or_else(|| SyncError::crypto("invalid base64 memberEnvelope wrappedKey"))?;
        let sk = unwrap_dek(
            vec![WrappedDekRef {
                key_fingerprint: fp,
                kem_ciphertext: &kem_ct,
                wrapped_key: &wrapped,
            }],
            user_sk,
        )
        .map_err(|err| SyncError::Crypto(format!("failed to unwrap group KEM key: {err}")))?;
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
