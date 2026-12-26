//! Container KEK rotation artifact minting (new KEK, predecessor bridge,
//! sealed keyring, recipient wraps) shared across rekey, revoke, and move plans.

use std::collections::BTreeMap;

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, RngPort};
use tearleads_core::canonical::compare_canonical_strings;
use tearleads_core::keying::base64::encode_canonical_base64;
use zeroize::Zeroizing;

use super::super::SyncError;
use super::super::crypto_kek::{
    ContainerKekKeyringWire, compute_container_kek_material_id,
    derive_container_kek_wrapping_key_pair, open_container_kek_keyring,
};
use super::super::crypto_kek_seal::{
    ContainerKekKeyringEntryInput, SealContainerKekBridgeInput,
    assert_override_matches_signed_lineage, seal_container_kek_keyring,
    seal_container_kek_predecessor_bridge, verify_container_kek_keyring_entries_for_seal,
};
use super::super::crypto_kek_wrap::{
    compute_container_kek_keyring_hash, compute_container_kek_predecessor_bridge_hash,
};
use super::ack_verify::req_str;
use super::author::{GroupPrincipalPolicyRef, UserEncryptionTarget};
use super::plan_helpers::{
    ParentTarget, ProjectionLeaf, parent_kek_ref_from_level, sort_container_wraps_canonically,
};
use super::wraps::{
    assert_parent_public_key_matches_held_kek, build_container_group_wrap,
    build_container_parent_wrap, build_container_user_wrap, collect_signed_history_epoch_ids,
};
use crate::sync::recipient_checkpoints::RecipientCheckpoints;

pub(super) struct RotatedKekArtifacts {
    pub(super) next_key_epoch: u32,
    pub(super) next_kek: Zeroizing<[u8; 32]>,
    pub(super) next_epoch_id: String,
    pub(super) next_public_key_b64: String,
    pub(super) bridge_json: Value,
    pub(super) bridge_hash: String,
    pub(super) keyring_json: Value,
    pub(super) keyring_hash: String,
}

pub(super) fn parse_kek_keyring_wire(val: &Value) -> Result<ContainerKekKeyringWire, SyncError> {
    let version = u32::try_from(
        val.get("version")
            .and_then(Value::as_u64)
            .ok_or_else(|| SyncError::protocol("container keyring missing version"))?,
    )
    .map_err(|_| SyncError::protocol("container keyring version exceeds u32"))?;
    Ok(ContainerKekKeyringWire {
        version,
        sealing_suite: req_str(val, "sealingSuite", "container keyring")?.to_owned(),
        container_id: req_str(val, "containerId", "container keyring")?.to_owned(),
        container_key_epoch_id: req_str(val, "containerKeyEpochId", "container keyring")?
            .to_owned(),
        iv: req_str(val, "iv", "container keyring")?.to_owned(),
        sealed: req_str(val, "sealed", "container keyring")?.to_owned(),
    })
}

pub(super) fn mint_and_seal_rotated_kek<C: BulkCryptoPort + ?Sized, R: RngPort + ?Sized>(
    crypto: &C,
    rng: &mut R,
    projection: &Value,
    leaf: &ProjectionLeaf<'_>,
    predecessor_kek: &[u8; 32],
    keyring_entries_override: Option<&[ContainerKekKeyringEntryInput]>,
) -> Result<RotatedKekArtifacts, SyncError> {
    let next_key_epoch = leaf
        .key_epoch
        .checked_add(1)
        .ok_or_else(|| SyncError::protocol("container key epoch overflow"))?;
    let mut next_kek = Zeroizing::new([0_u8; 32]);
    rng.fill_bytes(&mut *next_kek)?;
    let next_pair = derive_container_kek_wrapping_key_pair(leaf.container_id, &next_kek)?;
    let next_public_key_b64 = encode_canonical_base64(&next_pair.public_key);
    let next_epoch_id =
        compute_container_kek_material_id(leaf.container_id, next_key_epoch, &next_kek)?;

    let signed_history =
        collect_signed_history_epoch_ids(projection, leaf.container_id, leaf.key_epoch_id);
    let mut prior_entries: Vec<ContainerKekKeyringEntryInput> =
        if let Some(override_entries) = keyring_entries_override {
            assert_override_matches_signed_lineage(override_entries, &signed_history)?;
            verify_container_kek_keyring_entries_for_seal(
                leaf.container_id,
                override_entries,
                &signed_history,
            )?;
            override_entries.to_vec()
        } else if leaf.key_epoch == 1 {
            Vec::new()
        } else {
            let prev_kr_val = leaf
                .kek
                .get("keyring")
                .filter(|v| !v.is_null())
                .ok_or_else(|| {
                    SyncError::Protocol(format!(
                        "container {} at epoch {} is missing sealed keyring",
                        leaf.container_id, leaf.key_epoch
                    ))
                })?;
            let prev_wire = parse_kek_keyring_wire(prev_kr_val)?;
            let opened =
                open_container_kek_keyring(crypto, &prev_wire, leaf.key_epoch, predecessor_kek)?;
            let entries: Vec<ContainerKekKeyringEntryInput> = opened
                .into_iter()
                .map(|e| ContainerKekKeyringEntryInput {
                    container_key_epoch_id: e.container_key_epoch_id,
                    key_material: e.key_material,
                })
                .collect();
            verify_container_kek_keyring_entries_for_seal(
                leaf.container_id,
                &entries,
                &signed_history,
            )?;
            entries
        };
    prior_entries.push(ContainerKekKeyringEntryInput {
        container_key_epoch_id: leaf.key_epoch_id.to_owned(),
        key_material: Zeroizing::new(*predecessor_kek),
    });

    let bridge = seal_container_kek_predecessor_bridge(
        crypto,
        rng,
        &SealContainerKekBridgeInput {
            container_id: leaf.container_id,
            predecessor_key_epoch: leaf.key_epoch,
            predecessor_epoch_id: leaf.key_epoch_id,
            predecessor_kek,
            successor_key_epoch: next_key_epoch,
            successor_epoch_id: &next_epoch_id,
            successor_kek: &next_kek,
        },
    )?;
    let bridge_json = bridge.to_json();
    let bridge_hash = compute_container_kek_predecessor_bridge_hash(&bridge_json)?;

    let keyring = seal_container_kek_keyring(
        crypto,
        rng,
        leaf.container_id,
        next_key_epoch,
        &next_kek,
        &next_epoch_id,
        &prior_entries,
    )?;
    let keyring_json = keyring.to_json();
    let keyring_hash = compute_container_kek_keyring_hash(&keyring_json)?;

    Ok(RotatedKekArtifacts {
        next_key_epoch,
        next_kek,
        next_epoch_id,
        next_public_key_b64,
        bridge_json,
        bridge_hash,
        keyring_json,
        keyring_hash,
    })
}

pub(super) struct RotationRecipientWraps {
    pub(super) wraps: Vec<Value>,
    pub(super) user_recipient_keys: Vec<Value>,
    pub(super) parent_kek_ref: Option<Value>,
}

#[allow(clippy::too_many_arguments)]
pub(super) fn build_rotation_wraps<R: RngPort + ?Sized>(
    rng: &mut R,
    container_key_epoch_id: &str,
    manifest_hash: &str,
    next_kek: &[u8; 32],
    parent_target: Option<&ParentTarget<'_>>,
    unwrapped_keks: &tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
    direct_grants: &[Value],
    user_targets: &tearleads_core::canonical::StringMap<UserEncryptionTarget>,
    group_policies: &tearleads_core::canonical::StringMap<GroupPrincipalPolicyRef>,
    checkpoints: &RecipientCheckpoints,
) -> Result<RotationRecipientWraps, SyncError> {
    let mut wraps = Vec::new();
    let mut user_recipient_keys = Vec::new();
    let mut parent_kek_ref = None;

    if let Some(target) = parent_target {
        let parent_kek = target.kek;
        let parent_id = req_str(parent_kek, "containerId", "parent KEK")?;
        let parent_ep_id = req_str(parent_kek, "containerKeyEpochId", "parent KEK")?;
        let parent_ep_hash = req_str(parent_kek, "keyEpochHash", "parent KEK")?;
        let parent_pk = target.public_key.for_wrapping()?;
        assert_parent_public_key_matches_held_kek(
            parent_id,
            parent_ep_id,
            parent_pk,
            unwrapped_keks,
        )?;
        let (wrap, _) = build_container_parent_wrap(
            rng,
            container_key_epoch_id,
            manifest_hash,
            parent_id,
            parent_ep_id,
            parent_ep_hash,
            parent_pk,
            next_kek,
        )?;
        wraps.push(wrap);
        parent_kek_ref = Some(parent_kek_ref_from_level(parent_kek)?);
    }

    for grant in direct_grants {
        let stype = req_str(grant, "subjectType", "direct grant")?;
        let sid = req_str(grant, "subjectId", "direct grant")?;
        match stype {
            "user" => {
                let target = user_targets.get(sid).ok_or_else(|| {
                    SyncError::Protocol(format!("missing UserEncryptionTarget for user {sid}"))
                })?;
                checkpoints.check_target(target)?;
                let (wrap, urk, _) = build_container_user_wrap(
                    rng,
                    container_key_epoch_id,
                    manifest_hash,
                    target,
                    next_kek,
                )?;
                wraps.push(wrap);
                user_recipient_keys.push(urk);
            }
            "group" => {
                let policy = group_policies.get(sid).ok_or_else(|| {
                    SyncError::Protocol(format!("missing GroupPrincipalPolicyRef for group {sid}"))
                })?;
                checkpoints.check_group(policy)?;
                let (wrap, _) = build_container_group_wrap(
                    rng,
                    container_key_epoch_id,
                    manifest_hash,
                    policy,
                    next_kek,
                )?;
                wraps.push(wrap);
            }
            other => {
                return Err(SyncError::Protocol(format!(
                    "unsupported direct grant subjectType {other}"
                )));
            }
        }
    }

    tearleads_core::canonical::sort_stable_by(&mut user_recipient_keys, |a, b| {
        compare_canonical_strings(
            a.get("userId").and_then(Value::as_str).unwrap_or_default(),
            b.get("userId").and_then(Value::as_str).unwrap_or_default(),
        )
    });
    sort_container_wraps_canonically(&mut wraps);

    Ok(RotationRecipientWraps {
        wraps,
        user_recipient_keys,
        parent_kek_ref,
    })
}

pub(super) fn refresh_principal_heads(
    prev_state: &Value,
    direct_grants: &[Value],
    group_policies: &tearleads_core::canonical::StringMap<GroupPrincipalPolicyRef>,
) -> Vec<Value> {
    let mut by_id: BTreeMap<String, Value> = BTreeMap::new();
    if let Some(prev_heads) = prev_state
        .get("referencedPrincipalHeads")
        .and_then(Value::as_array)
    {
        for head in prev_heads {
            if let Some(pid) = head.get("principalId").and_then(Value::as_str) {
                let _ = by_id.insert(pid.to_owned(), head.clone());
            }
        }
    }
    for grant in direct_grants {
        if grant.get("subjectType").and_then(Value::as_str) == Some("group")
            && let Some(pid) = grant.get("subjectId").and_then(Value::as_str)
            && let Some(live) = group_policies.get(pid)
        {
            let _ = by_id.insert(pid.to_owned(), live.referenced_principal_head_json());
        }
    }
    by_id.into_values().collect()
}

/// Convenience wrapper around [`refresh_user_device_heads`] for a [`ContainerRotationPlanInput`].
pub(super) fn refresh_user_device_heads_for_input(
    state: &Value,
    direct_grants: &[Value],
    input: &super::plan_rekey::ContainerRotationPlanInput<'_>,
) -> Result<Vec<Value>, SyncError> {
    refresh_user_device_heads(
        state,
        direct_grants,
        &input.author.signer_user_id,
        input.user_targets,
        input.checkpoints,
    )
}

/// The device states to cite for the people in `direct_grants` of the verified folder
/// `state`.
///
/// # Errors
/// Returns [`SyncError::PeopleUnread`] for those who are not in `user_targets`, or whose
/// held state is older than or not proven to contain the device state that the folder names.
pub(super) fn refresh_user_device_heads(
    state: &Value,
    direct_grants: &[Value],
    author_user_id: &str,
    user_targets: &tearleads_core::canonical::StringMap<UserEncryptionTarget>,
    checkpoints: &RecipientCheckpoints,
) -> Result<Vec<Value>, SyncError> {
    let mut out = Vec::new();
    let mut unread = tearleads_core::canonical::StringMap::new();
    let heads = state
        .get("referencedUserDeviceHeads")
        .and_then(Value::as_array);
    for grant in direct_grants {
        if grant.get("subjectType").and_then(Value::as_str) == Some("user") {
            let uid = req_str(grant, "subjectId", "direct user grant")?;
            let is_theirs = |head: &&Value| head.get("userId").and_then(Value::as_str) == Some(uid);
            let named = heads.and_then(|heads| heads.iter().find(is_theirs));
            let field = |name| named.and_then(|head| head.get(name));
            let key_epoch = field("userKeyEpoch").and_then(Value::as_u64);
            let named_hash = field("userDeviceStateHash").and_then(Value::as_str);
            match user_targets.get(uid) {
                Some(target)
                    if checkpoints.target_has_named_state(
                        uid,
                        author_user_id,
                        target,
                        key_epoch,
                        named_hash,
                    ) =>
                {
                    out.push(target.referenced_user_device_head_json());
                }
                _ => {
                    let named = named_hash.map(str::to_owned).into_iter().collect();
                    let _ = unread.insert(uid.to_owned(), named);
                }
            }
        }
    }
    if unread.is_empty() {
        Ok(out)
    } else {
        Err(SyncError::people_unread(unread))
    }
}
