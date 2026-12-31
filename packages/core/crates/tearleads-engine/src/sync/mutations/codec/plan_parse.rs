//! Explicit wire-JSON projection reader for container mutation planners
//! (`sync/mutations/plan_*.rs`).

use std::collections::BTreeMap;

use serde_json::Value;
use tearleads_core::canonical::{StringMap, StringSet};

use super::ack_parse::req_str;
use crate::sync::SyncError;
use crate::sync::crypto_kek::ContainerKekKeyringWire;
use crate::sync::folder_key_currency::FolderPublicKey;
use crate::sync::mutations::author::GroupPrincipalPolicyRef;
use crate::sync::mutations::projection_verify::ContainerProjectionWire;
use crate::sync::trust::parse::trust_projection_parse::FolderStateRef;

/// Parsed leaf fields and borrowed wire views from a verified container projection.
pub(crate) struct ProjectionLeaf<'a> {
    pub(crate) container_id: &'a str,
    pub(crate) organization_id: &'a str,
    pub(crate) parent_id: Option<&'a str>,
    pub(in crate::sync::mutations) metadata_document_id: &'a str,
    pub(in crate::sync::mutations) system_slot: Option<&'a str>,
    pub(in crate::sync::mutations) epoch: u64,
    pub(in crate::sync::mutations) manifest_hash: &'a str,
    pub(in crate::sync::mutations) key_epoch: u32,
    pub(in crate::sync::mutations) key_epoch_id: &'a str,
    pub(in crate::sync::mutations) key_public_key: &'a str,
    pub(super) manifest_bundle: &'a Value,
    pub(super) state: &'a Value,
    pub(super) kek: &'a Value,
    parent_manifest_bundle: Option<&'a Value>,
    parent_kek: Option<&'a Value>,
    path: &'a [Value],
    container_keks: &'a [Value],
}

/// A folder that the new key of a folder below it is wrapped for.
pub(in crate::sync::mutations) struct ParentTarget<'a> {
    kek: &'a Value,
    pub(in crate::sync::mutations) public_key: FolderPublicKey,
}

impl<'a> ParentTarget<'a> {
    #[inline(never)]
    pub(in crate::sync::mutations) fn container_id(&self) -> Result<&'a str, SyncError> {
        req_str(self.kek, "containerId", "parent KEK")
    }

    #[inline(never)]
    pub(in crate::sync::mutations) fn key_epoch_id(&self) -> Result<&'a str, SyncError> {
        req_str(self.kek, "containerKeyEpochId", "parent KEK")
    }

    #[inline(never)]
    pub(in crate::sync::mutations) fn key_epoch_hash(&self) -> Result<&'a str, SyncError> {
        req_str(self.kek, "keyEpochHash", "parent KEK")
    }

    #[inline(never)]
    pub(in crate::sync::mutations) fn kek_ref(&self) -> Result<Value, SyncError> {
        parent_kek_ref_from_level(self.kek)
    }
}

impl<'a> ProjectionLeaf<'a> {
    #[must_use]
    pub(in crate::sync::mutations) const fn path_len(&self) -> usize {
        self.path.len()
    }

    #[must_use]
    pub(in crate::sync::mutations) const fn path_and_keks(&self) -> (&'a [Value], &'a [Value]) {
        (self.path, self.container_keks)
    }

    #[must_use]
    pub(in crate::sync::mutations) fn ancestor_slices(&self) -> (&'a [Value], &'a [Value]) {
        let end = self.path.len().saturating_sub(1);
        (
            self.path.get(..end).unwrap_or_default(),
            self.container_keks.get(..end).unwrap_or_default(),
        )
    }

    #[must_use]
    pub(in crate::sync::mutations) const fn folder_state_ref(&self) -> FolderStateRef<'a> {
        FolderStateRef::from_state(self.state)
    }

    /// This folder, as the parent of a folder that gets a new key.
    pub(in crate::sync::mutations) fn as_parent(&self) -> Result<ParentTarget<'a>, SyncError> {
        Ok(ParentTarget {
            kek: self.kek,
            public_key: FolderPublicKey::of_path(self.path, self.container_keks)?,
        })
    }

    /// The folder above, for a new key of this one.
    pub(in crate::sync::mutations) fn parent_target(
        &self,
    ) -> Result<Option<ParentTarget<'a>>, SyncError> {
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

    #[inline(never)]
    pub(in crate::sync::mutations) fn manifest_ref(&self) -> Result<Value, SyncError> {
        manifest_ref_from_bundle(self.manifest_bundle)
    }

    #[inline(never)]
    pub(in crate::sync::mutations) fn path_refs(&self) -> Result<Vec<Value>, SyncError> {
        self.path.iter().map(manifest_ref_from_bundle).collect()
    }

    #[inline(never)]
    pub(in crate::sync::mutations) fn path_manifest_hashes(
        &self,
    ) -> Result<Vec<&'a str>, SyncError> {
        self.path
            .iter()
            .map(|bundle| req_str(bundle, "manifestHash", "path bundle"))
            .collect()
    }

    #[inline(never)]
    pub(in crate::sync::mutations) fn unique_sorted_path_hashes(
        &self,
        extra: Option<&Self>,
    ) -> Result<Vec<String>, SyncError> {
        let mut set = StringSet::new();
        for bundle in self.path {
            let _ = set.insert(req_str(bundle, "manifestHash", "path bundle")?.to_owned());
        }
        if let Some(other) = extra {
            for bundle in other.path {
                let _ = set.insert(req_str(bundle, "manifestHash", "path bundle")?.to_owned());
            }
        }
        Ok(set.into_vec())
    }

    #[inline(never)]
    pub(in crate::sync::mutations) fn collect_policy_refs(
        &self,
        extra: Option<&Self>,
        group_policies: &StringMap<GroupPrincipalPolicyRef>,
        extra_policies: &[&GroupPrincipalPolicyRef],
    ) -> Vec<Value> {
        let mut by_key: BTreeMap<String, Value> = BTreeMap::new();
        collect_path_policy_refs_into(self.path, group_policies, &mut by_key);
        if let Some(other) = extra {
            collect_path_policy_refs_into(other.path, group_policies, &mut by_key);
        }
        for pol in extra_policies {
            let _ = by_key.insert(format!("group:{}", pol.principal_id), pol.policy_ref_json());
        }
        by_key.into_values().collect()
    }

    #[must_use]
    pub(in crate::sync::mutations) fn path_contains_container(&self, container_id: &str) -> bool {
        self.path.iter().any(|bundle| {
            bundle
                .get("state")
                .and_then(|s| s.get("containerId"))
                .and_then(Value::as_str)
                == Some(container_id)
        })
    }

    #[inline(never)]
    pub(in crate::sync::mutations) fn collect_path_pins(
        &self,
    ) -> Result<Vec<(String, String, u64, String)>, SyncError> {
        let mut pins = Vec::with_capacity(self.path.len());
        for bundle in self.path {
            let st = bundle
                .get("state")
                .ok_or_else(|| SyncError::protocol("path bundle missing state"))?;
            let cid = req_str(st, "containerId", "path pin")?.to_owned();
            let oid = req_str(st, "organizationId", "path pin")?.to_owned();
            let ep = st
                .get("epoch")
                .and_then(Value::as_u64)
                .ok_or_else(|| SyncError::protocol("path pin missing epoch"))?;
            let mh = req_str(bundle, "manifestHash", "path pin")?.to_owned();
            pins.push((oid, cid, ep, mh));
        }
        Ok(pins)
    }

    #[inline(never)]
    pub(in crate::sync::mutations) fn parent_manifest_hash(
        &self,
    ) -> Result<Option<&'a str>, SyncError> {
        self.parent_manifest_bundle
            .map(|b| req_str(b, "manifestHash", "parent bundle"))
            .transpose()
    }

    #[inline(never)]
    pub(in crate::sync::mutations) fn parent_kek_ref(&self) -> Result<Option<Value>, SyncError> {
        self.parent_kek.map(parent_kek_ref_from_level).transpose()
    }

    #[inline(never)]
    pub(in crate::sync::mutations) fn kek_ref(&self) -> Result<Value, SyncError> {
        parent_kek_ref_from_level(self.kek)
    }

    #[inline(never)]
    pub(in crate::sync::mutations) fn key_epoch_hash(&self) -> Result<&'a str, SyncError> {
        req_str(self.kek, "keyEpochHash", "parent KEK")
    }
}

/// Reads the leaf folder and path metadata from a verified `ContainerWriterProjection`.
#[inline(never)]
pub(crate) fn read_projection_leaf(projection: &Value) -> Result<ProjectionLeaf<'_>, SyncError> {
    let arr = |k| projection.get(k).and_then(Value::as_array);
    let path = arr("path")
        .filter(|a| !a.is_empty())
        .ok_or_else(|| SyncError::protocol("projection missing non-empty path"))?;
    let keks = arr("containerKeks")
        .filter(|a| a.len() == path.len())
        .ok_or_else(|| SyncError::protocol("projection containerKeks length must match path"))?;
    let (Some(manifest_bundle), Some(kek)) = (path.last(), keks.last()) else {
        return Err(SyncError::protocol("projection path empty"));
    };
    let state = manifest_bundle
        .get("state")
        .ok_or_else(|| SyncError::protocol("leaf manifest bundle missing state"))?;
    let st_field = |k| req_str(state, k, "leaf state");
    let (container_id, organization_id, metadata_document_id, key_public_key) = (
        st_field("containerId")?,
        st_field("organizationId")?,
        st_field("metadataDocumentId")?,
        st_field("containerKeyPublicKey")?,
    );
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
        key_epoch,
        key_epoch_id,
        key_public_key,
        manifest_bundle,
        state,
        kek,
        parent_manifest_bundle,
        parent_kek,
        path: path.as_slice(),
        container_keks: keks.as_slice(),
    })
}

/// Reads the leaf folder and path metadata from a typed [`ContainerProjectionWire`].
#[inline(never)]
pub(in crate::sync::mutations) fn read_projection_leaf_wire(
    projection: ContainerProjectionWire<'_>,
) -> Result<ProjectionLeaf<'_>, SyncError> {
    read_projection_leaf(projection.as_raw())
}

/// Parses a `ContainerKekKeyringWire` JSON object.
#[inline(never)]
pub(in crate::sync::mutations) fn parse_kek_keyring_wire(
    val: &Value,
) -> Result<ContainerKekKeyringWire, SyncError> {
    let version = u32::try_from(
        val.get("version")
            .and_then(Value::as_u64)
            .ok_or_else(|| SyncError::protocol("container keyring missing version"))?,
    )
    .map_err(|_| SyncError::protocol("container keyring version exceeds u32"))?;
    let field = |k| req_str(val, k, "container keyring").map(str::to_owned);
    Ok(ContainerKekKeyringWire {
        version,
        sealing_suite: field("sealingSuite")?,
        container_id: field("containerId")?,
        container_key_epoch_id: field("containerKeyEpochId")?,
        iv: field("iv")?,
        sealed: field("sealed")?,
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

fn parent_kek_ref_from_level(parent_kek: &Value) -> Result<Value, SyncError> {
    Ok(crate::json_obj! {
        "containerId": req_str(parent_kek, "containerId", "parent KEK")?,
        "containerKeyEpochId": req_str(parent_kek, "containerKeyEpochId", "parent KEK")?,
        "keyEpochHash": req_str(parent_kek, "keyEpochHash", "parent KEK")?,
    })
}

fn collect_path_policy_refs_into(
    path: &[Value],
    group_policies: &StringMap<GroupPrincipalPolicyRef>,
    by_key: &mut BTreeMap<String, Value>,
) {
    for bundle in path {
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
