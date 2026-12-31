//! Write-authorization JSON boundary parsers for [`super::super::executor_authz`].

use std::collections::BTreeMap;

use serde_json::{Map, Value};
use tearleads_core::canonical::{StringMap, compare_canonical_strings};

use crate::sync::SyncError;
use crate::sync::crawl::cited_paths::{
    CitedContainerBundlesWireRef, CitedContainerEntriesRef, CitedDocumentBundleRef,
    CitedDocumentBundlesRef, CitedPathFloors, collect_container_event_dependencies,
    collect_document_manifest_floor_hashes, container_path_entry_from_bundle,
    index_all_verified_projection_manifests, index_verified_projection_manifests,
    intern_container_path_entry, pack_container_paths, reconstruct_cited_container_paths,
};
use crate::sync::documents::document_stale_heal_support::req_field;
use crate::sync::documents::document_sync_types::DocumentSyncUpdateWire;
use crate::sync::held_placements::VerifiedDocumentHeadRef;

/// Borrowed slice of served historical `DocumentContentKeyBundle` JSON records
/// returned alongside pulled updates.
#[derive(Debug, Clone, Copy)]
#[repr(transparent)]
pub(crate) struct HistoricalContentKeyBundlesRef<'a>(&'a [Value]);

impl<'a> HistoricalContentKeyBundlesRef<'a> {
    /// Wraps a slice of served historical content-key bundle JSON values.
    #[must_use]
    pub(crate) const fn from_slice(bundles: &'a [Value]) -> Self {
        Self(bundles)
    }

    /// Exposes the underlying historical bundle slice for boundary parsers.
    #[must_use]
    pub(in crate::sync) const fn as_slice(self) -> &'a [Value] {
        self.0
    }

    /// Indexes current and historical content-key bundles by `contentKeyEpoch`.
    #[must_use]
    pub(crate) fn index_by_epoch(
        self,
        doc_projection: VerifiedDocumentHeadRef<'a>,
    ) -> IndexedContentKeyBundles<'a> {
        let mut by_epoch: Vec<(u32, &'a Value)> = Vec::new();
        if let Some(cur_b) = doc_projection.as_projection().get("contentKeyBundle")
            && let Some(ep) = cur_b
                .get("contentKeyEpoch")
                .and_then(Value::as_u64)
                .and_then(|v| u32::try_from(v).ok())
        {
            by_epoch.push((ep, cur_b));
        }
        for b in self.0 {
            if let Some(ep) = b
                .get("contentKeyEpoch")
                .and_then(Value::as_u64)
                .and_then(|v| u32::try_from(v).ok())
            {
                if let Some(slot) = by_epoch.iter_mut().find(|(e, _)| *e == ep) {
                    slot.1 = b;
                } else {
                    by_epoch.push((ep, b));
                }
            }
        }
        IndexedContentKeyBundles(by_epoch)
    }
}

/// Content-key bundles indexed by `contentKeyEpoch` for pulled-update target verification.
#[derive(Debug)]
pub(crate) struct IndexedContentKeyBundles<'a>(Vec<(u32, &'a Value)>);

impl<'a> IndexedContentKeyBundles<'a> {
    /// Returns ordered candidate target-ref slices for an update missing explicit
    /// `authorizationTargets`, preferring `key_epoch`'s bundle first.
    #[must_use]
    pub(crate) fn candidate_targets_for(
        &'a self,
        doc_projection: VerifiedDocumentHeadRef<'a>,
        key_epoch: u32,
    ) -> Vec<&'a [Value]> {
        let raw_proj = doc_projection.as_projection();
        let mut candidates: Vec<&'a [Value]> = Vec::new();
        let sources = [
            self.0
                .iter()
                .find(|&&(ep, _)| ep == key_epoch)
                .map(|&(_, b)| b),
            raw_proj.get("contentKeyBundle"),
            raw_proj.get("documentKekTargets"),
        ];
        for src in sources.into_iter().flatten().chain(
            self.0
                .iter()
                .filter(|&&(ep, _)| ep != key_epoch)
                .map(|&(_, b)| b),
        ) {
            if let Some(arr) = src.get("targets").and_then(Value::as_array)
                && !arr.is_empty()
            {
                candidates.push(arr.as_slice());
            }
        }
        candidates
    }
}

/// Borrowed view over either a verified `ContainerWriterProjection` (`path`) or
/// `DocumentWriterProjection` (`authorizingContainerPaths[0].path`).
#[derive(Debug, Clone, Copy)]
#[repr(transparent)]
pub(crate) struct VerifiedPathProjectionRef<'a>(&'a Value);

impl<'a> VerifiedPathProjectionRef<'a> {
    /// Wraps a verified container or document projection JSON value.
    #[must_use]
    pub(crate) const fn from_verified(projection: &'a Value) -> Self {
        Self(projection)
    }

    /// Extracts a verified container path array (`[{ manifestHash, state, principals }]`)
    /// for purge-proof or path-access verification.
    #[inline(never)]
    pub(crate) fn extract_container_path_json(self) -> Result<Value, SyncError> {
        let projection = self.0;
        let path_arr = if let Some(p) = projection.get("path").and_then(Value::as_array) {
            p
        } else if let Some(p) = projection
            .get("authorizingContainerPaths")
            .and_then(Value::as_array)
            .and_then(|arr| arr.first())
            .and_then(|first| first.get("path"))
            .and_then(Value::as_array)
        {
            p
        } else {
            return Err(SyncError::protocol(
                "projection missing verified container path",
            ));
        };
        let mut entries = Vec::with_capacity(path_arr.len());
        for bundle in path_arr {
            entries.push(container_path_entry_from_bundle(bundle)?);
        }
        Ok(Value::Array(entries))
    }
}

/// Extracts a verified container path array (`[{ manifestHash, state, principals }]`)
/// from a verified `ContainerWriterProjection` or `DocumentWriterProjection`.
pub(crate) fn extract_verified_container_path_json(
    projection: VerifiedPathProjectionRef<'_>,
) -> Result<Value, SyncError> {
    projection.extract_container_path_json()
}

/// Indexed verified document and container manifests extracted from a
/// [`VerifiedDocumentHeadRef`].
pub(crate) struct VerifiedProjectionManifestIndex<'a> {
    doc_by_hash: StringMap<&'a Value>,
    ctr_by_hash: StringMap<&'a Value>,
}

/// Packed authorizing container path arrays produced by [`pack_container_paths`].
pub(crate) struct PackedDependencyPaths {
    pub(crate) containers: Vec<Value>,
    pub(crate) chains: Vec<Vec<usize>>,
    pub(crate) flat_paths: Vec<usize>,
}

/// Parsed current-head fields from a verified document projection.
pub(crate) struct ParsedDocAuthzHead<'a> {
    pub(crate) doc_manifest_json: Value,
    pub(crate) document_kek_targets: Value,
    pub(crate) containers: Vec<Value>,
    pub(crate) chains: Vec<Vec<usize>>,
    pub(crate) flat_paths: Vec<usize>,
    pub(crate) floor_manifest_hashes: Vec<String>,
    pub(crate) container_event_dependencies: StringMap<Vec<String>>,
    pub(crate) index: VerifiedProjectionManifestIndex<'a>,
}

impl<'a> VerifiedProjectionManifestIndex<'a> {
    /// Indexes verified document and container manifests from `doc_projection`.
    #[must_use]
    pub(crate) fn from_verified(
        doc_projection: VerifiedDocumentHeadRef<'a>,
        include_public: bool,
    ) -> Self {
        let (doc_by_hash, ctr_by_hash) = if include_public {
            index_all_verified_projection_manifests(doc_projection)
        } else {
            index_verified_projection_manifests(doc_projection)
        };
        Self {
            doc_by_hash,
            ctr_by_hash,
        }
    }

    /// Resolves a verified document manifest bundle and its floor hashes by `manifest_hash`.
    pub(crate) fn resolve_document_manifest(
        &self,
        manifest_hash: &str,
        missing_error: impl FnOnce() -> SyncError,
    ) -> Result<(Value, Vec<String>), SyncError> {
        let doc_bundle = self
            .doc_by_hash
            .get(manifest_hash)
            .copied()
            .ok_or_else(missing_error)?;
        let state = doc_bundle
            .get("state")
            .ok_or_else(|| SyncError::protocol("document manifest missing state"))?;
        let floors = collect_document_manifest_floor_hashes(
            CitedDocumentBundleRef::from_verified(doc_bundle),
            CitedDocumentBundlesRef::from_verified(&self.doc_by_hash),
        )?;
        Ok((
            crate::json_obj! {
                "manifestHash": manifest_hash,
                "state": state,
            },
            floors,
        ))
    }

    /// Collects event-dependency hashes across all indexed verified container manifests.
    #[must_use]
    pub(crate) fn container_event_dependencies(&self) -> StringMap<Vec<String>> {
        collect_container_event_dependencies(CitedContainerBundlesWireRef::from_wire(
            &self.ctr_by_hash,
        ))
    }

    /// Interns all indexed verified container manifests into `containers`.
    pub(crate) fn intern_all_containers(
        &self,
        containers: &mut Vec<Value>,
        index_by_hash: &mut BTreeMap<String, usize>,
    ) -> Result<(), SyncError> {
        for bundle in self.ctr_by_hash.values() {
            let _ = intern_container_path_entry(bundle, containers, index_by_hash)?;
        }
        Ok(())
    }

    /// Reconstructs cited container dependency paths and interns all verified containers.
    pub(crate) fn reconstruct_dependency_paths(
        &self,
        dep_hashes: &[&str],
        floor_manifest_hashes: &[String],
        container_event_dependencies: &StringMap<Vec<String>>,
    ) -> Result<PackedDependencyPaths, SyncError> {
        let mut path_entries: StringMap<Value> = StringMap::new();
        for (mh, bundle) in &self.ctr_by_hash {
            let _ = path_entries.insert(mh.clone(), container_path_entry_from_bundle(bundle)?);
        }
        let entries_by_hash =
            StringMap::from_pairs(path_entries.iter().map(|(mh, entry)| (mh.clone(), entry)));
        let floors = CitedPathFloors {
            floor_manifest_hashes,
            floor_by_container_id: None,
            container_event_dependencies: Some(container_event_dependencies),
        };
        let dep_paths = reconstruct_cited_container_paths(
            dep_hashes,
            CitedContainerEntriesRef::from_verified(&entries_by_hash),
            &floors,
        )?;
        let (mut containers, chains, flat_paths) = pack_container_paths(&dep_paths);
        let mut index_by_hash = tearleads_core::canonical::collect_btree_map(
            containers.iter().enumerate().filter_map(|(idx, entry)| {
                entry
                    .get("manifestHash")
                    .and_then(Value::as_str)
                    .map(|mh| (mh.to_owned(), idx))
            }),
        );
        self.intern_all_containers(&mut containers, &mut index_by_hash)?;
        Ok(PackedDependencyPaths {
            containers,
            chains,
            flat_paths,
        })
    }
}

/// Parses current-head authorization fields and manifest indexes from `doc_projection`.
#[inline(never)]
pub(crate) fn parse_doc_authz_head(
    doc_projection: VerifiedDocumentHeadRef<'_>,
    include_public: bool,
) -> Result<ParsedDocAuthzHead<'_>, SyncError> {
    let raw = doc_projection.as_projection();
    let doc_manifest = raw
        .get("documentManifest")
        .ok_or_else(|| SyncError::protocol("doc projection missing documentManifest"))?;
    let kek_targets = raw
        .get("documentKekTargets")
        .ok_or_else(|| SyncError::protocol("doc projection missing documentKekTargets"))?;
    let manifest_hash = req_field(doc_manifest, "manifestHash", "documentManifest")?;
    let state = doc_manifest
        .get("state")
        .ok_or_else(|| SyncError::protocol("documentManifest missing state"))?;
    let auth_paths = raw
        .get("authorizingContainerPaths")
        .and_then(Value::as_array)
        .filter(|a| !a.is_empty())
        .ok_or_else(|| SyncError::protocol("doc projection missing authorizingContainerPaths"))?;
    let mut containers = Vec::new();
    let mut index_by_hash: BTreeMap<String, usize> = BTreeMap::new();
    let mut chains = Vec::with_capacity(auth_paths.len());
    let mut flat_paths = Vec::with_capacity(auth_paths.len() * 2);
    for auth_path in auth_paths {
        let path_arr = auth_path
            .get("path")
            .and_then(Value::as_array)
            .filter(|a| !a.is_empty())
            .ok_or_else(|| {
                SyncError::protocol("authorizingContainerPaths entry missing non-empty path")
            })?;
        let mut chain = Vec::with_capacity(path_arr.len());
        for node in path_arr {
            let idx = intern_container_path_entry(node, &mut containers, &mut index_by_hash)?;
            chain.push(idx);
        }
        let chain_idx = chains.len();
        let len = chain.len();
        chains.push(chain);
        flat_paths.push(chain_idx);
        flat_paths.push(len);
    }
    let index = VerifiedProjectionManifestIndex::from_verified(doc_projection, include_public);
    index.intern_all_containers(&mut containers, &mut index_by_hash)?;
    let floor_manifest_hashes = collect_document_manifest_floor_hashes(
        CitedDocumentBundleRef::from_verified(doc_manifest),
        CitedDocumentBundlesRef::from_verified(&index.doc_by_hash),
    )?;
    let container_event_dependencies = index.container_event_dependencies();
    Ok(ParsedDocAuthzHead {
        doc_manifest_json: crate::json_obj! {
            "manifestHash": manifest_hash,
            "state": state,
        },
        document_kek_targets: kek_targets.clone(),
        containers,
        chains,
        flat_paths,
        floor_manifest_hashes,
        container_event_dependencies,
        index,
    })
}

/// Parses required non-empty `dependencyManifestHashes` strings from an update's write header.
pub(crate) fn parse_write_header_deps(
    update: &DocumentSyncUpdateWire,
) -> Result<Vec<&str>, SyncError> {
    let deps = update
        .write_header
        .get("dependencyManifestHashes")
        .and_then(Value::as_array)
        .ok_or_else(|| SyncError::protocol("writeHeader missing dependencyManifestHashes"))?;
    let mut dep_hashes = Vec::with_capacity(deps.len());
    for d in deps {
        let h = d
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or_else(|| SyncError::protocol("dependencyManifestHashes entry must be string"))?;
        dep_hashes.push(h);
    }
    Ok(dep_hashes)
}

/// Extracts the required `documentId` string from a verified document projection.
pub(crate) fn parse_document_id(head: VerifiedDocumentHeadRef<'_>) -> Result<&str, SyncError> {
    req_field(head.as_projection(), "documentId", "doc projection")
}

fn extract_target_ref_fields(entry: &Value) -> Value {
    let mut obj = Map::new();
    for key in [
        "containerId",
        "containerManifestHash",
        "containerKeyEpochId",
        "containerKeyEpoch",
    ] {
        if let Some(v) = entry.get(key) {
            obj.insert(key.to_owned(), v.clone());
        }
    }
    Value::Object(obj)
}

/// Strips non-canonical target fields and sorts target refs by canonical `containerId`.
#[must_use]
pub(crate) fn canonicalize_target_refs(entries: &[Value]) -> Vec<Value> {
    let mut sorted: Vec<Value> = entries.iter().map(extract_target_ref_fields).collect();
    tearleads_core::canonical::sort_stable_by(&mut sorted, |a, b| {
        let ca = a.get("containerId").and_then(Value::as_str).unwrap_or("");
        let cb = b.get("containerId").and_then(Value::as_str).unwrap_or("");
        compare_canonical_strings(ca, cb)
    });
    sorted
}
