//! Explicit wire-JSON parsing boundary for container and bundle projection
//! verification (`sync/mutations/projection_*.rs`).

use serde_json::Value;
use tearleads_core::canonical::{StringMap, StringSet, canonicalize_json};

use crate::sync::mutations::author::GroupPrincipalPolicyRef;
use crate::sync::mutations::wire_types::MAX_CONTAINER_PATH_LENGTH;
use crate::sync::{SyncError, WriterKeyMap};

macro_rules! wire_value_newtype {
    ($vis:vis struct $name:ident; as_raw: $raw_vis:vis) => {
        #[derive(Clone, Copy)]
        #[repr(transparent)]
        $vis struct $name<'a>(&'a Value);

        impl<'a> $name<'a> {
            #[must_use]
            $vis const fn from_wire(value: &'a Value) -> Self {
                Self(value)
            }

            #[must_use]
            $raw_vis const fn as_raw(self) -> &'a Value {
                self.0
            }
        }
    };
}

macro_rules! wire_slice_newtype {
    ($vis:vis struct $name:ident) => {
        #[derive(Clone, Copy)]
        #[repr(transparent)]
        $vis struct $name<'a>(&'a [Value]);

        impl<'a> $name<'a> {
            #[must_use]
            $vis const fn from_wire(values: &'a [Value]) -> Self {
                Self(values)
            }

            #[must_use]
            $vis const fn as_slice(self) -> &'a [Value] {
                self.0
            }
        }
    };
}

#[path = "projection_verify_doc_parse.rs"]
pub(in crate::sync) mod doc_parse;
#[path = "projection_verify_event_parse.rs"]
mod event_parse;

pub(in crate::sync) use self::event_parse::SignedArtifactWire;
pub(in crate::sync::mutations) use self::event_parse::{
    AccessEventBodyWire, KekLevelWire, KekLevelsWire, KekWrapWire, ManifestStateWire,
    RawManifestWire,
};
use crate::sync::transport::fields_parse::req_str;

#[cfg(test)]
#[path = "projection_verify_parse_tests.rs"]
mod tests;

/// Shared cryptographic trust context for container and document projection verification.
#[derive(Clone, Copy)]
pub(in crate::sync::mutations) struct ProjectionVerifyTrust<'a> {
    pub(in crate::sync::mutations) signer_public_keys: &'a WriterKeyMap,
    pub(in crate::sync::mutations) group_policies: &'a StringMap<GroupPrincipalPolicyRef>,
}

/// Borrowed wire JSON view over an unverified `ContainerWriterProjection`.
#[derive(Clone, Copy)]
#[repr(transparent)]
pub struct ContainerProjectionWire<'a>(&'a Value);

impl std::fmt::Debug for ContainerProjectionWire<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("ContainerProjectionWire(..)")
    }
}

impl<'a> ContainerProjectionWire<'a> {
    /// Wraps a served container writer projection JSON value for verification.
    #[must_use]
    pub const fn from_wire(projection: &'a Value) -> Self {
        Self(projection)
    }

    #[must_use]
    pub(in crate::sync::mutations) const fn as_raw(self) -> &'a Value {
        self.0
    }

    /// Returns `true` iff `containerKeks` and `path` have matching array lengths.
    #[must_use]
    pub(in crate::sync::mutations) fn keks_match_path_len(self) -> bool {
        let len = |field| self.0.get(field).and_then(Value::as_array).map(Vec::len);
        len("containerKeks") == len("path")
    }

    /// Validates and returns the non-empty, depth-bounded `path` bundle slice.
    #[inline(never)]
    pub(in crate::sync::mutations) fn require_valid_path(
        self,
    ) -> Result<ManifestBundleSliceWire<'a>, SyncError> {
        self.0
            .get("path")
            .and_then(Value::as_array)
            .filter(|a| !a.is_empty() && a.len() <= MAX_CONTAINER_PATH_LENGTH)
            .map(|a| ManifestBundleSliceWire(a.as_slice()))
            .ok_or_else(|| SyncError::protocol("projection missing valid path"))
    }

    /// Returns the optional `containerKeks` slice.
    #[must_use]
    pub(in crate::sync::mutations) fn container_keks(self) -> Option<KekLevelsWire<'a>> {
        self.0
            .get("containerKeks")
            .and_then(Value::as_array)
            .map(|a| KekLevelsWire::from_wire(a.as_slice()))
    }

    /// Returns the optional top-level `containerId`.
    #[must_use]
    pub(in crate::sync::mutations) fn container_id(self) -> Option<&'a str> {
        self.0.get("containerId").and_then(Value::as_str)
    }

    /// Returns the optional top-level `organizationId`.
    #[must_use]
    pub(in crate::sync::mutations) fn organization_id(self) -> Option<&'a str> {
        self.0.get("organizationId").and_then(Value::as_str)
    }

    /// Indexes all `path` bundles and `containerKeks[*].containerManifestHistory`
    /// entries by `manifestHash` into `out`.
    pub(in crate::sync::mutations) fn index_bundles_into(self, out: &mut BundleMapWire<'a>) {
        if let Some(path) = self.0.get("path").and_then(Value::as_array) {
            ManifestBundleSliceWire(path.as_slice()).insert_all_into(out);
        }
        if let Some(keks) = self.container_keks() {
            for level in keks.as_slice() {
                if let Some(hist) = KekLevelWire::from_wire(level).manifest_history() {
                    hist.insert_all_into(out);
                }
            }
        }
    }
}

wire_value_newtype!(pub(in crate::sync) struct DeletionProjectionWire; as_raw: pub(in crate::sync::mutations));

/// Parsed fields from a served container deletion projection.
pub(in crate::sync::mutations) struct ParsedDeletionPartsWire<'a> {
    pub(in crate::sync::mutations) event: SignedArtifactWire<'a>,
    pub(in crate::sync::mutations) body: AccessEventBodyWire<'a>,
    pub(in crate::sync::mutations) container_id: &'a Value,
}

impl<'a> DeletionProjectionWire<'a> {
    /// Views the container path portion of this deletion projection.
    #[must_use]
    pub(in crate::sync::mutations) const fn as_container_projection(
        self,
    ) -> ContainerProjectionWire<'a> {
        ContainerProjectionWire(self.0)
    }

    /// Extracts `/deletion/event/event`, `/deletion/event/body`, and `/containerId`.
    #[inline(never)]
    pub(in crate::sync::mutations) fn parse_deletion_parts(
        self,
    ) -> Result<ParsedDeletionPartsWire<'a>, SyncError> {
        let part = |name: &str| {
            self.0
                .pointer(name)
                .ok_or_else(|| SyncError::Protocol(format!("container deletion missing {name}")))
        };
        Ok(ParsedDeletionPartsWire {
            event: SignedArtifactWire::from_wire(part("/deletion/event/event")?),
            body: AccessEventBodyWire::from_wire(part("/deletion/event/body")?),
            container_id: part("/containerId")?,
        })
    }
}

/// Borrowed wire JSON view over an unverified `DocumentWriterProjection`.
#[derive(Clone, Copy)]
#[repr(transparent)]
pub struct DocumentProjectionWire<'a>(&'a Value);

impl std::fmt::Debug for DocumentProjectionWire<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("DocumentProjectionWire(..)")
    }
}

impl<'a> DocumentProjectionWire<'a> {
    /// Wraps a served document writer projection JSON value for verification.
    #[must_use]
    pub const fn from_wire(projection: &'a Value) -> Self {
        Self(projection)
    }

    /// Returns the underlying JSON value.
    #[must_use]
    pub(in crate::sync::mutations) const fn as_raw(self) -> &'a Value {
        self.0
    }
}

wire_value_newtype!(pub(in crate::sync::mutations) struct ManifestBundleWire; as_raw: pub(in crate::sync::mutations));

/// Parsed components of a signed access bundle object.
pub(in crate::sync::mutations) struct SignedAccessBundlePartsWire<'a> {
    pub(in crate::sync::mutations) raw_event: SignedArtifactWire<'a>,
    pub(in crate::sync::mutations) raw_body: AccessEventBodyWire<'a>,
    pub(in crate::sync::mutations) raw_manifest: RawManifestWire<'a>,
    pub(in crate::sync::mutations) claimed_hash: &'a str,
    pub(in crate::sync::mutations) claimed_state: ManifestStateWire<'a>,
    pub(in crate::sync::mutations) claimed_event_hash: Option<&'a str>,
    pub(in crate::sync::mutations) org_and_prev_match_event: bool,
}

impl<'a> ManifestBundleWire<'a> {
    /// Returns `true` when both wire bundles hold equal JSON values.
    #[must_use]
    pub(in crate::sync::mutations) fn json_eq(self, other: Self) -> bool {
        self.0 == other.0
    }

    /// Returns the optional `manifestHash`.
    #[must_use]
    pub(in crate::sync::mutations) fn manifest_hash(self) -> Option<&'a str> {
        self.0.get("manifestHash").and_then(Value::as_str)
    }

    /// Reads the required non-empty `manifestHash`.
    #[inline(never)]
    pub(in crate::sync::mutations) fn req_manifest_hash(
        self,
        label: &str,
    ) -> Result<&'a str, SyncError> {
        req_str(self.0, "manifestHash", label)
    }

    /// Canonicalizes this bundle JSON value for duplicate-hash consistency checks.
    #[inline(never)]
    pub(in crate::sync::mutations) fn canonical_string(self) -> Result<String, SyncError> {
        let raw = serde_json::to_string(self.0)
            .map_err(|err| SyncError::Protocol(format!("failed to serialize bundle: {err}")))?;
        canonicalize_json(&raw)
            .map_err(|err| SyncError::Protocol(format!("failed to canonicalize bundle: {err}")))
    }

    /// Extracts all immediate dependency manifest hashes referenced by this bundle.
    pub(in crate::sync::mutations) fn immediate_dependency_hashes(self) -> Vec<String> {
        let mut deps = Vec::new();
        let mut seen = StringSet::new();
        let ev = self.0.get("event").and_then(|e| e.get("event"));
        let body = self.0.get("event").and_then(|e| e.get("body"));
        if let Some(prev) = ev
            .and_then(|e| e.get("previousManifestHash"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            && seen.insert_str(prev)
        {
            deps.push(prev.to_owned());
        }
        if let Some(pmh) = body
            .and_then(|b| b.get("parentManifestHash"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            && seen.insert_str(pmh)
        {
            deps.push(pmh.to_owned());
        }
        if let Some(arr) = ev
            .and_then(|e| e.get("dependencyManifestHashes"))
            .and_then(Value::as_array)
        {
            for entry in arr {
                if let Some(h) = entry.as_str().filter(|s| !s.is_empty())
                    && seen.insert_str(h)
                {
                    deps.push(h.to_owned());
                }
            }
        }
        deps
    }

    /// Returns `event.event.previousManifestHash`, if present.
    #[must_use]
    pub(in crate::sync::mutations) fn event_previous_manifest_hash(self) -> Option<&'a str> {
        self.0
            .get("event")
            .and_then(|e| e.get("event"))
            .and_then(|e| e.get("previousManifestHash"))
            .and_then(Value::as_str)
    }

    /// Parses the required `event`, `manifest`, `manifestHash`, and `state` fields.
    #[inline(never)]
    pub(in crate::sync::mutations) fn parse_signed_access_parts(
        self,
        label: &str,
    ) -> Result<SignedAccessBundlePartsWire<'a>, SyncError> {
        let ev_obj = self
            .0
            .get("event")
            .and_then(Value::as_object)
            .ok_or_else(|| SyncError::Protocol(format!("{label} bundle missing event object")))?;
        let raw_event = ev_obj
            .get("event")
            .ok_or_else(|| SyncError::Protocol(format!("{label} bundle missing event.event")))?;
        let raw_body = ev_obj
            .get("body")
            .ok_or_else(|| SyncError::Protocol(format!("{label} bundle missing event.body")))?;
        let raw_manifest = self
            .0
            .get("manifest")
            .ok_or_else(|| SyncError::Protocol(format!("{label} bundle missing manifest")))?;
        let claimed_hash = req_str(self.0, "manifestHash", &format!("{label} bundle"))?;
        let state = self
            .0
            .get("state")
            .ok_or_else(|| SyncError::Protocol(format!("{label} bundle missing state")))?;
        let claimed_event_hash = ev_obj
            .get("eventHash")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty());
        let org_and_prev_match_event = state.get("organizationId")
            == raw_event.get("organizationId")
            && state.get("previousManifestHash") == raw_event.get("previousManifestHash");
        Ok(SignedAccessBundlePartsWire {
            raw_event: SignedArtifactWire::from_wire(raw_event),
            raw_body: AccessEventBodyWire::from_wire(raw_body),
            raw_manifest: RawManifestWire::from_wire(raw_manifest),
            claimed_hash,
            claimed_state: ManifestStateWire::from_wire(state),
            claimed_event_hash,
            org_and_prev_match_event,
        })
    }

    /// Reads `state.containerId` and `manifestHash` when both are strings.
    #[must_use]
    pub(in crate::sync::mutations) fn container_id_and_hash(self) -> Option<(&'a str, &'a str)> {
        let cid = self
            .0
            .get("state")
            .and_then(|s| s.get("containerId"))
            .and_then(Value::as_str)?;
        let mh = self.manifest_hash()?;
        Some((cid, mh))
    }

    /// Reads `state.organizationId` and `state.containerId`.
    #[must_use]
    pub(in crate::sync::mutations) fn state_org_and_container_id(
        self,
    ) -> (Option<&'a str>, Option<&'a str>) {
        let state = self.0.get("state");
        (
            state
                .and_then(|s| s.get("organizationId"))
                .and_then(Value::as_str),
            state
                .and_then(|s| s.get("containerId"))
                .and_then(Value::as_str),
        )
    }

    /// Returns the `linkedContainerIds` array from `state.linkedContainerIds`.
    #[inline(never)]
    pub(in crate::sync::mutations) fn linked_container_ids(
        self,
    ) -> Result<Vec<&'a str>, SyncError> {
        self.0
            .pointer("/state/linkedContainerIds")
            .and_then(Value::as_array)
            .and_then(|ids| ids.iter().map(Value::as_str).collect())
            .ok_or_else(|| SyncError::protocol("document manifest missing linkedContainerIds"))
    }
}

/// Borrowed slice of wire manifest bundle JSON objects.
#[derive(Clone, Copy)]
#[repr(transparent)]
pub(crate) struct ManifestBundleSliceWire<'a>(&'a [Value]);

impl<'a> ManifestBundleSliceWire<'a> {
    /// Wraps a slice of wire manifest bundles.
    #[must_use]
    pub(crate) const fn from_wire(bundles: &'a [Value]) -> Self {
        Self(bundles)
    }

    /// Returns an empty manifest bundle slice.
    #[must_use]
    pub(crate) const fn empty() -> Self {
        Self(&[])
    }

    /// Returns the underlying slice.
    #[must_use]
    pub(in crate::sync::mutations) const fn as_slice(self) -> &'a [Value] {
        self.0
    }

    /// Returns the bundle count.
    #[must_use]
    pub(in crate::sync::mutations) const fn len(self) -> usize {
        self.0.len()
    }

    /// Returns `true` when the slice has no bundles.
    #[must_use]
    pub(in crate::sync::mutations) const fn is_empty(self) -> bool {
        self.0.is_empty()
    }

    /// Returns the last bundle in the slice, if any.
    #[must_use]
    pub(in crate::sync::mutations) fn last(self) -> Option<ManifestBundleWire<'a>> {
        self.0.last().map(ManifestBundleWire)
    }

    /// Indexes every bundle with a `manifestHash` into a new [`BundleMapWire`].
    #[must_use]
    pub(in crate::sync::mutations) fn collect_by_hash(self) -> BundleMapWire<'a> {
        let mut out = BundleMapWire::new();
        self.insert_all_into(&mut out);
        out
    }

    /// Inserts every bundle with a `manifestHash` into `out`.
    pub(in crate::sync::mutations) fn insert_all_into(self, out: &mut BundleMapWire<'a>) {
        for b in self.0 {
            if let Some(mh) = b.get("manifestHash").and_then(Value::as_str) {
                let _ = out.0.insert(mh.to_owned(), b);
            }
        }
    }
}

/// Map from `manifestHash` to borrowed wire manifest bundle.
pub(in crate::sync::mutations) struct BundleMapWire<'a>(StringMap<&'a Value>);

impl<'a> BundleMapWire<'a> {
    /// Creates an empty bundle lookup map.
    #[must_use]
    pub(in crate::sync::mutations) fn new() -> Self {
        Self(StringMap::new())
    }

    /// Inserts a bundle under `manifest_hash`, returning any replaced bundle.
    pub(in crate::sync::mutations) fn insert(
        &mut self,
        manifest_hash: String,
        bundle: ManifestBundleWire<'a>,
    ) -> Option<ManifestBundleWire<'a>> {
        self.0
            .insert(manifest_hash, bundle.0)
            .map(ManifestBundleWire)
    }

    /// Extends this map with entries from `other`.
    pub(in crate::sync::mutations) fn extend(&mut self, other: Self) {
        self.0.extend(other.0);
    }

    /// Looks up a bundle by `manifestHash`.
    #[must_use]
    pub(in crate::sync::mutations) fn get(&self, mh: &str) -> Option<ManifestBundleWire<'a>> {
        self.0.get(mh).copied().map(ManifestBundleWire)
    }

    /// Returns `true` when `mh` is present.
    #[must_use]
    pub(in crate::sync::mutations) fn contains_key(&self, mh: &str) -> bool {
        self.0.contains_key(mh)
    }

    /// Exposes the raw reference map for downstream cited-path helpers.
    #[must_use]
    pub(in crate::sync::mutations) const fn as_raw_map(&self) -> &StringMap<&'a Value> {
        &self.0
    }
}
