//! Served access-manifest bundle completion, canonical citation digests, and
//! bounded held-citation cache for writer-projection batch queries.
//!
//! Matches `packages/validators/src/util/servedManifestBundle.ts` and
//! `packages/crypto/src/keying/core/canonicalJsonGuard.ts` bit-for-bit.

use std::collections::BTreeMap;

use serde_json::{Map, Value};
use tearleads_core::canonical::StringSet;

pub use super::projections_citations_wire::{
    complete_served_access_manifest_bundle, compute_access_manifest_bundle_digest,
    compute_container_kek_level_digest, to_served_access_manifest_bundle,
};
use crate::sync::{SyncError, is_sha256_hex};

/// Maximum container or document IDs in one writer-projection batch request.
pub const MAX_WRITER_PROJECTION_BATCH_ITEMS: usize = 32;
/// Maximum manifest or KEK-level hints in `knownCitations`.
pub const MAX_WRITER_PROJECTION_KNOWN_MANIFEST_HINTS: usize = 512;
/// Maximum directory hints in `knownCitations.directories`.
pub const MAX_WRITER_PROJECTION_KNOWN_DIRECTORY_HINTS: usize = 64;

/// Bounded cache of verified wire bytes that may be cited in `knownCitations`
/// on writer-projection batch queries so the server can omit duplicate payloads.
///
/// Citing is never a trust input: every decoded projection is still verified
/// identically to an un-cited full response.
#[derive(Debug, Clone, Default)]
pub struct HeldProjectionCitations {
    /// Held `ServedAccessManifestBundle` JSON keyed by 64-hex `manifestHash`.
    pub bundles: BTreeMap<String, Value>,
    /// Held `ContainerKekWireLevel` JSON keyed by its recomputed `levelDigest`.
    pub kek_levels: BTreeMap<String, Value>,
    /// Held organization directory payload JSON keyed by 64-hex `stateHash`.
    pub directories: BTreeMap<String, Value>,
}

impl HeldProjectionCitations {
    /// Records one served manifest bundle if its `manifestHash` is valid hex
    /// and the hint quota has room.
    pub fn insert_served_bundle(&mut self, bundle: Value) {
        if self.bundles.len() >= MAX_WRITER_PROJECTION_KNOWN_MANIFEST_HINTS {
            return;
        }
        let Some(hash) = bundle
            .get("manifestHash")
            .and_then(Value::as_str)
            .filter(|h| is_sha256_hex(h))
            .map(str::to_owned)
        else {
            return;
        };
        let _ = self.bundles.entry(hash).or_insert(bundle);
    }

    /// Records one wire KEK level under its recomputed `levelDigest`.
    ///
    /// # Errors
    /// Returns [`SyncError`] if the KEK level is not valid canonical JSON.
    pub fn insert_kek_level(&mut self, level: Value) -> Result<String, SyncError> {
        let digest = compute_container_kek_level_digest(&level)?;
        if self.kek_levels.len() < MAX_WRITER_PROJECTION_KNOWN_MANIFEST_HINTS {
            let _ = self.kek_levels.entry(digest.clone()).or_insert(level);
        }
        Ok(digest)
    }

    /// Records one signed organization directory payload under its `stateHash`.
    pub fn insert_directory_payload(&mut self, state_hash: String, payload: Value) {
        if self.directories.len() >= MAX_WRITER_PROJECTION_KNOWN_DIRECTORY_HINTS
            || !is_sha256_hex(&state_hash)
        {
            return;
        }
        let _ = self.directories.entry(state_hash).or_insert(payload);
    }

    /// Removes held entries cited by a refused projection so the retry fetches
    /// fresh bytes from the server (`heldBundleRecovery.ts`).
    pub fn evict_used(&mut self, used: &UsedHeldCitations) {
        for hash in &used.bundle_hashes {
            let _ = self.bundles.remove(hash);
        }
        for digest in &used.kek_level_digests {
            let _ = self.kek_levels.remove(digest);
        }
        for state_hash in &used.directory_state_hashes {
            let _ = self.directories.remove(state_hash);
        }
    }

    /// Evicts cited entries extracted from a failed batch response, or clears
    /// the entire held-citation cache if no specific citations were parsed.
    pub(in crate::sync) fn evict_or_clear(&mut self, cited: &UsedHeldCitations) {
        if cited.is_empty() {
            self.bundles.clear();
            self.kek_levels.clear();
            self.directories.clear();
        } else {
            self.evict_used(cited);
        }
    }

    /// Serializes the `knownCitations` request field, or `None` when empty.
    #[must_use]
    pub fn to_request_json(&self) -> Option<Value> {
        if self.bundles.is_empty() && self.kek_levels.is_empty() && self.directories.is_empty() {
            return None;
        }
        let mut obj = Map::new();
        if !self.bundles.is_empty() {
            obj.insert(
                "manifests".to_owned(),
                Value::Array(self.bundles.keys().cloned().map(Value::String).collect()),
            );
        }
        if !self.kek_levels.is_empty() {
            obj.insert(
                "kekLevels".to_owned(),
                Value::Array(self.kek_levels.keys().cloned().map(Value::String).collect()),
            );
        }
        if !self.directories.is_empty() {
            obj.insert(
                "directories".to_owned(),
                Value::Array(
                    self.directories
                        .keys()
                        .cloned()
                        .map(Value::String)
                        .collect(),
                ),
            );
        }
        Some(Value::Object(obj))
    }
}

/// Identifiers of held citations actually consumed while decoding a batch.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct UsedHeldCitations {
    /// Held manifest bundle hashes consumed via `omittedBundles`.
    pub bundle_hashes: StringSet,
    /// Held KEK level digests consumed via `CitedContainerKekLevel`.
    pub kek_level_digests: StringSet,
    /// Held organization directory state hashes consumed for `null` payloads.
    pub directory_state_hashes: StringSet,
}

impl UsedHeldCitations {
    pub(in crate::sync) fn is_empty(&self) -> bool {
        self.bundle_hashes.is_empty()
            && self.kek_level_digests.is_empty()
            && self.directory_state_hashes.is_empty()
    }
}

/// Per-item failure inside a container or document writer-projection batch.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProjectionBatchFailure {
    /// HTTP-equivalent failure status (`403`, `404`, `409`).
    pub status: u16,
    /// Optional machine-readable error code.
    pub code: Option<String>,
    /// Human-readable server error message.
    pub error: String,
}

impl ProjectionBatchFailure {
    /// The API answers this for a folder that does not exist. It refuses one that the
    /// caller has no access to with another status.
    pub(crate) fn says_deleted(&self) -> bool {
        self.status == 404 && self.code.as_deref() == Some("container_not_found")
    }
}

impl From<ProjectionBatchFailure> for SyncError {
    fn from(failure: ProjectionBatchFailure) -> Self {
        Self::http_status(failure.status, failure.code, failure.error, None, None)
    }
}

/// One decoded result from `POST /containers/writer-projections/query`.
#[derive(Debug, Clone)]
pub enum DecodedContainerProjectionItem {
    /// Container projection decoded with full bundles and policy evidence.
    Projection {
        /// Container ID.
        container_id: String,
        /// Full decoded `ContainerWriterProjectionResponse` JSON (including `policyEvidence`).
        projection: Value,
        /// Optional decoded metadata document projection (when `includeMetadataDocument: true`).
        metadata_document: Option<Value>,
        /// Optional metadata document failure.
        metadata_document_failure: Option<ProjectionBatchFailure>,
    },
    /// Container-local failure (`403` / `404` / `409`).
    Failure {
        /// Container ID.
        container_id: String,
        /// Structured failure details.
        failure: ProjectionBatchFailure,
        /// The proof that the container was deleted, if the query asked for it and the
        /// server has one. Nothing has verified it.
        deletion: Option<Value>,
    },
}

/// One decoded result from `POST /documents/writer-projections/query`.
#[derive(Debug, Clone)]
pub enum DecodedDocumentProjectionItem {
    /// Document projection decoded with full bundles and policy evidence.
    Projection {
        /// Document ID.
        document_id: String,
        /// Full decoded `DocumentWriterProjectionResponse` JSON (including `policyEvidence`).
        projection: Value,
    },
    /// Document-local failure (`403` / `404` / `409`).
    Failure {
        /// Document ID.
        document_id: String,
        /// Structured failure details.
        failure: ProjectionBatchFailure,
    },
}

/// Decoded container writer-projection batch + held citation accounting.
#[derive(Debug, Clone)]
pub struct DecodedContainerProjectionBatch {
    /// Decoded per-container items in response order.
    pub results: Vec<DecodedContainerProjectionItem>,
    /// Held citations consumed from the caller during decoding.
    pub used_citations: UsedHeldCitations,
}

/// Decoded document writer-projection batch + held citation accounting.
#[derive(Debug, Clone)]
pub struct DecodedDocumentProjectionBatch {
    /// Decoded per-document items in response order.
    pub results: Vec<DecodedDocumentProjectionItem>,
    /// Held citations consumed from the caller during decoding.
    pub used_citations: UsedHeldCitations,
}

pub(in crate::sync) fn expected_id_set(
    ids: &[String],
    label: &str,
) -> Result<tearleads_core::canonical::StringSet, SyncError> {
    if ids.is_empty() || ids.len() > MAX_WRITER_PROJECTION_BATCH_ITEMS {
        return Err(SyncError::Protocol(format!(
            "{label} expected IDs must be 1..={MAX_WRITER_PROJECTION_BATCH_ITEMS}"
        )));
    }
    Ok(tearleads_core::canonical::StringSet::from_iter(
        ids.iter().cloned(),
    ))
}

pub(in crate::sync) fn parse_expected_item_id(
    obj: &Map<String, Value>,
    field: &str,
    label: &str,
    expected: &tearleads_core::canonical::StringSet,
    seen: &mut tearleads_core::canonical::StringSet,
) -> Result<String, SyncError> {
    let id = obj
        .get(field)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| SyncError::Protocol(format!("{label} result missing {field}")))?
        .to_owned();
    if !expected.contains(&id) {
        return Err(SyncError::Protocol(format!(
            "unexpected {field} in {label} batch: {id}"
        )));
    }
    if !seen.insert(id.clone()) {
        return Err(SyncError::Protocol(format!(
            "duplicate {field} in {label} batch: {id}"
        )));
    }
    Ok(id)
}
