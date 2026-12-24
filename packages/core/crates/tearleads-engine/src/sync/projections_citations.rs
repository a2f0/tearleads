//! Served access-manifest bundle completion, canonical citation digests, and
//! bounded held-citation cache for writer-projection batch queries.
//!
//! Matches `packages/validators/src/util/servedManifestBundle.ts` and
//! `packages/crypto/src/keying/core/canonicalJsonGuard.ts` bit-for-bit.

use std::collections::BTreeMap;

use serde_json::{Map, Value};
use tearleads_core::canonical::{
    KeyingHashDomain, StringSet, keying_domain_hash, parse_canonical_json,
};

use super::{SyncError, hex_lower, is_sha256_hex};

/// Maximum container or document IDs in one writer-projection batch request.
pub const MAX_WRITER_PROJECTION_BATCH_ITEMS: usize = 32;
/// Maximum manifest or KEK-level hints in `knownCitations`.
pub const MAX_WRITER_PROJECTION_KNOWN_MANIFEST_HINTS: usize = 512;
/// Maximum directory hints in `knownCitations.directories`.
pub const MAX_WRITER_PROJECTION_KNOWN_DIRECTORY_HINTS: usize = 64;

const MANIFEST_STATE_FIELDS: &[&str] = &[
    "version",
    "organizationId",
    "epoch",
    "previousManifestHash",
    "eventHash",
];
const CONTAINER_BODY_STATE_FIELDS: &[&str] = &["containerKeyEpochId", "containerKeyPublicKey"];

/// Completes a `ServedAccessManifestBundle` by restoring every derived `state`
/// field named by the bundle's own signed `manifest` and `event.body` bytes,
/// deleting fields absent from those signed bytes so downstream verifiers
/// reject malformed states identically to `completeServedAccessManifestBundle`.
///
/// # Errors
/// Returns [`SyncError::Protocol`] if the bundle is not a JSON object with an
/// object `manifest` and `event`.
pub fn complete_served_access_manifest_bundle(bundle: &Value) -> Result<Value, SyncError> {
    let obj = bundle.as_object().ok_or_else(|| {
        SyncError::protocol("served access manifest bundle must be a JSON object")
    })?;
    let manifest = obj
        .get("manifest")
        .and_then(Value::as_object)
        .ok_or_else(|| {
            SyncError::protocol("served access manifest bundle missing manifest object")
        })?;
    let event = obj
        .get("event")
        .and_then(Value::as_object)
        .ok_or_else(|| SyncError::protocol("served access manifest bundle missing event object"))?;
    let mut state = obj
        .get("state")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();

    let object_id_field = match manifest.get("objectKind").and_then(Value::as_str) {
        Some("container") => Some("containerId"),
        Some("document") => Some("documentId"),
        _ => None,
    };
    if let Some(id_field) = object_id_field {
        for &field in MANIFEST_STATE_FIELDS {
            copy_or_remove(&mut state, field, manifest.get(field));
        }
        copy_or_remove(&mut state, id_field, manifest.get("objectId"));
        if id_field == "containerId"
            && let Some(body) = event.get("body").and_then(Value::as_object)
        {
            for &field in CONTAINER_BODY_STATE_FIELDS {
                copy_or_remove(&mut state, field, body.get(field));
            }
        }
    }

    let mut completed = obj.clone();
    completed.insert("state".to_owned(), Value::Object(state));
    Ok(Value::Object(completed))
}

/// Converts a full `AccessManifestBundle` into its reduced served wire form
/// (`toServedAccessManifestBundle`) by removing derived `state` fields.
///
/// # Errors
/// Returns [`SyncError::Protocol`] if the bundle shape is invalid.
pub fn to_served_access_manifest_bundle(bundle: &Value) -> Result<Value, SyncError> {
    let obj = bundle
        .as_object()
        .ok_or_else(|| SyncError::protocol("access manifest bundle must be a JSON object"))?;
    let manifest = obj
        .get("manifest")
        .and_then(Value::as_object)
        .ok_or_else(|| SyncError::protocol("access manifest bundle missing manifest object"))?;
    let event = obj
        .get("event")
        .and_then(Value::as_object)
        .ok_or_else(|| SyncError::protocol("access manifest bundle missing event object"))?;
    let mut state = obj
        .get("state")
        .and_then(Value::as_object)
        .cloned()
        .ok_or_else(|| SyncError::protocol("access manifest bundle missing state object"))?;

    let object_id_field = match manifest.get("objectKind").and_then(Value::as_str) {
        Some("container") => Some("containerId"),
        Some("document") => Some("documentId"),
        _ => None,
    };
    if let Some(id_field) = object_id_field {
        for &field in MANIFEST_STATE_FIELDS {
            let _ = state.remove(field);
        }
        let _ = state.remove(id_field);
        if id_field == "containerId" && event.get("body").is_some_and(Value::is_object) {
            for &field in CONTAINER_BODY_STATE_FIELDS {
                let _ = state.remove(field);
            }
        }
    }
    Ok(crate::json_obj! {
        "event": obj.get("event").cloned().unwrap_or(Value::Null),
        "manifest": obj.get("manifest").cloned().unwrap_or(Value::Null),
        "manifestHash": obj.get("manifestHash").cloned().unwrap_or(Value::Null),
        "state": Value::Object(state),
    })
}

fn copy_or_remove(target: &mut Map<String, Value>, key: &str, value: Option<&Value>) {
    if let Some(val) = value {
        target.insert(key.to_owned(), val.clone());
    } else {
        let _ = target.remove(key);
    }
}

/// Computes `computeContainerKekLevelDigest` (`tearleads.keying.container-kek-level-citation`)
/// with `containerManifestHistory` normalized to `[]`.
///
/// # Errors
/// Returns [`SyncError::Crypto`] or [`SyncError::Protocol`] if `level` is not
/// valid canonical JSON.
pub fn compute_container_kek_level_digest(level: &Value) -> Result<String, SyncError> {
    let normalized = match level.as_object() {
        Some(obj) if obj.contains_key("containerManifestHistory") => {
            let mut copy = obj.clone();
            copy.insert(
                "containerManifestHistory".to_owned(),
                Value::Array(Vec::new()),
            );
            Value::Object(copy)
        }
        _ => level.clone(),
    };
    let raw = serde_json::to_string(&normalized)
        .map_err(|err| SyncError::Protocol(format!("failed to serialize KEK level: {err}")))?;
    let parsed = parse_canonical_json(&raw)
        .map_err(|err| SyncError::Crypto(format!("KEK level is not canonical JSON: {err}")))?;
    Ok(hex_lower(&keying_domain_hash(
        KeyingHashDomain::ContainerKekLevelCitation,
        &parsed,
    )))
}

/// Computes `computeAccessManifestBundleDigest` (`tearleads.keying.access-manifest-bundle-citation`)
/// over `{ event, manifest, manifestHash, state }`.
///
/// # Errors
/// Returns [`SyncError::Crypto`] or [`SyncError::Protocol`] if the bundle is
/// missing required fields or not valid canonical JSON.
pub fn compute_access_manifest_bundle_digest(bundle: &Value) -> Result<String, SyncError> {
    let obj = bundle
        .as_object()
        .ok_or_else(|| SyncError::protocol("access manifest bundle must be a JSON object"))?;
    let served = crate::json_obj! {
        "event": obj.get("event").ok_or_else(|| SyncError::protocol("bundle missing event"))?,
        "manifest": obj.get("manifest").ok_or_else(|| SyncError::protocol("bundle missing manifest"))?,
        "manifestHash": obj.get("manifestHash").and_then(Value::as_str)
            .ok_or_else(|| SyncError::protocol("bundle missing manifestHash"))?,
        "state": obj.get("state").ok_or_else(|| SyncError::protocol("bundle missing state"))?,
    };
    let raw = serde_json::to_string(&served)
        .map_err(|err| SyncError::Protocol(format!("failed to serialize bundle digest: {err}")))?;
    let parsed = parse_canonical_json(&raw)
        .map_err(|err| SyncError::Crypto(format!("bundle is not canonical JSON: {err}")))?;
    Ok(hex_lower(&keying_domain_hash(
        KeyingHashDomain::AccessManifestBundleCitation,
        &parsed,
    )))
}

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
        Self::HttpStatus {
            status: failure.status,
            code: failure.code,
            message: failure.error,
            retry_after_ms: None,
            body: None,
        }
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

pub(super) fn parse_batch_failure(
    val: &Value,
    label: &str,
) -> Result<ProjectionBatchFailure, SyncError> {
    let obj = val
        .as_object()
        .ok_or_else(|| SyncError::Protocol(format!("{label} failure must be an object")))?;
    let status_u64 = obj
        .get("status")
        .and_then(Value::as_u64)
        .filter(|s| matches!(s, 403 | 404 | 409))
        .ok_or_else(|| SyncError::Protocol(format!("{label} failure has invalid status")))?;
    let status = u16::try_from(status_u64)
        .map_err(|_| SyncError::Protocol(format!("{label} failure status overflow")))?;
    let error = obj
        .get("error")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| SyncError::Protocol(format!("{label} failure missing error")))?
        .to_owned();
    let code = obj.get("code").and_then(Value::as_str).map(str::to_owned);
    Ok(ProjectionBatchFailure {
        status,
        code,
        error,
    })
}

#[inline(never)]
pub(super) fn req_non_empty_str<'a>(
    val: &'a Value,
    field: &str,
    label: &str,
) -> Result<&'a str, SyncError> {
    val.get(field)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| SyncError::Protocol(format!("{label} missing {field}")))
}

pub(super) fn expected_id_set(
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

pub(super) fn parse_expected_item_id(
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
