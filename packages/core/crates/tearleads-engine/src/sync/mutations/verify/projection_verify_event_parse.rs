//! Explicit wire-JSON parsing boundary for signed access events, manifest
//! states, and container KEK level records.

use serde_json::Value;
use tearleads_core::canonical::StringMap;

use super::ManifestBundleSliceWire;
use crate::sync::SyncError;
use crate::sync::crypto_kek_wrap::{
    compute_container_kek_recipient_target_hash, compute_container_key_epoch_hash,
};
use crate::sync::mutations::ack_verify::expected_targets_json;
use crate::sync::mutations::author::GroupPrincipalPolicyRef;
use crate::sync::transport::fields_parse::req_str;

wire_value_newtype!(pub(in crate::sync) struct SignedArtifactWire; as_raw: pub(in crate::sync));

impl<'a> SignedArtifactWire<'a> {
    /// Reads `(signerUserId, signerDeviceId, signerKeyFingerprint)`.
    #[inline(never)]
    pub(in crate::sync::mutations) fn signer_identity(
        self,
    ) -> Result<(&'a str, &'a str, &'a str), SyncError> {
        Ok((
            req_str(self.0, "signerUserId", "signed object")?,
            req_str(self.0, "signerDeviceId", "signed object")?,
            req_str(self.0, "signerKeyFingerprint", "signed object")?,
        ))
    }

    /// Reads `signerUserId` with a contextual label.
    #[inline(never)]
    pub(in crate::sync::mutations) fn signer_user_id(
        self,
        label: &str,
    ) -> Result<&'a str, SyncError> {
        req_str(self.0, "signerUserId", label)
    }

    /// Reads optional `previousManifestHash`.
    #[must_use]
    pub(in crate::sync::mutations) fn previous_manifest_hash(self) -> Option<&'a str> {
        self.0.get("previousManifestHash").and_then(Value::as_str)
    }

    /// Reads `dependencyManifestHashes`, ignoring missing or non-string entries.
    pub(in crate::sync::mutations) fn dependency_manifest_hashes_lossy(self) -> Vec<String> {
        self.0
            .get("dependencyManifestHashes")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
                    .collect()
            })
            .unwrap_or_default()
    }

    /// Reads required non-empty string entries of `dependencyManifestHashes`.
    #[inline(never)]
    pub(in crate::sync::mutations) fn require_dependency_manifest_hashes(
        self,
    ) -> Result<Vec<String>, SyncError> {
        let arr = self
            .0
            .get("dependencyManifestHashes")
            .and_then(Value::as_array)
            .ok_or_else(|| {
                SyncError::protocol("document event missing dependencyManifestHashes")
            })?;
        let mut out = Vec::with_capacity(arr.len());
        for v in arr {
            let h = v.as_str().filter(|s| !s.is_empty()).ok_or_else(|| {
                SyncError::protocol("document dependencyManifestHashes entry must be string")
            })?;
            out.push(h.to_owned());
        }
        Ok(out)
    }

    /// Reads a required array of strings (`openingContainerManifestHashes` / `authorizingManifestHashes`).
    #[inline(never)]
    pub(in crate::sync::mutations) fn hash_list(
        self,
        field: &str,
    ) -> Result<Vec<&'a str>, SyncError> {
        self.0
            .get(field)
            .and_then(Value::as_array)
            .and_then(|hashes| hashes.iter().map(Value::as_str).collect())
            .ok_or_else(|| SyncError::Protocol(format!("signedBundle missing {field}")))
    }

    /// Reads required `linkSetManifestHash` from `signedBundle`.
    #[inline(never)]
    pub(in crate::sync::mutations) fn link_set_manifest_hash(self) -> Result<&'a str, SyncError> {
        req_str(self.0, "linkSetManifestHash", "signedBundle")
    }
}

wire_value_newtype!(pub(in crate::sync::mutations) struct AccessEventBodyWire; as_raw: pub(in crate::sync::mutations));

impl<'a> AccessEventBodyWire<'a> {
    /// Reads required `eventType`.
    #[inline(never)]
    pub(in crate::sync::mutations) fn event_type(self, label: &str) -> Result<&'a str, SyncError> {
        req_str(self.0, "eventType", label)
    }

    /// Reads optional non-empty `parentContainerId`.
    #[must_use]
    pub(in crate::sync::mutations) fn parent_container_id_opt(self) -> Option<&'a str> {
        self.0
            .get("parentContainerId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
    }

    /// Reads required `parentContainerId`.
    #[inline(never)]
    pub(in crate::sync::mutations) fn req_parent_container_id(
        self,
        label: &str,
    ) -> Result<&'a str, SyncError> {
        req_str(self.0, "parentContainerId", label)
    }

    /// Reads optional `parentManifestHash`.
    #[must_use]
    pub(in crate::sync::mutations) fn parent_manifest_hash_opt(self) -> Option<&'a str> {
        self.0.get("parentManifestHash").and_then(Value::as_str)
    }

    /// Reads required `containerManifestHash` from a document event body.
    #[inline(never)]
    pub(in crate::sync::mutations) fn req_container_manifest_hash(
        self,
        label: &str,
    ) -> Result<&'a str, SyncError> {
        req_str(self.0, "containerManifestHash", label)
    }

    /// Builds `body_members` JSON for `container.create` verification.
    pub(in crate::sync::mutations) fn build_create_body_members(
        self,
        signer_user_id: &str,
        group_policies: &StringMap<GroupPrincipalPolicyRef>,
    ) -> Value {
        let Some(heads) = self
            .0
            .get("referencedPrincipalHeads")
            .and_then(Value::as_array)
        else {
            return Value::Array(Vec::new());
        };
        let members: Vec<Value> = heads
            .iter()
            .filter_map(|h| {
                let parsed =
                    crate::sync::mutations::codec::author_wire::ReferencedPrincipalHeadRef::from_wire(
                        h,
                    )?;
                let is_mem = group_policies
                    .get(parsed.principal_id)
                    .is_some_and(|p| p.is_user_member_at_referenced_head(parsed, signer_user_id));
                is_mem.then(|| {
                    crate::json_obj! {
                        "principalType": parsed.principal_type,
                        "principalId": parsed.principal_id,
                    }
                })
            })
            .collect();
        Value::Array(members)
    }
}

wire_value_newtype!(pub(in crate::sync::mutations) struct ManifestStateWire; as_raw: pub(in crate::sync::mutations));

impl ManifestStateWire<'_> {
    /// Returns `true` when the derived JSON value equals this claimed state.
    #[must_use]
    pub(in crate::sync::mutations) fn matches_derived(self, derived: &Value) -> bool {
        *derived == *self.0
    }
}

wire_value_newtype!(pub(in crate::sync::mutations) struct RawManifestWire; as_raw: pub(in crate::sync::mutations));
wire_slice_newtype!(pub(in crate::sync::mutations) struct KekLevelsWire);

/// Borrowed wire view over one `containerKeks` level JSON object.
#[derive(Clone, Copy)]
#[repr(transparent)]
pub(in crate::sync::mutations) struct KekLevelWire<'a>(&'a Value);

/// Parsed scalar identity fields of one `containerKeks` level object.
pub(in crate::sync::mutations) struct ParsedKekLevelWire<'a> {
    pub(in crate::sync::mutations) container_id: &'a str,
    pub(in crate::sync::mutations) key_epoch_id: &'a str,
    pub(in crate::sync::mutations) key_epoch_num: Option<u64>,
    pub(in crate::sync::mutations) claimed_key_epoch_hash: &'a str,
    pub(in crate::sync::mutations) level_parent: Option<&'a str>,
    pub(in crate::sync::mutations) ke_container_id: &'a str,
    pub(in crate::sync::mutations) ke_id: &'a str,
    pub(in crate::sync::mutations) ke_epoch_num: Option<u64>,
    pub(in crate::sync::mutations) ke_parent: Option<&'a str>,
}

wire_slice_newtype!(pub(in crate::sync::mutations) struct KekWrapsWire);

/// Borrowed wire view over one `containerKeks[*].wraps[*]` entry.
#[derive(Clone, Copy)]
#[repr(transparent)]
pub(in crate::sync::mutations) struct KekWrapWire<'a>(&'a Value);

/// Parsed fields of one `containerKeks[*].wraps[*]` entry.
pub(in crate::sync::mutations) struct ParsedKekWrapWire<'a> {
    pub(in crate::sync::mutations) container_key_epoch_id: &'a str,
    pub(in crate::sync::mutations) recipient_kind: &'a str,
    pub(in crate::sync::mutations) recipient_id: &'a str,
    pub(in crate::sync::mutations) recipient_key_epoch_id: Option<&'a str>,
}

impl<'a> KekWrapWire<'a> {
    #[must_use]
    pub(in crate::sync::mutations) const fn from_wire(value: &'a Value) -> Self {
        Self(value)
    }

    /// Parses required fields of one `wraps[*]` entry lazily during verification.
    #[inline(never)]
    pub(in crate::sync::mutations) fn parse_entry(
        self,
    ) -> Result<ParsedKekWrapWire<'a>, SyncError> {
        Ok(ParsedKekWrapWire {
            container_key_epoch_id: req_str(self.0, "containerKeyEpochId", "containerKek wrap")?,
            recipient_kind: req_str(self.0, "recipientKind", "containerKek wrap")?,
            recipient_id: req_str(self.0, "recipientId", "containerKek wrap")?,
            recipient_key_epoch_id: self.0.get("recipientKeyEpochId").and_then(Value::as_str),
        })
    }
}

impl<'a> KekLevelWire<'a> {
    /// Wraps a decoded `containerKeks` level JSON object.
    #[must_use]
    pub(in crate::sync::mutations) const fn from_wire(level: &'a Value) -> Self {
        Self(level)
    }

    /// Returns `containerManifestHistory` slice, if present.
    #[must_use]
    pub(in crate::sync::mutations) fn manifest_history(
        self,
    ) -> Option<ManifestBundleSliceWire<'a>> {
        self.0
            .get("containerManifestHistory")
            .and_then(Value::as_array)
            .map(|a| ManifestBundleSliceWire::from_wire(a.as_slice()))
    }

    /// Returns optional `parentContainerKeyEpochId`.
    #[must_use]
    pub(in crate::sync::mutations) fn parent_key_epoch_id(self) -> Option<&'a str> {
        self.0
            .get("parentContainerKeyEpochId")
            .and_then(Value::as_str)
    }

    /// Parses scalar identity fields required for KEK level verification.
    #[inline(never)]
    pub(in crate::sync::mutations) fn parse_identity(
        self,
    ) -> Result<ParsedKekLevelWire<'a>, SyncError> {
        let key_epoch = self
            .0
            .get("keyEpoch")
            .ok_or_else(|| SyncError::protocol("containerKek missing keyEpoch"))?;
        Ok(ParsedKekLevelWire {
            container_id: req_str(self.0, "containerId", "containerKek")?,
            key_epoch_id: req_str(self.0, "containerKeyEpochId", "containerKek")?,
            key_epoch_num: self.0.get("containerKeyEpoch").and_then(Value::as_u64),
            claimed_key_epoch_hash: req_str(self.0, "keyEpochHash", "containerKek")?,
            level_parent: self.parent_key_epoch_id(),
            ke_container_id: req_str(key_epoch, "containerId", "keyEpoch")?,
            ke_id: req_str(key_epoch, "id", "keyEpoch")?,
            ke_epoch_num: key_epoch.get("keyEpoch").and_then(Value::as_u64),
            ke_parent: key_epoch
                .get("parentContainerKeyEpochId")
                .and_then(Value::as_str),
        })
    }

    /// Reads required `keyTargetHash` lazily after wrap identity checks.
    #[inline(never)]
    pub(in crate::sync::mutations) fn require_target_hash(self) -> Result<&'a str, SyncError> {
        req_str(self.0, "keyTargetHash", "containerKek")
    }

    /// Computes the canonical hash of this level's `keyEpoch` object.
    #[inline(never)]
    pub(in crate::sync::mutations) fn compute_key_epoch_hash(self) -> Result<String, SyncError> {
        let key_epoch = self
            .0
            .get("keyEpoch")
            .ok_or_else(|| SyncError::protocol("containerKek missing keyEpoch"))?;
        compute_container_key_epoch_hash(key_epoch)
    }

    /// Returns the raw `wraps` array slice for lazy per-entry verification.
    #[inline(never)]
    pub(in crate::sync::mutations) fn wraps(
        self,
        cid: &str,
    ) -> Result<KekWrapsWire<'a>, SyncError> {
        self.require_wraps_slice(cid).map(KekWrapsWire::from_wire)
    }

    /// Computes the recipient-target hash derived from `wraps`.
    #[inline(never)]
    pub(in crate::sync::mutations) fn compute_wraps_target_hash(
        self,
        cid: &str,
    ) -> Result<String, SyncError> {
        let targets = expected_targets_json(self.require_wraps_slice(cid)?)?;
        compute_container_kek_recipient_target_hash(&Value::Array(targets))
    }

    /// Computes the recipient-target hash of optional non-null `recipientTargets`.
    #[inline(never)]
    pub(in crate::sync::mutations) fn compute_served_targets_hash(
        self,
    ) -> Result<Option<String>, SyncError> {
        self.0
            .get("recipientTargets")
            .filter(|v| !v.is_null())
            .map(compute_container_kek_recipient_target_hash)
            .transpose()
    }

    fn require_wraps_slice(self, cid: &str) -> Result<&'a [Value], SyncError> {
        self.0
            .get("wraps")
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .ok_or_else(|| SyncError::Protocol(format!("containerKek for {cid} missing wraps")))
    }
}
