//! Container KEK rotation artifact minting (new KEK, predecessor bridge,
//! sealed keyring, recipient wraps) shared across rekey, revoke, and move plans.

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, RngPort};
use tearleads_core::canonical::{StringMap, compare_canonical_strings};
use tearleads_core::keying::base64::encode_canonical_base64;
use zeroize::Zeroizing;

use super::super::SyncError;
use super::super::crypto_kek::{
    compute_container_kek_material_id, derive_container_kek_wrapping_key_pair,
    open_container_kek_keyring,
};
use super::super::crypto_kek_seal::{
    ContainerKekKeyringEntryInput, assert_override_matches_signed_lineage,
    seal_container_kek_keyring, seal_container_kek_predecessor_bridge,
    verify_container_kek_keyring_entries_for_seal,
};
use super::author::{GroupPrincipalPolicyRef, UserEncryptionTarget};
use super::codec::plan_wire::DirectGrantsWire;
use super::plan_helpers::{ParentTarget, ProjectionLeaf, sort_container_wraps_canonically};
use super::projection_verify::ContainerProjectionWire;
use super::wraps::{
    ParentContainerWrapTarget, assert_parent_public_key_matches_held_kek,
    build_container_group_wrap, build_container_parent_wrap, build_container_user_wrap,
    collect_signed_history_epoch_ids,
};
use crate::sync::recipient_checkpoints::RecipientCheckpoints;
use crate::sync::sealing::{EpochKey, SealBridgeInput};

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

pub(super) fn mint_and_seal_rotated_kek<C: BulkCryptoPort + ?Sized, R: RngPort + ?Sized>(
    crypto: &C,
    rng: &mut R,
    projection: ContainerProjectionWire<'_>,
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
            let prev_wire = leaf.parse_keyring_wire()?;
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
        &SealBridgeInput {
            object_id: leaf.container_id,
            predecessor: EpochKey {
                epoch: leaf.key_epoch,
                name: leaf.key_epoch_id,
                key: predecessor_kek,
            },
            successor: EpochKey {
                epoch: next_key_epoch,
                name: &next_epoch_id,
                key: &next_kek,
            },
        },
    )?;
    let (bridge_json, bridge_hash) = bridge.to_json_with_hash()?;

    let keyring = seal_container_kek_keyring(
        crypto,
        rng,
        leaf.container_id,
        next_key_epoch,
        &next_kek,
        &next_epoch_id,
        &prior_entries,
    )?;
    let (keyring_json, keyring_hash) = keyring.to_json_with_hash()?;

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

pub(super) struct RotationWrapSpec<'a> {
    pub(super) container_key_epoch_id: &'a str,
    pub(super) manifest_hash: &'a str,
    pub(super) next_kek: &'a [u8; 32],
    pub(super) parent_target: Option<&'a ParentTarget<'a>>,
    pub(super) unwrapped_keks: &'a StringMap<Zeroizing<[u8; 32]>>,
    pub(super) direct_grants: DirectGrantsWire<'a>,
    pub(super) user_targets: &'a StringMap<UserEncryptionTarget>,
    pub(super) group_policies: &'a StringMap<GroupPrincipalPolicyRef>,
    pub(super) checkpoints: &'a RecipientCheckpoints,
}

pub(super) fn build_rotation_wraps<R: RngPort + ?Sized>(
    rng: &mut R,
    spec: &RotationWrapSpec<'_>,
) -> Result<RotationRecipientWraps, SyncError> {
    let mut wraps = Vec::new();
    let mut user_recipient_keys = Vec::new();
    let mut parent_kek_ref = None;

    if let Some(target) = spec.parent_target {
        let parent_id = target.container_id()?;
        let parent_ep_id = target.key_epoch_id()?;
        let parent_ep_hash = target.key_epoch_hash()?;
        let parent_pk = target.public_key.for_wrapping()?;
        assert_parent_public_key_matches_held_kek(
            parent_id,
            parent_ep_id,
            parent_pk,
            spec.unwrapped_keks,
        )?;
        let (wrap, _) = build_container_parent_wrap(
            rng,
            spec.container_key_epoch_id,
            spec.manifest_hash,
            &ParentContainerWrapTarget {
                container_id: parent_id,
                key_epoch_id: parent_ep_id,
                key_epoch_hash: parent_ep_hash,
                public_key_b64: parent_pk,
            },
            spec.next_kek,
        )?;
        wraps.push(wrap);
        parent_kek_ref = Some(target.kek_ref()?);
    }

    for grant in spec.direct_grants.parse_entries()? {
        match grant.subject_type {
            "user" => {
                let target = spec.user_targets.get(grant.subject_id).ok_or_else(|| {
                    SyncError::Protocol(format!(
                        "missing UserEncryptionTarget for user {}",
                        grant.subject_id
                    ))
                })?;
                spec.checkpoints.check_target(target)?;
                let (wrap, urk, _) = build_container_user_wrap(
                    rng,
                    spec.container_key_epoch_id,
                    spec.manifest_hash,
                    target,
                    spec.next_kek,
                )?;
                wraps.push(wrap);
                user_recipient_keys.push(urk);
            }
            "group" => {
                let policy = spec.group_policies.get(grant.subject_id).ok_or_else(|| {
                    SyncError::Protocol(format!(
                        "missing GroupPrincipalPolicyRef for group {}",
                        grant.subject_id
                    ))
                })?;
                spec.checkpoints.check_group(policy)?;
                let (wrap, _) = build_container_group_wrap(
                    rng,
                    spec.container_key_epoch_id,
                    spec.manifest_hash,
                    policy,
                    spec.next_kek,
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
    leaf: &ProjectionLeaf<'_>,
    direct_grants: DirectGrantsWire<'_>,
    group_policies: &StringMap<GroupPrincipalPolicyRef>,
) -> Vec<Value> {
    leaf.merged_principal_heads(direct_grants, group_policies)
}

/// Convenience wrapper around [`refresh_user_device_heads`] for a [`ContainerRotationPlanInput`].
pub(super) fn refresh_user_device_heads_for_input(
    leaf: &ProjectionLeaf<'_>,
    direct_grants: DirectGrantsWire<'_>,
    input: &super::plan_rekey::ContainerRotationPlanInput<'_>,
) -> Result<Vec<Value>, SyncError> {
    refresh_user_device_heads(
        leaf,
        direct_grants,
        &input.author.signer_user_id,
        input.user_targets,
        input.checkpoints,
    )
}

/// The device states to cite for the people in `direct_grants` of the verified folder
/// `leaf`.
///
/// # Errors
/// Returns [`SyncError::PeopleUnread`] for those who are not in `user_targets`, or whose
/// held state is older than or not proven to contain the device state that the folder names.
pub(super) fn refresh_user_device_heads(
    leaf: &ProjectionLeaf<'_>,
    direct_grants: DirectGrantsWire<'_>,
    author_user_id: &str,
    user_targets: &StringMap<UserEncryptionTarget>,
    checkpoints: &RecipientCheckpoints,
) -> Result<Vec<Value>, SyncError> {
    let mut out = Vec::new();
    let mut unread = StringMap::new();
    for uid in direct_grants.user_grant_ids()? {
        let (key_epoch, named_hash) = leaf.named_user_device_head(uid).unwrap_or((None, None));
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
    if unread.is_empty() {
        Ok(out)
    } else {
        Err(SyncError::people_unread(unread))
    }
}
