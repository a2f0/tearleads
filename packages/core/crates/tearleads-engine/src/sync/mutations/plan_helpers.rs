//! Shared projection readers, manifest-ref builders, policy-ref collectors,
//! and canonical grant/head sorters for container mutation planners.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::Value;
use tearleads_client::ports::RngPort;
use tearleads_core::canonical::compare_canonical_strings;
use tearleads_core::keying::base64::encode_canonical_base64;
use zeroize::Zeroizing;

use super::super::SyncError;
use super::super::crypto_kek::{
    compute_container_kek_material_id, derive_container_kek_wrapping_key_pair,
};
use super::super::crypto_kek_wrap::{
    compute_container_kek_recipient_target_hash, compute_container_key_epoch_hash,
};
use super::super::folder_key_currency::FolderPublicKey;
use super::ack_verify::{expected_targets_json, req_str};
use super::author::{ContainerDirectGrantInput, GroupPrincipalPolicyRef};

pub(crate) struct ProjectionLeaf<'a> {
    pub(crate) container_id: &'a str,
    pub(crate) organization_id: &'a str,
    pub(crate) parent_id: Option<&'a str>,
    pub(super) metadata_document_id: &'a str,
    pub(super) system_slot: Option<&'a str>,
    pub(super) epoch: u64,
    pub(super) manifest_hash: &'a str,
    pub(super) manifest_bundle: &'a Value,
    pub(super) state: &'a Value,
    pub(super) kek: &'a Value,
    pub(super) key_epoch: u32,
    pub(super) key_epoch_id: &'a str,
    pub(super) key_public_key: &'a str,
    pub(super) parent_manifest_bundle: Option<&'a Value>,
    pub(super) parent_kek: Option<&'a Value>,
    pub(super) path: &'a [Value],
    pub(super) container_keks: &'a [Value],
}

/// A folder that the new key of a folder below it is wrapped for.
pub(super) struct ParentTarget<'a> {
    pub(super) kek: &'a Value,
    pub(super) public_key: FolderPublicKey,
}

impl<'a> ProjectionLeaf<'a> {
    /// This folder, as the parent of a folder that gets a new key.
    pub(super) fn as_parent(&self) -> Result<ParentTarget<'a>, SyncError> {
        Ok(ParentTarget {
            kek: self.kek,
            public_key: FolderPublicKey::of_path(self.path, self.container_keks)?,
        })
    }

    /// The folder above, for a new key of this one.
    pub(super) fn parent_target(&self) -> Result<Option<ParentTarget<'a>>, SyncError> {
        let (Some((_, above)), Some((_, keks))) =
            (self.path.split_last(), self.container_keks.split_last())
        else {
            return Ok(None);
        };
        let Some(kek) = self.parent_kek else {
            return Ok(None);
        };
        Ok(Some(ParentTarget {
            kek,
            public_key: FolderPublicKey::of_path(above, keks)?,
        }))
    }
}

pub(crate) fn read_projection_leaf(projection: &Value) -> Result<ProjectionLeaf<'_>, SyncError> {
    let path = projection
        .get("path")
        .and_then(Value::as_array)
        .filter(|a| !a.is_empty())
        .ok_or_else(|| SyncError::protocol("projection missing non-empty path"))?;
    let keks = projection
        .get("containerKeks")
        .and_then(Value::as_array)
        .filter(|a| a.len() == path.len())
        .ok_or_else(|| SyncError::protocol("projection containerKeks length must match path"))?;
    let manifest_bundle = path
        .last()
        .ok_or_else(|| SyncError::protocol("projection path empty"))?;
    let kek = keks
        .last()
        .ok_or_else(|| SyncError::protocol("projection containerKeks empty"))?;
    let state = manifest_bundle
        .get("state")
        .ok_or_else(|| SyncError::protocol("leaf manifest bundle missing state"))?;
    let container_id = req_str(state, "containerId", "leaf state")?;
    let organization_id = req_str(state, "organizationId", "leaf state")?;
    let metadata_document_id = req_str(state, "metadataDocumentId", "leaf state")?;
    let manifest_hash = req_str(manifest_bundle, "manifestHash", "leaf manifest")?;
    let epoch = state
        .get("epoch")
        .and_then(Value::as_u64)
        .filter(|&e| e >= 1)
        .ok_or_else(|| SyncError::protocol("leaf state missing positive epoch"))?;
    let parent_id = state.get("parentContainerId").and_then(Value::as_str);
    let system_slot = state.get("systemSlot").and_then(Value::as_str);
    let key_epoch_u64 = kek
        .get("containerKeyEpoch")
        .and_then(Value::as_u64)
        .filter(|&e| e >= 1)
        .ok_or_else(|| SyncError::protocol("leaf KEK missing positive containerKeyEpoch"))?;
    let key_epoch = u32::try_from(key_epoch_u64)
        .map_err(|_| SyncError::protocol("leaf containerKeyEpoch exceeds u32"))?;
    let key_epoch_id = req_str(kek, "containerKeyEpochId", "leaf KEK")?;
    let key_public_key = req_str(state, "containerKeyPublicKey", "leaf state")?;
    let (parent_manifest_bundle, parent_kek) = if path.len() >= 2 {
        (path.get(path.len() - 2), keks.get(keks.len() - 2))
    } else {
        (None, None)
    };
    Ok(ProjectionLeaf {
        container_id,
        organization_id,
        parent_id,
        metadata_document_id,
        system_slot,
        epoch,
        manifest_hash,
        manifest_bundle,
        state,
        kek,
        key_epoch,
        key_epoch_id,
        key_public_key,
        parent_manifest_bundle,
        parent_kek,
        path: path.as_slice(),
        container_keks: keks.as_slice(),
    })
}

pub(super) fn manifest_ref_from_bundle(bundle: &Value) -> Result<Value, SyncError> {
    let state = bundle
        .get("state")
        .ok_or_else(|| SyncError::protocol("manifest bundle missing state"))?;
    Ok(crate::json_obj! {
        "containerId": req_str(state, "containerId", "manifest ref")?,
        "manifestHash": req_str(bundle, "manifestHash", "manifest ref")?,
    })
}

pub(super) fn path_refs_from_bundles(bundles: &[Value]) -> Result<Vec<Value>, SyncError> {
    bundles.iter().map(manifest_ref_from_bundle).collect()
}

pub(super) fn unique_sorted_path_hashes(paths: &[&[Value]]) -> Result<Vec<String>, SyncError> {
    let mut set = BTreeSet::new();
    for path in paths {
        for bundle in *path {
            let hash = req_str(bundle, "manifestHash", "path bundle")?;
            let _ = set.insert(hash.to_owned());
        }
    }
    Ok(set.into_iter().collect())
}

pub(super) fn parent_kek_ref_from_level(parent_kek: &Value) -> Result<Value, SyncError> {
    Ok(crate::json_obj! {
        "containerId": req_str(parent_kek, "containerId", "parent KEK")?,
        "containerKeyEpochId": req_str(parent_kek, "containerKeyEpochId", "parent KEK")?,
        "keyEpochHash": req_str(parent_kek, "keyEpochHash", "parent KEK")?,
    })
}

pub(super) fn collect_policy_refs_for_paths(
    paths: &[&[Value]],
    group_policies: &tearleads_core::canonical::StringMap<GroupPrincipalPolicyRef>,
    extra_policies: &[&GroupPrincipalPolicyRef],
) -> Vec<Value> {
    let mut by_key: BTreeMap<String, Value> = BTreeMap::new();
    for path in paths {
        for bundle in *path {
            if let Some(heads) = bundle
                .get("state")
                .and_then(|s| s.get("referencedPrincipalHeads"))
                .and_then(Value::as_array)
            {
                for head in heads {
                    if let (Some(pt), Some(pid), Some(ver), Some(sh)) = (
                        head.get("principalType").and_then(Value::as_str),
                        head.get("principalId").and_then(Value::as_str),
                        head.get("version").and_then(Value::as_u64),
                        head.get("stateHash").and_then(Value::as_str),
                    ) {
                        let key = format!("{pt}:{pid}");
                        if let Some(live) = group_policies.get(pid) {
                            let _ = by_key.insert(key, live.policy_ref_json());
                        } else {
                            let _ = by_key.entry(key).or_insert_with(|| {
                                crate::json_obj! {
                                    "principalType": pt,
                                    "principalId": pid,
                                    "version": ver,
                                    "stateHash": sh,
                                }
                            });
                        }
                    }
                }
            }
        }
    }
    for pol in extra_policies {
        let _ = by_key.insert(format!("group:{}", pol.principal_id), pol.policy_ref_json());
    }
    by_key.into_values().collect()
}

/// Sorts container KEK wrap JSON entries canonically by
/// `(containerKeyEpochId, recipientKind, recipientId, recipientKeyEpochId)` so
/// submitted requests, speculative projections, and persisted SQLite levels use
/// the exact same deterministic ordering.
pub(super) fn sort_container_wraps_canonically(wraps: &mut [Value]) {
    fn field_str<'a>(v: &'a Value, key: &str) -> &'a str {
        v.get(key).and_then(Value::as_str).unwrap_or_default()
    }
    tearleads_core::canonical::sort_stable_by(wraps, |a, b| {
        compare_canonical_strings(
            field_str(a, "containerKeyEpochId"),
            field_str(b, "containerKeyEpochId"),
        )
        .then_with(|| {
            compare_canonical_strings(field_str(a, "recipientKind"), field_str(b, "recipientKind"))
        })
        .then_with(|| {
            compare_canonical_strings(field_str(a, "recipientId"), field_str(b, "recipientId"))
        })
        .then_with(|| {
            compare_canonical_strings(
                field_str(a, "recipientKeyEpochId"),
                field_str(b, "recipientKeyEpochId"),
            )
        })
    });
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn build_speculative_kek_level(
    container_id: &str,
    manifest_hash: &str,
    key_epoch: &Value,
    key_epoch_num: u32,
    key_epoch_id: &str,
    parent_key_epoch_id: Option<&str>,
    keyring: Option<&Value>,
    wraps: &[Value],
    history: &[Value],
) -> Result<Value, SyncError> {
    let targets = expected_targets_json(wraps)?;
    let key_epoch_hash = compute_container_key_epoch_hash(key_epoch)?;
    let key_target_hash =
        compute_container_kek_recipient_target_hash(&Value::Array(targets.clone()))?;
    let mut sorted_wraps = wraps.to_vec();
    sort_container_wraps_canonically(&mut sorted_wraps);
    Ok(crate::json_obj! {
        "containerId": container_id,
        "accessManifestHash": manifest_hash,
        "containerKeyEpoch": key_epoch_num,
        "containerKeyEpochId": key_epoch_id,
        "containerManifestHistory": history,
        "keyEpoch": key_epoch,
        "keyEpochHash": key_epoch_hash,
        "keyring": keyring.cloned().unwrap_or(Value::Null),
        "keyTargetHash": key_target_hash,
        "parentContainerKeyEpochId": parent_key_epoch_id,
        "recipientTargets": targets,
        "wraps": sorted_wraps,
    })
}

pub(super) fn sort_grants_and_heads(
    mut grants: Vec<Value>,
    mut principal_heads: Vec<Value>,
    mut user_heads: Vec<Value>,
) -> (Vec<Value>, Vec<Value>, Vec<Value>) {
    tearleads_core::canonical::sort_stable_by(&mut grants, |a, b| {
        let ka = format!(
            "{}:{}",
            a.get("subjectType")
                .and_then(Value::as_str)
                .unwrap_or_default(),
            a.get("subjectId")
                .and_then(Value::as_str)
                .unwrap_or_default()
        );
        let kb = format!(
            "{}:{}",
            b.get("subjectType")
                .and_then(Value::as_str)
                .unwrap_or_default(),
            b.get("subjectId")
                .and_then(Value::as_str)
                .unwrap_or_default()
        );
        compare_canonical_strings(&ka, &kb)
    });
    tearleads_core::canonical::sort_stable_by(&mut principal_heads, |a, b| {
        let ka = format!(
            "{}:{}",
            a.get("principalType")
                .and_then(Value::as_str)
                .unwrap_or_default(),
            a.get("principalId")
                .and_then(Value::as_str)
                .unwrap_or_default()
        );
        let kb = format!(
            "{}:{}",
            b.get("principalType")
                .and_then(Value::as_str)
                .unwrap_or_default(),
            b.get("principalId")
                .and_then(Value::as_str)
                .unwrap_or_default()
        );
        compare_canonical_strings(&ka, &kb)
    });
    tearleads_core::canonical::sort_stable_by(&mut user_heads, |a, b| {
        compare_canonical_strings(
            a.get("userId").and_then(Value::as_str).unwrap_or_default(),
            b.get("userId").and_then(Value::as_str).unwrap_or_default(),
        )
    });
    (grants, principal_heads, user_heads)
}

pub(super) fn mint_epoch_one_kek<R: RngPort + ?Sized>(
    rng: &mut R,
    container_id: &str,
) -> Result<(Zeroizing<[u8; 32]>, String, String), SyncError> {
    let mut kek = Zeroizing::new([0_u8; 32]);
    rng.fill_bytes(&mut *kek)?;
    let pair = derive_container_kek_wrapping_key_pair(container_id, &kek)?;
    let pk_b64 = encode_canonical_base64(&pair.public_key);
    let epoch_id = compute_container_kek_material_id(container_id, 1, &kek)?;
    Ok((kek, epoch_id, pk_b64))
}

#[allow(clippy::type_complexity)]
pub(super) fn initial_group_grant_lists<'a>(
    grants: &[(&'a GroupPrincipalPolicyRef, &'a str)],
) -> (
    Vec<Value>,
    Vec<Value>,
    Vec<Value>,
    Vec<&'a GroupPrincipalPolicyRef>,
) {
    let mut grants_raw = Vec::new();
    let mut principal_heads_raw = Vec::new();
    let mut extra_policies = Vec::new();
    for &(pol, level) in grants {
        grants_raw.push(
            ContainerDirectGrantInput {
                subject_type: "group".to_owned(),
                subject_id: pol.principal_id.clone(),
                access_level: level.to_owned(),
            }
            .to_json(),
        );
        principal_heads_raw.push(pol.referenced_principal_head_json());
        extra_policies.push(pol);
    }
    let (direct_grants, principal_heads, user_heads) =
        sort_grants_and_heads(grants_raw, principal_heads_raw, Vec::new());
    (direct_grants, principal_heads, user_heads, extra_policies)
}
