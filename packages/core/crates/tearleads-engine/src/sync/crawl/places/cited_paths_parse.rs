//! Wire-boundary parsers, bundle indexers, and zero-cost verified wrappers for
//! cited container-path reconstruction and document/container lineage floors
//! consumed by `cited_paths` and `cited_paths_floors`.

use std::collections::BTreeMap;

use serde_json::Value;
use tearleads_core::canonical::StringMap;

use crate::sync::SyncError;
use crate::sync::documents::document_stale_heal_support::req_field;

/// Zero-cost borrowed view over one verified container manifest bundle or
/// canonical `{ manifestHash, state, principals }` container path entry.
#[derive(Debug, Clone, Copy)]
#[repr(transparent)]
pub(crate) struct CitedContainerEntryRef<'a>(&'a Value);

impl<'a> CitedContainerEntryRef<'a> {
    /// Wraps a verified container bundle or canonical container path entry JSON value.
    #[must_use]
    pub(crate) const fn from_verified(entry: &'a Value) -> Self {
        Self(entry)
    }

    /// Returns the underlying verified container JSON value.
    #[must_use]
    pub(crate) const fn as_raw(self) -> &'a Value {
        self.0
    }

    /// Extracts `manifestHash` if present as a string.
    #[must_use]
    pub(crate) fn manifest_hash(self) -> Option<&'a str> {
        self.0.get("manifestHash").and_then(Value::as_str)
    }

    /// Extracts a required non-empty string field from `state.<field>`.
    ///
    /// # Errors
    /// Returns [`SyncError::Protocol`] when `state.<field>` is missing or empty.
    #[inline(never)]
    pub(crate) fn state_str(self, field: &str) -> Result<&'a str, SyncError> {
        self.0
            .get("state")
            .and_then(|s| s.get(field))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                SyncError::Protocol(format!(
                    "verified container path entry missing state.{field}"
                ))
            })
    }

    /// Extracts non-empty `state.containerId`.
    #[must_use]
    pub(crate) fn container_id(self) -> Option<&'a str> {
        non_empty_pointer(self.0, "/state/containerId")
    }

    /// Extracts non-empty `state.parentContainerId`.
    #[must_use]
    pub(crate) fn parent_container_id(self) -> Option<&'a str> {
        non_empty_pointer(self.0, "/state/parentContainerId")
    }

    /// Extracts non-empty `state.parentManifestHash`.
    #[must_use]
    pub(crate) fn parent_manifest_hash(self) -> Option<&'a str> {
        non_empty_pointer(self.0, "/state/parentManifestHash")
    }

    /// Extracts non-empty `state.previousManifestHash`.
    #[must_use]
    pub(crate) fn previous_manifest_hash(self) -> Option<&'a str> {
        non_empty_pointer(self.0, "/state/previousManifestHash")
    }

    /// Extracts `state.epoch` as `u64`.
    #[must_use]
    pub(crate) fn epoch(self) -> Option<u64> {
        self.0.pointer("/state/epoch").and_then(Value::as_u64)
    }

    /// Extracts non-empty string hashes from `event.event.dependencyManifestHashes`.
    #[must_use]
    pub(crate) fn event_dependency_manifest_hashes(self) -> Vec<String> {
        non_empty_str_array(self.0.pointer("/event/event/dependencyManifestHashes"))
            .into_iter()
            .map(str::to_owned)
            .collect()
    }
}

macro_rules! cited_container_map_newtype {
    (
        $(#[$meta:meta])*
        $vis:vis struct $name:ident => $ctor:ident;
        $($method:ident),+
    ) => {
        $(#[$meta])*
        #[derive(Clone, Copy)]
        #[repr(transparent)]
        $vis struct $name<'m, 'a>(&'m StringMap<&'a Value>);

        impl<'m, 'a> $name<'m, 'a> {
            #[must_use]
            $vis const fn $ctor(map: &'m StringMap<&'a Value>) -> Self {
                Self(map)
            }

            $(cited_container_map_newtype!(@method $vis $method);)+
        }
    };
    (@method $vis:vis get) => {
        #[must_use]
        $vis fn get(self, key: &str) -> Option<CitedContainerEntryRef<'a>> {
            self.0.get(key).copied().map(CitedContainerEntryRef)
        }
    };
    (@method $vis:vis iter) => {
        $vis fn iter(self) -> impl Iterator<Item = (&'m str, CitedContainerEntryRef<'a>)> {
            self.0
                .iter()
                .map(|(k, &entry)| (k.as_str(), CitedContainerEntryRef(entry)))
        }
    };
}

macro_rules! cited_slice_newtype {
    (
        $(#[$meta:meta])*
        $vis:vis struct $name:ident => $ctor:ident, $item:ident;
    ) => {
        $(#[$meta])*
        #[derive(Clone, Copy)]
        #[repr(transparent)]
        $vis struct $name<'a>(&'a [Value]);

        impl<'a> $name<'a> {
            #[must_use]
            $vis const fn $ctor(items: &'a [Value]) -> Self {
                Self(items)
            }

            #[must_use]
            $vis const fn len(self) -> usize {
                self.0.len()
            }

            $vis fn iter(self) -> impl Iterator<Item = $item<'a>> {
                self.0.iter().map($item)
            }
        }
    };
}

cited_container_map_newtype!(
    /// Zero-cost borrowed view over a verified `manifestHash -> container entry` pool.
    pub(crate) struct CitedContainerEntriesRef => from_verified;
    get
);

cited_container_map_newtype!(
    /// Zero-cost borrowed view over an indexed `manifestHash -> container bundle`
    /// map before per-bundle verification (for extracting candidate event dependency
    /// hashes prior to memoized verification).
    pub(crate) struct CitedContainerBundlesWireRef => from_wire;
    iter
);

cited_container_map_newtype!(
    /// Zero-cost borrowed view over a `containerId -> cited head entry` map, distinct
    /// from [`CitedContainerEntriesRef`] so callers cannot swap container-ID and
    /// manifest-hash maps at compile time.
    pub(in crate::sync) struct CitedContainerHeadsByIdRef => from_verified;
    get, iter
);

cited_slice_newtype!(
    /// Zero-cost borrowed view over a reconstructed root-to-leaf container path slice.
    pub(in crate::sync) struct CitedContainerPathSlice => from_verified, CitedContainerEntryRef;
);

impl<'a> CitedContainerPathSlice<'a> {
    #[must_use]
    pub(in crate::sync) fn last(self) -> Option<CitedContainerEntryRef<'a>> {
        self.0.last().map(CitedContainerEntryRef)
    }

    #[must_use]
    pub(in crate::sync) fn get(self, idx: usize) -> Option<CitedContainerEntryRef<'a>> {
        self.0.get(idx).map(CitedContainerEntryRef)
    }
}

/// Zero-cost borrowed view over one document manifest bundle JSON object.
#[derive(Debug, Clone, Copy)]
#[repr(transparent)]
pub(crate) struct CitedDocumentBundleRef<'a>(&'a Value);

impl<'a> CitedDocumentBundleRef<'a> {
    /// Wraps an already-verified document manifest bundle JSON value.
    #[must_use]
    pub(crate) const fn from_verified(bundle: &'a Value) -> Self {
        Self(bundle)
    }

    /// Wraps a candidate wire document manifest bundle JSON value before
    /// per-manifest cryptographic verification (e.g. for genesis-first ordering).
    #[must_use]
    pub(in crate::sync) const fn from_wire(bundle: &'a Value) -> Self {
        Self(bundle)
    }

    /// Returns the underlying document manifest bundle JSON value.
    #[must_use]
    pub(crate) const fn as_raw(self) -> &'a Value {
        self.0
    }

    /// Extracts `manifestHash` if present as a string.
    #[must_use]
    pub(crate) fn manifest_hash(self) -> Option<&'a str> {
        self.0.get("manifestHash").and_then(Value::as_str)
    }

    /// Extracts required non-empty `manifestHash` with `label` context.
    ///
    /// # Errors
    /// Returns [`SyncError::Protocol`] when `manifestHash` is missing or empty.
    pub(crate) fn require_manifest_hash(self, label: &str) -> Result<&'a str, SyncError> {
        req_field(self.0, "manifestHash", label)
    }

    /// Extracts non-empty string hashes from `event.event.dependencyManifestHashes`.
    #[must_use]
    pub(crate) fn dependency_manifest_hashes(self) -> Vec<&'a str> {
        non_empty_str_array(self.0.pointer("/event/event/dependencyManifestHashes"))
    }

    /// Extracts non-empty `state.previousManifestHash`, falling back to
    /// `event.event.previousManifestHash` (for document floor collection).
    #[must_use]
    pub(crate) fn previous_manifest_hash_state_first(self) -> Option<&'a str> {
        self.0
            .pointer("/state/previousManifestHash")
            .or_else(|| self.0.pointer("/event/event/previousManifestHash"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
    }

    /// Extracts non-empty `event.event.previousManifestHash` (for primary
    /// document chain ordering).
    #[must_use]
    pub(crate) fn previous_manifest_hash_event_only(self) -> Option<&'a str> {
        non_empty_pointer(self.0, "/event/event/previousManifestHash")
    }

    /// Extracts non-empty `event.event.previousManifestHash`, falling back to
    /// `state.previousManifestHash` (for accounting pre-`since` history tails).
    #[must_use]
    pub(crate) fn previous_manifest_hash_event_first(self) -> Option<&'a str> {
        self.0
            .pointer("/event/event/previousManifestHash")
            .or_else(|| self.0.pointer("/state/previousManifestHash"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
    }
}

/// Zero-cost borrowed view over an indexed `manifestHash -> document bundle` map.
#[derive(Clone, Copy)]
#[repr(transparent)]
pub(crate) struct CitedDocumentBundlesRef<'m, 'a>(&'m StringMap<&'a Value>);

impl<'m, 'a> CitedDocumentBundlesRef<'m, 'a> {
    /// Wraps a `manifestHash -> &Value` map of verified document manifest bundles.
    #[must_use]
    pub(crate) const fn from_verified(map: &'m StringMap<&'a Value>) -> Self {
        Self(map)
    }

    #[must_use]
    pub(crate) fn get(self, hash: &str) -> Option<CitedDocumentBundleRef<'a>> {
        self.0.get(hash).copied().map(CitedDocumentBundleRef)
    }
}

cited_slice_newtype!(
    /// Zero-cost borrowed slice of document manifest history bundles.
    pub(in crate::sync) struct CitedDocumentBundleSlice => from_wire, CitedDocumentBundleRef;
);

/// Zero-cost borrowed view over serialized `principalPolicies` directory JSON
/// passed into inline `AuthorizingPaths` evidence assembly.
#[derive(Clone, Copy)]
#[repr(transparent)]
pub(crate) struct PrincipalPoliciesJsonRef<'a>(&'a Value);

impl<'a> PrincipalPoliciesJsonRef<'a> {
    /// Wraps a serialized principal-policies JSON value.
    #[must_use]
    pub(crate) const fn from_json(policies: &'a Value) -> Self {
        Self(policies)
    }

    #[must_use]
    pub(crate) const fn as_raw(self) -> &'a Value {
        self.0
    }
}

fn non_empty_pointer<'a>(value: &'a Value, pointer: &str) -> Option<&'a str> {
    value
        .pointer(pointer)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
}

fn non_empty_str_array(arr: Option<&Value>) -> Vec<&str> {
    arr.and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .filter(|s| !s.is_empty())
                .collect()
        })
        .unwrap_or_default()
}

/// Extracts non-empty string entries from `obj["dependencyManifestHashes"]`,
/// returning an empty vector if the field is missing or not a JSON array.
/// Non-string or empty entries are skipped only for pre-scoping container
/// paths; `tearleads-core` still receives the raw header/event and rejects
/// malformed or non-string `dependencyManifestHashes` entries.
#[must_use]
pub(crate) fn read_dependency_hash_strs(obj: &Value) -> Vec<&str> {
    non_empty_str_array(obj.get("dependencyManifestHashes"))
}

/// Converts a verified container manifest bundle JSON object into its canonical
/// `{ manifestHash, state, principals }` path entry for `tearleads-core`.
///
/// # Errors
/// Returns [`SyncError::Protocol`] when `manifestHash` or `state` is missing.
pub(in crate::sync) fn container_path_entry_from_bundle(
    bundle: &Value,
) -> Result<Value, SyncError> {
    let mh = req_field(bundle, "manifestHash", "container manifest bundle")?;
    let state = bundle
        .get("state")
        .ok_or_else(|| SyncError::protocol("container manifest bundle missing state"))?;
    let principals = state
        .get("referencedPrincipalHeads")
        .filter(|v| v.is_array())
        .cloned()
        .unwrap_or_else(|| crate::json_arr![]);
    Ok(crate::json_obj! {
        "manifestHash": mh,
        "state": state,
        "principals": principals,
    })
}

/// Interns `bundle` as a canonical path entry in `containers`, deduplicated by `manifestHash`.
///
/// # Errors
/// Returns [`SyncError::Protocol`] when `manifestHash` or `state` is missing.
pub(in crate::sync) fn intern_container_path_entry(
    bundle: &Value,
    containers: &mut Vec<Value>,
    index_by_hash: &mut BTreeMap<String, usize>,
) -> Result<usize, SyncError> {
    let mh = req_field(bundle, "manifestHash", "container manifest bundle")?;
    if let Some(&idx) = index_by_hash.get(mh) {
        return Ok(idx);
    }
    let idx = containers.len();
    containers.push(container_path_entry_from_bundle(bundle)?);
    let _ = index_by_hash.insert(mh.to_owned(), idx);
    Ok(idx)
}

#[cfg(test)]
#[path = "cited_paths_parse_tests.rs"]
mod tests;
