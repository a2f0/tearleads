//! Wire-boundary parsers, bundle indexers, and zero-cost verified wrappers for
//! cited container-path reconstruction and document/container lineage floors
//! consumed by `cited_paths` and `cited_paths_floors`.

use std::collections::BTreeMap;

use serde_json::Value;
use tearleads_core::canonical::{StringMap, StringSet};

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
        self.state_opt_str(field).ok_or_else(|| {
            SyncError::Protocol(format!(
                "verified container path entry missing state.{field}"
            ))
        })
    }

    fn state_opt_str(self, field: &str) -> Option<&'a str> {
        self.0
            .get("state")
            .and_then(|s| s.get(field))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
    }

    /// Extracts non-empty `state.containerId`.
    #[must_use]
    pub(crate) fn container_id(self) -> Option<&'a str> {
        self.state_opt_str("containerId")
    }

    /// Extracts non-empty `state.parentContainerId`.
    #[must_use]
    pub(crate) fn parent_container_id(self) -> Option<&'a str> {
        self.state_opt_str("parentContainerId")
    }

    /// Extracts non-empty `state.parentManifestHash`.
    #[must_use]
    pub(crate) fn parent_manifest_hash(self) -> Option<&'a str> {
        self.state_opt_str("parentManifestHash")
    }

    /// Extracts non-empty `state.previousManifestHash`.
    #[must_use]
    pub(crate) fn previous_manifest_hash(self) -> Option<&'a str> {
        self.state_opt_str("previousManifestHash")
    }

    /// Extracts `state.epoch` as `u64`.
    #[must_use]
    pub(crate) fn epoch(self) -> Option<u64> {
        self.0
            .get("state")
            .and_then(|s| s.get("epoch"))
            .and_then(Value::as_u64)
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
        $($method:ident),*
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

            $(cited_slice_newtype!(@method $vis $item $method);)*
        }
    };
    (@method $vis:vis $item:ident last) => {
        #[must_use]
        $vis fn last(self) -> Option<$item<'a>> {
            self.0.last().map($item)
        }
    };
    (@method $vis:vis $item:ident get) => {
        #[must_use]
        $vis fn get(self, idx: usize) -> Option<$item<'a>> {
            self.0.get(idx).map($item)
        }
    };
}

cited_container_map_newtype!(
    /// Zero-cost borrowed view over a verified `manifestHash -> container entry` pool.
    pub(crate) struct CitedContainerEntriesRef => from_verified;
    get
);

/// Zero-cost borrowed view over an indexed `manifestHash -> container bundle`
/// map before per-bundle verification (for extracting candidate event dependency
/// hashes prior to memoized verification without exposing verified entry views).
#[derive(Clone, Copy)]
#[repr(transparent)]
pub(crate) struct CitedContainerBundlesWireRef<'m, 'a>(&'m StringMap<&'a Value>);

impl<'m, 'a> CitedContainerBundlesWireRef<'m, 'a> {
    /// Wraps a `manifestHash -> &Value` map of wire container bundles.
    #[must_use]
    pub(crate) const fn from_wire(map: &'m StringMap<&'a Value>) -> Self {
        Self(map)
    }

    /// Extracts `manifestHash -> event.event.dependencyManifestHashes` across all
    /// bundles in this wire map.
    #[must_use]
    pub(in crate::sync) fn collect_event_dependencies(self) -> StringMap<Vec<String>> {
        let mut out = StringMap::new();
        for (mh, bundle) in self.0 {
            let Some(items) = event_inner(bundle)
                .and_then(|ev| ev.get("dependencyManifestHashes"))
                .and_then(Value::as_array)
            else {
                continue;
            };
            let mut hashes = Vec::new();
            for item in items {
                if let Some(s) = item.as_str()
                    && !s.is_empty()
                {
                    hashes.push(s.to_owned());
                }
            }
            if !hashes.is_empty() {
                let _ = out.insert(mh.clone(), hashes);
            }
        }
        out
    }
}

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
    last, get
);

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

    /// Inserts non-empty string hashes from `event.event.dependencyManifestHashes`
    /// into `out` without allocating an intermediate vector.
    pub(crate) fn insert_dependency_hashes(self, out: &mut StringSet) {
        let Some(items) = event_inner(self.0)
            .and_then(|ev| ev.get("dependencyManifestHashes"))
            .and_then(Value::as_array)
        else {
            return;
        };
        for item in items {
            if let Some(s) = item.as_str()
                && !s.is_empty()
            {
                let _ = out.insert(s.to_owned());
            }
        }
    }

    /// Extracts non-empty `state.previousManifestHash`, falling back to
    /// `event.event.previousManifestHash` (for document floor collection).
    #[must_use]
    pub(crate) fn previous_manifest_hash_state_first(self) -> Option<&'a str> {
        self.0
            .get("state")
            .and_then(|s| s.get("previousManifestHash"))
            .or_else(|| event_inner(self.0).and_then(|e| e.get("previousManifestHash")))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
    }

    /// Extracts non-empty `event.event.previousManifestHash` (for primary
    /// document chain ordering).
    #[must_use]
    pub(crate) fn previous_manifest_hash_event_only(self) -> Option<&'a str> {
        event_inner(self.0)
            .and_then(|e| e.get("previousManifestHash"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
    }

    /// Extracts non-empty `event.event.previousManifestHash`, falling back to
    /// `state.previousManifestHash` (for accounting pre-`since` history tails).
    #[must_use]
    pub(crate) fn previous_manifest_hash_event_first(self) -> Option<&'a str> {
        event_inner(self.0)
            .and_then(|e| e.get("previousManifestHash"))
            .or_else(|| {
                self.0
                    .get("state")
                    .and_then(|s| s.get("previousManifestHash"))
            })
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
    get
);

/// Owned genesis-first document manifest chain backed by `Vec<&Value>` to avoid
/// duplicating `Vec` monomorphizations in WASM while keeping callers typed.
#[derive(Debug)]
#[repr(transparent)]
pub(in crate::sync) struct CitedDocumentChain<'a>(Vec<&'a Value>);

impl<'a> CitedDocumentChain<'a> {
    #[must_use]
    pub(in crate::sync) const fn from_raw(bundles: Vec<&'a Value>) -> Self {
        Self(bundles)
    }

    #[must_use]
    pub(in crate::sync) const fn len(&self) -> usize {
        self.0.len()
    }

    #[must_use]
    pub(in crate::sync) fn get(&self, idx: usize) -> Option<CitedDocumentBundleRef<'a>> {
        self.0.get(idx).copied().map(CitedDocumentBundleRef)
    }
}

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

fn event_inner(bundle: &Value) -> Option<&Value> {
    bundle.get("event")?.get("event")
}

/// Extracts non-empty string entries from `obj["dependencyManifestHashes"]`,
/// returning an empty vector if the field is missing or not a JSON array.
/// Non-string or empty entries are skipped only for pre-scoping container
/// paths; `tearleads-core` still receives the raw header/event and rejects
/// malformed or non-string `dependencyManifestHashes` entries.
#[must_use]
pub(crate) fn read_dependency_hash_strs(obj: &Value) -> Vec<&str> {
    let Some(items) = obj
        .get("dependencyManifestHashes")
        .and_then(Value::as_array)
    else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for item in items {
        if let Some(s) = item.as_str()
            && !s.is_empty()
        {
            out.push(s);
        }
    }
    out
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
