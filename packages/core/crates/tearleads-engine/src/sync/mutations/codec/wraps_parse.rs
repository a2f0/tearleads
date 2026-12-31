//! Explicit wire-JSON parsing boundary for KEK path unwrapping, author access,
//! stale-level/folder inspection, ancestor repair, and create adoption
//! (`sync/mutations/{wraps,wraps_access,stale_levels,stale_document_folders,ancestor_repair,create_adoption*}.rs`).

use std::fmt;

use serde_json::Value;
use tearleads_core::canonical::{StringMap, StringSet};

use super::plan_parse::parse_kek_keyring_wire;
use crate::sync::SyncError;
use crate::sync::crypto_kek::ContainerKekKeyringWire;
use crate::sync::documents::document_stale_heal_parse::req_positive_u32;
use crate::sync::documents::document_stale_heal_support::req_field;
use crate::sync::folders::folder_group_keys::NewerGroupKeys;
use crate::sync::folders::folder_key_parse::{
    groups_with_a_newer_key_in_state, outdated_levels_in_keks,
};
use crate::sync::mutations::author::GroupPrincipalPolicyRef;
use crate::sync::mutations::projection_verify::{ContainerProjectionWire, DocumentProjectionWire};
use crate::sync::steps::repair::step_repair_parse::parse_group_head;
use crate::sync::trust::principal_sync::ExpectedPrincipalHead;

/// Borrowed wire view over a slice of verified container projections.
#[derive(Clone, Copy)]
#[repr(transparent)]
pub struct ContainerProjectionSliceWire<'a>(&'a [Value]);

impl fmt::Debug for ContainerProjectionSliceWire<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_tuple("ContainerProjectionSliceWire")
            .field(&self.0.len())
            .finish()
    }
}

impl<'a> ContainerProjectionSliceWire<'a> {
    /// Wraps a borrowed slice of container projection JSON values.
    #[must_use]
    pub const fn from_slice(raw: &'a [Value]) -> Self {
        Self(raw)
    }

    /// Number of projections in this slice.
    #[must_use]
    pub const fn len(self) -> usize {
        self.0.len()
    }

    /// Returns `true` when this slice contains no projections.
    #[must_use]
    pub const fn is_empty(self) -> bool {
        self.0.is_empty()
    }

    /// Iterates every container projection in this slice as a [`ContainerProjectionWire`].
    pub fn iter(
        self,
    ) -> std::iter::Map<std::slice::Iter<'a, Value>, fn(&'a Value) -> ContainerProjectionWire<'a>>
    {
        self.0.iter().map(ContainerProjectionWire::from_wire)
    }
}

/// Borrowed `(path, containerKeks)` arrays of matching non-empty length.
#[derive(Clone, Copy)]
pub(in crate::sync::mutations) struct KekPathPairsWire<'a> {
    path: &'a [Value],
    keks: &'a [Value],
}

impl<'a> KekPathPairsWire<'a> {
    pub(in crate::sync::mutations) fn iter(self) -> impl Iterator<Item = RawKekPathPairWire<'a>> {
        self.path
            .iter()
            .zip(self.keks.iter())
            .map(|(bundle, level)| RawKekPathPairWire { bundle, level })
    }
}

/// One raw `(path_bundle, kek_level)` wire pair validated lazily during KEK unwrapping.
#[derive(Clone, Copy)]
pub(in crate::sync::mutations) struct RawKekPathPairWire<'a> {
    bundle: &'a Value,
    level: &'a Value,
}

impl<'a> RawKekPathPairWire<'a> {
    #[inline(never)]
    pub(in crate::sync::mutations) fn parse_level(self) -> Result<KekPathLevelWire<'a>, SyncError> {
        let container_id = self
            .level
            .get("containerId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| SyncError::protocol("KEK level missing containerId"))?;
        let key_epoch_id = self
            .level
            .get("containerKeyEpochId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| SyncError::protocol("KEK level missing containerKeyEpochId"))?;
        let key_epoch = req_positive_u32(
            self.level,
            "containerKeyEpoch",
            "KEK level missing positive containerKeyEpoch",
            "containerKeyEpoch exceeds u32",
        )?;
        Ok(KekPathLevelWire {
            container_id,
            key_epoch_id,
            key_epoch,
            bundle: self.bundle,
            level: self.level,
        })
    }
}

/// Parsed `(recipientKind, recipientId, ...)` entry from a KEK level's `wraps` array.
#[derive(Clone, Copy)]
pub(in crate::sync::mutations) struct ParsedKekWrap<'a> {
    pub(in crate::sync::mutations) recipient_kind: &'a str,
    pub(in crate::sync::mutations) recipient_id: &'a str,
    pub(in crate::sync::mutations) recipient_key_epoch_id: &'a str,
    pub(in crate::sync::mutations) recipient_key_fingerprint: &'a str,
    pub(in crate::sync::mutations) kem_ciphertext: &'a str,
    pub(in crate::sync::mutations) wrapped_key: &'a str,
}

/// Validated KEK level header with lazy bundle public-key, wrap, and keyring readers.
#[derive(Clone, Copy)]
pub(in crate::sync::mutations) struct KekPathLevelWire<'a> {
    pub(in crate::sync::mutations) container_id: &'a str,
    pub(in crate::sync::mutations) key_epoch_id: &'a str,
    pub(in crate::sync::mutations) key_epoch: u32,
    bundle: &'a Value,
    level: &'a Value,
}

impl<'a> KekPathLevelWire<'a> {
    /// Iterates every structurally complete recipient wrap in `level.wraps`.
    pub(in crate::sync::mutations) fn wraps(self) -> impl Iterator<Item = ParsedKekWrap<'a>> {
        self.level
            .get("wraps")
            .and_then(Value::as_array)
            .map_or(&[][..], Vec::as_slice)
            .iter()
            .filter_map(|wrap| {
                Some(ParsedKekWrap {
                    recipient_kind: wrap.get("recipientKind").and_then(Value::as_str)?,
                    recipient_id: wrap.get("recipientId").and_then(Value::as_str)?,
                    recipient_key_epoch_id: wrap
                        .get("recipientKeyEpochId")
                        .and_then(Value::as_str)?,
                    recipient_key_fingerprint: wrap
                        .get("recipientKeyFingerprint")
                        .and_then(Value::as_str)?,
                    kem_ciphertext: wrap.get("kemCipherText").and_then(Value::as_str)?,
                    wrapped_key: wrap.get("wrappedKey").and_then(Value::as_str)?,
                })
            })
    }

    /// Validates that `bundle.state` agrees with `(container_id, key_epoch_id)` and
    /// returns the claimed `containerKeyPublicKey`.
    #[inline(never)]
    pub(in crate::sync::mutations) fn parse_state_public_key(self) -> Result<&'a str, SyncError> {
        let state = self
            .bundle
            .get("state")
            .ok_or_else(|| SyncError::protocol("path bundle missing state"))?;
        if state.get("containerId").and_then(Value::as_str) != Some(self.container_id)
            || state.get("containerKeyEpochId").and_then(Value::as_str) != Some(self.key_epoch_id)
        {
            return Err(SyncError::Crypto(format!(
                "container {} path state disagrees with containerKek {}",
                self.container_id, self.key_epoch_id
            )));
        }
        state
            .get("containerKeyPublicKey")
            .and_then(Value::as_str)
            .ok_or_else(|| SyncError::protocol("path state missing containerKeyPublicKey"))
    }

    /// Parses the optional `keyring` object for epochs `>= 2`.
    #[inline(never)]
    pub(in crate::sync::mutations) fn parse_optional_keyring(
        self,
    ) -> Result<Option<ContainerKekKeyringWire>, SyncError> {
        let Some(kr) = self.level.get("keyring").filter(|v| !v.is_null()) else {
            return Ok(None);
        };
        let wire = parse_kek_keyring_wire(kr).map_err(|err| {
            SyncError::Protocol(format!(
                "malformed container keyring for {}: {err}",
                self.container_id
            ))
        })?;
        Ok(Some(wire))
    }
}

/// Borrowed wire view over one cited entry in a folder state's `referencedPrincipalHeads`.
#[derive(Clone, Copy)]
pub(in crate::sync::mutations) struct CitedGroupHeadWire<'a> {
    pub(in crate::sync::mutations) principal_id: Option<&'a str>,
    pub(in crate::sync::mutations) state_hash: Option<&'a str>,
    pub(in crate::sync::mutations) key_epoch: Option<u64>,
    raw: &'a Value,
}

impl CitedGroupHeadWire<'_> {
    #[must_use]
    pub(in crate::sync::mutations) fn parse_cited_group(self) -> Option<ExpectedPrincipalHead> {
        parse_group_head(self.raw)
    }
}

/// Borrowed wire view over one folder state along a projection `path`.
#[derive(Clone, Copy)]
pub(in crate::sync::mutations) struct StalePathStateWire<'a>(&'a Value);

impl<'a> StalePathStateWire<'a> {
    #[must_use]
    pub(in crate::sync::mutations) fn container_id(self) -> Option<&'a str> {
        container_id(self.0)
    }

    #[must_use]
    pub(in crate::sync::mutations) fn organization_id(self) -> Option<&'a str> {
        self.0.get("organizationId").and_then(Value::as_str)
    }

    pub(in crate::sync::mutations) fn cited_heads(
        self,
    ) -> impl Iterator<Item = CitedGroupHeadWire<'a>> {
        self.0
            .get("referencedPrincipalHeads")
            .and_then(Value::as_array)
            .map_or(&[][..], Vec::as_slice)
            .iter()
            .map(|head| CitedGroupHeadWire {
                principal_id: head.get("principalId").and_then(Value::as_str),
                state_hash: head.get("stateHash").and_then(Value::as_str),
                key_epoch: head.get("keyEpoch").and_then(Value::as_u64),
                raw: head,
            })
    }

    pub(in crate::sync::mutations) fn groups_with_a_newer_key(
        self,
        groups: &StringMap<GroupPrincipalPolicyRef>,
    ) -> Result<NewerGroupKeys<'a>, SyncError> {
        groups_with_a_newer_key_in_state(self.0, groups)
    }
}

impl<'a> ContainerProjectionWire<'a> {
    #[inline(never)]
    pub(in crate::sync::mutations) fn parse_kek_path_pairs(
        self,
    ) -> Result<KekPathPairsWire<'a>, SyncError> {
        let keks = self
            .as_raw()
            .get("containerKeks")
            .and_then(Value::as_array)
            .filter(|arr| !arr.is_empty())
            .ok_or_else(|| SyncError::protocol("projection missing non-empty containerKeks"))?;
        let path = self
            .as_raw()
            .get("path")
            .and_then(Value::as_array)
            .filter(|arr| arr.len() == keks.len())
            .ok_or_else(|| {
                SyncError::protocol("projection path length must match containerKeks")
            })?;
        Ok(KekPathPairsWire {
            path: path.as_slice(),
            keks: keks.as_slice(),
        })
    }

    #[inline(never)]
    pub(in crate::sync::mutations) fn require_path(self) -> Result<&'a [Value], SyncError> {
        self.as_raw()
            .get("path")
            .and_then(Value::as_array)
            .filter(|arr| !arr.is_empty())
            .map(Vec::as_slice)
            .ok_or_else(|| SyncError::protocol("projection missing non-empty path"))
    }

    #[must_use]
    pub(in crate::sync::mutations) fn collect_signed_history_epoch_ids(
        self,
        target_container_id: &str,
        current_epoch_id: &str,
    ) -> StringSet {
        let mut ids = StringSet::new();
        if let Some(keks) = self.as_raw().get("containerKeks").and_then(Value::as_array) {
            for kek in keks {
                if let Some(hist) = kek
                    .get("containerManifestHistory")
                    .and_then(Value::as_array)
                {
                    for bundle in hist {
                        let st = bundle.get("state");
                        if st
                            .and_then(|s| s.get("containerId"))
                            .and_then(Value::as_str)
                            == Some(target_container_id)
                            && let Some(ep_id) = st
                                .and_then(|s| s.get("containerKeyEpochId"))
                                .and_then(Value::as_str)
                            && ep_id != current_epoch_id
                        {
                            let _ = ids.insert(ep_id.to_owned());
                        }
                    }
                }
            }
        }
        ids
    }

    pub(in crate::sync::mutations) fn path_states_wire(
        self,
    ) -> impl Iterator<Item = StalePathStateWire<'a>> {
        path_states(self.as_raw()).map(StalePathStateWire)
    }

    pub(in crate::sync::mutations) fn leaf_container_id(self) -> Option<&'a str> {
        path_states(self.as_raw()).last().and_then(container_id)
    }

    pub(in crate::sync::mutations) fn kek_levels_slice(self) -> &'a [Value] {
        self.as_raw()
            .get("containerKeks")
            .and_then(Value::as_array)
            .map_or(&[][..], Vec::as_slice)
    }

    pub(in crate::sync::mutations) fn outdated_kek_level_ids(
        self,
    ) -> impl Iterator<Item = &'a str> {
        outdated_levels_in_keks(self.kek_levels_slice()).filter(|id| !id.is_empty())
    }

    pub(in crate::sync::mutations) fn path_and_kek_container_ids(
        self,
    ) -> impl Iterator<Item = &'a str> {
        path_states(self.as_raw())
            .chain(self.kek_levels_slice().iter())
            .filter_map(container_id)
    }

    #[must_use]
    pub(in crate::sync::mutations) fn has_direct_grants(self) -> bool {
        self.as_raw()
            .get("path")
            .and_then(Value::as_array)
            .and_then(|arr| arr.last())
            .and_then(|b| b.get("state"))
            .and_then(|s| s.get("directGrants"))
            .and_then(Value::as_array)
            .is_some_and(|grants| !grants.is_empty())
    }

    #[inline(never)]
    pub(in crate::sync::mutations) fn require_container_id(
        self,
        label: &str,
    ) -> Result<&'a str, SyncError> {
        req_field(self.as_raw(), "containerId", label)
    }

    #[inline(never)]
    pub(in crate::sync::mutations) fn parse_adoptable_metadata(
        self,
    ) -> Result<(String, String), &'static str> {
        let meta = self.as_raw().get("metadataDocument");
        let metadata_manifest_hash = meta
            .and_then(|m| m.get("documentManifest"))
            .and_then(|m| m.get("manifestHash"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or("remote projection missing metadataDocument.documentManifest.manifestHash")?
            .to_owned();
        let server_created_at = self
            .as_raw()
            .get("createdAt")
            .and_then(Value::as_str)
            .or_else(|| {
                meta.and_then(|m| m.get("createdAt"))
                    .and_then(Value::as_str)
            })
            .filter(|s| !s.is_empty())
            .unwrap_or_default()
            .to_owned();
        Ok((metadata_manifest_hash, server_created_at))
    }
}

impl<'a> DocumentProjectionWire<'a> {
    /// Returns the `authorizingContainerPaths` array as a typed slice view.
    #[inline(never)]
    pub(in crate::sync) fn authorizing_container_paths(
        self,
    ) -> Result<ContainerProjectionSliceWire<'a>, SyncError> {
        let paths = self
            .as_raw()
            .get("authorizingContainerPaths")
            .and_then(Value::as_array)
            .ok_or_else(|| {
                SyncError::protocol("doc projection missing authorizingContainerPaths")
            })?;
        Ok(ContainerProjectionSliceWire(paths.as_slice()))
    }

    /// Iterates every container path across `authorizingContainerPaths` and
    /// `linkedContainerPublicPaths`.
    pub(in crate::sync) fn linked_container_paths(
        self,
    ) -> impl Iterator<Item = ContainerProjectionWire<'a>> {
        linked_paths(self.as_raw()).map(ContainerProjectionWire::from_wire)
    }
}

pub(crate) fn container_id(level: &Value) -> Option<&str> {
    level.get("containerId").and_then(Value::as_str)
}

pub(crate) fn path_states(projection: &Value) -> impl Iterator<Item = &Value> {
    let path = projection.get("path").and_then(Value::as_array);
    let path = path.into_iter().flatten();
    path.map(|bundle| bundle.get("state").unwrap_or(&Value::Null))
}

/// The paths that a document's keys are wrapped for.
pub(crate) fn linked_paths(doc_projection: &Value) -> impl Iterator<Item = &Value> {
    let paths = ["authorizingContainerPaths", "linkedContainerPublicPaths"].into_iter();
    let paths = paths.filter_map(|field| doc_projection.get(field)?.as_array());
    paths.flatten()
}
