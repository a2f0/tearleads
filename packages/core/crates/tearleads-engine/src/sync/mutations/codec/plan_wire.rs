//! Explicit wire-JSON grant, keyring, and speculative-KEK serialization helpers
//! for container mutation planners (`sync/mutations/plan_*.rs`).

use std::collections::BTreeMap;

use serde_json::Value;
use tearleads_core::canonical::{StringMap, StringSet, compare_canonical_strings};

use super::ack_parse::{expected_targets_json, req_str};
use super::plan_parse::{ProjectionLeaf, manifest_ref_from_bundle, parse_kek_keyring_wire};
use crate::sync::SyncError;
use crate::sync::crypto_kek::ContainerKekKeyringWire;
use crate::sync::crypto_kek_wrap::{
    compute_container_kek_recipient_target_hash, compute_container_key_epoch_hash,
};
use crate::sync::mutations::author::{DerivedAccessManifestResult, GroupPrincipalPolicyRef};
use crate::sync::mutations::projection_verify::ContainerProjectionWire;
use crate::sync::mutations::wire_types::ContainerMutationPlanHead;

/// Parsed `(subjectType, subjectId)` pair from a direct-grant wire JSON entry.
#[derive(Clone, Copy)]
pub(in crate::sync::mutations) struct DirectGrantEntry<'a> {
    pub(in crate::sync::mutations) subject_type: &'a str,
    pub(in crate::sync::mutations) subject_id: &'a str,
}

/// Borrowed slice of direct-grant JSON objects produced or read during planning.
#[derive(Clone, Copy)]
#[repr(transparent)]
pub(in crate::sync::mutations) struct DirectGrantsWire<'a>(&'a [Value]);

impl<'a> DirectGrantsWire<'a> {
    #[must_use]
    pub(in crate::sync::mutations) const fn from_slice(grants: &'a [Value]) -> Self {
        Self(grants)
    }

    /// Parses every `(subjectType, subjectId)` entry in order.
    #[inline(never)]
    pub(in crate::sync::mutations) fn parse_entries(
        self,
    ) -> Result<Vec<DirectGrantEntry<'a>>, SyncError> {
        let mut out = Vec::with_capacity(self.0.len());
        for grant in self.0 {
            out.push(DirectGrantEntry {
                subject_type: req_str(grant, "subjectType", "direct grant")?,
                subject_id: req_str(grant, "subjectId", "direct grant")?,
            });
        }
        Ok(out)
    }

    /// Returns required `subjectId` values for every `"user"` grant in order.
    #[inline(never)]
    pub(in crate::sync::mutations) fn user_grant_ids(self) -> Result<Vec<&'a str>, SyncError> {
        let mut ids = Vec::new();
        for grant in self.0 {
            if grant.get("subjectType").and_then(Value::as_str) == Some("user") {
                ids.push(req_str(grant, "subjectId", "direct user grant")?);
            }
        }
        Ok(ids)
    }
}

/// Parsed entry from `referencedUserDeviceHeads` in a derived container state.
pub(in crate::sync::mutations) struct DerivedUserDeviceHead<'a> {
    pub(in crate::sync::mutations) user_id: &'a str,
    pub(in crate::sync::mutations) state_hash: &'a str,
    pub(in crate::sync::mutations) key_fingerprint: &'a str,
    pub(in crate::sync::mutations) user_key_epoch: u32,
}

/// Borrowed view over a derived manifest `state` JSON object.
#[derive(Clone, Copy)]
#[repr(transparent)]
pub(in crate::sync::mutations) struct DerivedStateWire<'a>(&'a Value);

impl<'a> DerivedStateWire<'a> {
    #[must_use]
    pub(in crate::sync::mutations) const fn from_derived(
        derived: &'a DerivedAccessManifestResult,
    ) -> Self {
        Self(&derived.state)
    }

    /// Returns the set of direct `"user"` grant IDs in this state.
    #[must_use]
    pub(in crate::sync::mutations) fn direct_user_ids(self) -> StringSet {
        self.0
            .get("directGrants")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter(|g| g.get("subjectType").and_then(Value::as_str) == Some("user"))
            .filter_map(|g| g.get("subjectId").and_then(Value::as_str))
            .collect()
    }

    /// Parses every `referencedUserDeviceHeads` entry belonging to `direct_user_ids`.
    #[inline(never)]
    pub(in crate::sync::mutations) fn user_device_heads_for(
        self,
        direct_user_ids: &StringSet,
    ) -> Result<Vec<DerivedUserDeviceHead<'a>>, SyncError> {
        let mut out = Vec::new();
        if let Some(heads) = self
            .0
            .get("referencedUserDeviceHeads")
            .and_then(Value::as_array)
        {
            for head in heads {
                let user_id = req_str(head, "userId", "referencedUserDeviceHead")?;
                if !direct_user_ids.contains(user_id) {
                    continue;
                }
                let state_hash = req_str(head, "userDeviceStateHash", "referencedUserDeviceHead")?;
                let key_fingerprint = req_str(head, "keyFingerprint", "referencedUserDeviceHead")?;
                let ep_u64 = head
                    .get("userKeyEpoch")
                    .and_then(Value::as_u64)
                    .filter(|&e| e >= 1)
                    .ok_or_else(|| {
                        SyncError::protocol("referencedUserDeviceHead missing userKeyEpoch")
                    })?;
                let user_key_epoch = u32::try_from(ep_u64)
                    .map_err(|_| SyncError::protocol("userKeyEpoch exceeds u32"))?;
                out.push(DerivedUserDeviceHead {
                    user_id,
                    state_hash,
                    key_fingerprint,
                    user_key_epoch,
                });
            }
        }
        Ok(out)
    }
}

impl<'a> ProjectionLeaf<'a> {
    #[must_use]
    pub(in crate::sync::mutations) fn parent_manifest_hash_json(&self) -> Value {
        self.state
            .get("parentManifestHash")
            .cloned()
            .unwrap_or(Value::Null)
    }

    #[inline(never)]
    pub(in crate::sync::mutations) fn parse_keyring_wire(
        &self,
    ) -> Result<ContainerKekKeyringWire, SyncError> {
        let prev_kr_val = self
            .kek
            .get("keyring")
            .filter(|v| !v.is_null())
            .ok_or_else(|| {
                SyncError::Protocol(format!(
                    "container {} at epoch {} is missing sealed keyring",
                    self.container_id, self.key_epoch
                ))
            })?;
        parse_kek_keyring_wire(prev_kr_val)
    }

    /// Clones `self.state[field]` as-is when present, defaulting only missing
    /// fields to `[]`. Used by `container.recite` so malformed non-array values
    /// are passed through to `tearleads-core` for rejection instead of being
    /// silently coerced to an empty array.
    #[must_use]
    pub(in crate::sync::mutations) fn state_field_or_empty_array(&self, field: &str) -> Value {
        self.state
            .get(field)
            .cloned()
            .unwrap_or_else(|| Value::Array(Vec::new()))
    }

    #[must_use]
    pub(in crate::sync::mutations) fn direct_grants_json(&self) -> Vec<Value> {
        self.state
            .get("directGrants")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()
    }

    #[must_use]
    pub(in crate::sync::mutations) fn referenced_principal_heads_json(&self) -> Vec<Value> {
        self.state
            .get("referencedPrincipalHeads")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()
    }

    #[must_use]
    pub(in crate::sync::mutations) fn referenced_user_device_heads_json(&self) -> Vec<Value> {
        self.state
            .get("referencedUserDeviceHeads")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()
    }

    /// Looks up `(userKeyEpoch, userDeviceStateHash)` cited for `user_id` in this state.
    #[must_use]
    pub(in crate::sync::mutations) fn named_user_device_head(
        &self,
        user_id: &str,
    ) -> Option<(Option<u64>, Option<&'a str>)> {
        let heads = self
            .state
            .get("referencedUserDeviceHeads")
            .and_then(Value::as_array)?;
        let named = heads
            .iter()
            .find(|head| head.get("userId").and_then(Value::as_str) == Some(user_id))?;
        Some((
            named.get("userKeyEpoch").and_then(Value::as_u64),
            named.get("userDeviceStateHash").and_then(Value::as_str),
        ))
    }

    /// Merges cited `referencedPrincipalHeads` from this state with live
    /// `group_policies` for every direct `"group"` grant in `direct_grants`.
    pub(in crate::sync::mutations) fn merged_principal_heads(
        &self,
        direct_grants: DirectGrantsWire<'_>,
        group_policies: &StringMap<GroupPrincipalPolicyRef>,
    ) -> Vec<Value> {
        let mut by_id: BTreeMap<String, Value> = BTreeMap::new();
        if let Some(prev_heads) = self
            .state
            .get("referencedPrincipalHeads")
            .and_then(Value::as_array)
        {
            for head in prev_heads {
                if let Some(pid) = head.get("principalId").and_then(Value::as_str) {
                    let _ = by_id.insert(pid.to_owned(), head.clone());
                }
            }
        }
        for grant in direct_grants.0 {
            if grant.get("subjectType").and_then(Value::as_str) == Some("group")
                && let Some(pid) = grant.get("subjectId").and_then(Value::as_str)
                && let Some(live) = group_policies.get(pid)
            {
                let _ = by_id.insert(pid.to_owned(), live.referenced_principal_head_json());
            }
        }
        by_id.into_values().collect()
    }

    #[must_use]
    pub(in crate::sync::mutations) fn current_wraps_json(&self) -> Vec<Value> {
        self.kek
            .get("wraps")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()
    }

    #[inline(never)]
    pub(in crate::sync::mutations) fn require_key_epoch_json(&self) -> Result<Value, SyncError> {
        self.kek
            .get("keyEpoch")
            .cloned()
            .ok_or_else(|| SyncError::protocol("leaf KEK missing keyEpoch"))
    }

    #[must_use]
    pub(in crate::sync::mutations) fn previous_keyring_json(&self) -> Option<Value> {
        self.kek.get("keyring").filter(|v| !v.is_null()).cloned()
    }

    #[inline(never)]
    pub(in crate::sync::mutations) fn collect_same_epoch_history_refs(
        &self,
    ) -> Result<Vec<Value>, SyncError> {
        let mut seen = StringSet::new();
        let mut refs = Vec::new();
        let leaf_ref = self.manifest_ref()?;
        if let Some(mh) = leaf_ref.get("manifestHash").and_then(Value::as_str) {
            let _ = seen.insert(mh.to_owned());
        }
        refs.push(leaf_ref);
        if let Some(hist) = self
            .kek
            .get("containerManifestHistory")
            .and_then(Value::as_array)
        {
            for bundle in hist {
                if bundle
                    .get("state")
                    .and_then(|s| s.get("containerKeyEpochId"))
                    .and_then(Value::as_str)
                    == Some(self.key_epoch_id)
                    && let Some(mh) = bundle.get("manifestHash").and_then(Value::as_str)
                    && seen.insert(mh.to_owned())
                {
                    refs.push(manifest_ref_from_bundle(bundle)?);
                }
            }
        }
        Ok(refs)
    }

    /// Collects the predecessor manifest history to carry into a rotated KEK level.
    pub(in crate::sync::mutations) fn collect_rotation_history(
        &self,
        include_ancestors: bool,
    ) -> Vec<Value> {
        let mut history = vec![self.manifest_bundle.clone()];
        if let Some(prev_hist) = self
            .kek
            .get("containerManifestHistory")
            .and_then(Value::as_array)
        {
            history.extend(prev_hist.iter().cloned());
        }
        if include_ancestors {
            let (anc_path, anc_keks) = self.ancestor_slices();
            history.extend(anc_path.iter().cloned());
            for anc_kek in anc_keks {
                if let Some(ah) = anc_kek
                    .get("containerManifestHistory")
                    .and_then(Value::as_array)
                {
                    history.extend(ah.iter().cloned());
                }
            }
        }
        history
    }
}

/// Extracts `policyEvidence` from a parent projection, defaulting to empty evidence.
#[must_use]
pub(in crate::sync::mutations) fn policy_evidence_or_default(
    projection: ContainerProjectionWire<'_>,
) -> Value {
    projection
        .as_raw()
        .get("policyEvidence")
        .cloned()
        .unwrap_or_else(|| {
            crate::json_obj! {
                "organization": Value::Null,
                "organizationPayloads": crate::json_arr![],
                "groups": crate::json_arr![],
            }
        })
}

/// Extracts `(path, containerKeks)` arrays from an ancestor override projection.
#[inline(never)]
pub(in crate::sync::mutations) fn ancestor_override_path_and_keks(
    ancestors: ContainerProjectionWire<'_>,
) -> Result<(Vec<Value>, Vec<Value>), SyncError> {
    let anc_path = ancestors
        .as_raw()
        .get("path")
        .and_then(Value::as_array)
        .cloned()
        .ok_or_else(|| SyncError::protocol("ancestor override missing path"))?;
    let anc_keks = ancestors
        .as_raw()
        .get("containerKeks")
        .and_then(Value::as_array)
        .cloned()
        .ok_or_else(|| SyncError::protocol("ancestor override missing containerKeks"))?;
    Ok((anc_path, anc_keks))
}

/// Clones `previous` with updated `parentContainerId`, `path`, and `containerKeks`.
#[must_use]
pub(in crate::sync::mutations) fn replace_projection_path_and_keks(
    previous: ContainerProjectionWire<'_>,
    parent_id: Option<&str>,
    next_path: Vec<Value>,
    next_keks: Vec<Value>,
) -> Value {
    let mut out = previous.as_raw().clone();
    if let Some(obj) = out.as_object_mut() {
        obj.insert(
            "parentContainerId".to_owned(),
            parent_id.map_or(Value::Null, |id| Value::String(id.to_owned())),
        );
        obj.insert("path".to_owned(), Value::Array(next_path));
        obj.insert("containerKeks".to_owned(), Value::Array(next_keks));
    }
    out
}

/// Inputs for [`build_speculative_kek_level`].
pub(crate) struct SpeculativeKekLevelInput<'a> {
    /// Positive KEK epoch number.
    pub(crate) key_epoch_num: u32,
    /// Target container UUID.
    pub(crate) container_id: &'a str,
    /// Committed `containerKeyEpochId`.
    pub(crate) key_epoch_id: &'a str,
    /// Access manifest hash committed at this level.
    pub(crate) manifest_hash: &'a str,
    /// Parent `containerKeyEpochId`, if this container is not a root.
    pub(crate) parent_key_epoch_id: Option<&'a str>,
    /// Optional sealed keyring JSON for epochs `>= 2`.
    pub(crate) keyring: Option<&'a Value>,
    /// Signed `ContainerKeyEpoch` JSON object.
    pub(crate) key_epoch: &'a Value,
    /// Recipient KEK wrap JSON entries.
    pub(crate) wraps: &'a [Value],
    /// Carried predecessor manifest history bundles.
    pub(crate) history: &'a [Value],
}

/// Synthesizes one speculative `containerKeks` level JSON object with canonical
/// `keyEpochHash`, `keyTargetHash`, `recipientTargets`, and sorted `wraps`.
#[inline(never)]
pub(crate) fn build_speculative_kek_level(
    input: &SpeculativeKekLevelInput<'_>,
) -> Result<Value, SyncError> {
    let targets = expected_targets_json(input.wraps)?;
    let key_epoch_hash = compute_container_key_epoch_hash(input.key_epoch)?;
    let key_target_hash =
        compute_container_kek_recipient_target_hash(&Value::Array(targets.clone()))?;
    let mut sorted_wraps = input.wraps.to_vec();
    sort_container_wraps_canonically(&mut sorted_wraps);
    Ok(crate::json_obj! {
        "containerId": input.container_id,
        "accessManifestHash": input.manifest_hash,
        "containerKeyEpoch": input.key_epoch_num,
        "containerKeyEpochId": input.key_epoch_id,
        "containerManifestHistory": input.history,
        "keyEpoch": input.key_epoch,
        "keyEpochHash": key_epoch_hash,
        "keyring": input.keyring.cloned().unwrap_or(Value::Null),
        "keyTargetHash": key_target_hash,
        "parentContainerKeyEpochId": input.parent_key_epoch_id,
        "recipientTargets": targets,
        "wraps": sorted_wraps,
    })
}

/// Sorts container KEK wrap JSON entries canonically by
/// `(containerKeyEpochId, recipientKind, recipientId, recipientKeyEpochId)`.
pub(in crate::sync::mutations) fn sort_container_wraps_canonically(wraps: &mut [Value]) {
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

/// Extracts `previousManifestHash` and `keyEpoch.parentContainerKeyEpochId` from a rotation head.
#[inline(never)]
pub(in crate::sync::mutations) fn rotation_head_links(
    head: &ContainerMutationPlanHead,
) -> Result<(Option<&str>, &Value, Option<&str>), SyncError> {
    let expected_prev_hash = head
        .state
        .get("previousManifestHash")
        .and_then(Value::as_str);
    let key_epoch = head
        .key_epoch
        .as_ref()
        .ok_or_else(|| SyncError::protocol("rotation plan missing keyEpoch"))?;
    let parent_ep_id = key_epoch
        .get("parentContainerKeyEpochId")
        .and_then(Value::as_str);
    Ok((expected_prev_hash, key_epoch, parent_ep_id))
}
