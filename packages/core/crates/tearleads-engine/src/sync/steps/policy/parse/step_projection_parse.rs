//! Explicit wire-JSON parsing boundary for writer-projection query responses,
//! checkpoint lineage links, manifest currency checks, and metadata-document
//! attachment in `sync/steps/policy/step_projection*`.

use serde_json::Value;
use tearleads_core::canonical::StringMap;

use crate::sync::SyncError;
use crate::sync::crawl::containers::container_roles::signed_metadata_document_id;
use crate::sync::documents::document_stale_heal_support::req_field;
use crate::sync::mutations::projection_signers::Signatures;
use crate::sync::trust::served_organization::ServedProjectionRef;

/// Borrowed wire-JSON view over an HTTP response from
/// `/documents/writer-projections/query` or `/containers/writer-projections/query`.
#[repr(transparent)]
#[derive(Debug, Clone, Copy)]
pub(in crate::sync) struct ProjectionQueryResponseWire<'a>(&'a Value);

impl<'a> ProjectionQueryResponseWire<'a> {
    /// Wraps a decoded HTTP response JSON value.
    #[must_use]
    pub(in crate::sync) const fn from_wire(resp: &'a Value) -> Self {
        Self(resp)
    }

    /// Returns the underlying wire response JSON for batch decoding.
    #[must_use]
    pub(in crate::sync) const fn as_value(self) -> &'a Value {
        self.0
    }
}

/// Exclusive mutable view over a served writer-projection JSON object during
/// post-verification commit and hold-citation caching.
#[repr(transparent)]
#[derive(Debug)]
pub(in crate::sync) struct MutableProjectionWire<'a>(&'a mut Value);

impl<'a> MutableProjectionWire<'a> {
    /// Wraps a mutable writer-projection JSON object.
    #[must_use]
    pub(in crate::sync) fn from_mut(projection: &'a mut Value) -> Self {
        Self(projection)
    }

    /// Borrows this projection as a read-only [`ServedProjectionRef`].
    #[must_use]
    pub(in crate::sync) fn as_served(&self) -> ServedProjectionRef<'_> {
        ServedProjectionRef::from_wire(self.0)
    }

    /// Borrows the underlying JSON object mutably for local hold/cache annotation.
    #[must_use]
    pub(in crate::sync) fn as_mut(&mut self) -> &mut Value {
        self.0
    }
}

/// Borrowed slice of verified container `path` manifest bundles.
#[repr(transparent)]
#[derive(Debug, Clone, Copy)]
pub(in crate::sync) struct ContainerPathSliceWire<'a>(&'a [Value]);

impl<'a> ContainerPathSliceWire<'a> {
    /// Wraps a slice of container path manifest bundle objects.
    #[must_use]
    pub(in crate::sync) const fn from_wire(path: &'a [Value]) -> Self {
        Self(path)
    }

    /// Returns the underlying manifest bundle slice.
    #[must_use]
    pub(in crate::sync) const fn as_slice(self) -> &'a [Value] {
        self.0
    }
}

/// Manifest lineage index mapping `manifestHash -> (previousManifestHash, epoch)`.
pub(in crate::sync) type ManifestLinkMap = StringMap<(Option<String>, i64)>;

/// Parsed verified manifest bundle fields needed to advance one checkpoint and
/// record its access provenance.
#[derive(Debug, Clone, Copy)]
pub(in crate::sync) struct ParsedManifestCheckpointEntry<'a> {
    pub(in crate::sync) manifest_hash: &'a str,
    pub(in crate::sync) object_id: &'a str,
    pub(in crate::sync) organization_id: &'a str,
    pub(in crate::sync) epoch: i64,
    pub(in crate::sync) state: &'a Value,
    pub(in crate::sync) bundle: &'a Value,
}

/// Parsed document checkpoint head and lineage link tables.
pub(in crate::sync) struct ParsedDocumentCheckpointWire<'a> {
    pub(in crate::sync) doc_entry: ParsedManifestCheckpointEntry<'a>,
    pub(in crate::sync) doc_links: ManifestLinkMap,
    pub(in crate::sync) ctr_links: ManifestLinkMap,
}

/// Parsed manifest checkpoint currency key `(object_kind, organization_id, object_id, epoch)`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(in crate::sync) struct ParsedManifestCurrencyRef<'a> {
    pub(in crate::sync) object_kind: &'static str,
    pub(in crate::sync) object_id: &'a str,
    pub(in crate::sync) organization_id: &'a str,
    pub(in crate::sync) epoch: Option<i64>,
}

/// Collects `(previousManifestHash, epoch)` lineage links indexed by `manifestHash`.
pub(in crate::sync) fn collect_manifest_links(bundles: &[Value], out: &mut ManifestLinkMap) {
    for bundle in bundles {
        let Some(mh) = bundle.get("manifestHash").and_then(Value::as_str) else {
            continue;
        };
        let Some(state) = bundle.get("state") else {
            continue;
        };
        let Some(epoch) = state.get("epoch").and_then(Value::as_i64) else {
            continue;
        };
        let prev = state
            .get("previousManifestHash")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let _ = out.insert(mh.to_owned(), (prev, epoch));
    }
}

/// Collects all container manifest lineage links from `path` and `containerKeks[*].containerManifestHistory`.
pub(in crate::sync) fn collect_container_projection_links(
    projection: &Value,
    out: &mut ManifestLinkMap,
) {
    if let Some(path) = projection.get("path").and_then(Value::as_array) {
        collect_manifest_links(path, out);
    }
    if let Some(keks) = projection.get("containerKeks").and_then(Value::as_array) {
        for level in keks {
            if let Some(hist) = level
                .get("containerManifestHistory")
                .and_then(Value::as_array)
            {
                collect_manifest_links(hist, out);
            }
        }
    }
}

/// The paths of every folder that a document's keys are wrapped to: those that
/// this user can open, and those that only their public states are served of.
pub(in crate::sync) fn linked_folder_paths(document: &Value) -> impl Iterator<Item = &Value> {
    ["authorizingContainerPaths", "linkedContainerPublicPaths"]
        .into_iter()
        .filter_map(|list| document.get(list)?.as_array())
        .flatten()
}

/// The verified leaf `containerId` of a linked-folder path entry.
pub(in crate::sync) fn linked_folder_leaf_id(folder: &Value) -> Option<&str> {
    folder
        .get("path")
        .and_then(Value::as_array)?
        .last()?
        .pointer("/state/containerId")?
        .as_str()
}

/// Returns `true` when `projection` carries a `documentManifest` field.
#[must_use]
pub(in crate::sync) fn projection_has_document_manifest(
    projection: ServedProjectionRef<'_>,
) -> bool {
    projection.as_value().get("documentManifest").is_some()
}

/// Attaches `container_proj` as the single `authorizingContainerPaths` entry on
/// `metadata_document`, verifying both `documentId` and the container's signed
/// `metadataDocumentId` agree with `expected_did`.
///
/// # Errors
/// Returns [`SyncError::Protocol`] if `metadata_document` is not an object or
/// [`SyncError::Crypto`] if its `documentId` or the container's signed metadata
/// document ID disagrees with `expected_did`.
pub(in crate::sync) fn attach_authorizing_container_path(
    metadata_document: Option<Value>,
    container_id: &str,
    expected_did: &str,
    container_proj: ServedProjectionRef<'_>,
) -> Result<Option<Value>, SyncError> {
    let Some(meta_val) = metadata_document else {
        return Ok(None);
    };
    let Value::Object(mut meta_obj) = meta_val else {
        return Err(SyncError::Protocol(format!(
            "container {container_id} metadataDocument must be an object"
        )));
    };
    if meta_obj.get("documentId").and_then(Value::as_str) != Some(expected_did) {
        return Err(SyncError::Crypto(format!(
            "container {container_id} metadataDocument documentId disagrees with expected {expected_did}"
        )));
    }
    if signed_metadata_document_id(container_proj.as_value()) != Some(expected_did) {
        return Err(SyncError::Crypto(format!(
            "container {container_id} signed head names another metadata document than {expected_did}"
        )));
    }
    let mut auth_path = container_proj.as_value().clone();
    let policy_evidence = auth_path
        .as_object_mut()
        .and_then(|o| o.remove("policyEvidence"));
    meta_obj.insert(
        "authorizingContainerPaths".to_owned(),
        Value::Array(vec![auth_path]),
    );
    if let Some(pe) = policy_evidence {
        meta_obj.insert("policyEvidence".to_owned(), pe);
    }
    Ok(Some(Value::Object(meta_obj)))
}

/// Parses one container path bundle into a [`ParsedManifestCheckpointEntry`],
/// returning `Ok(None)` when excluded by `only_folders`.
///
/// # Errors
/// Returns [`SyncError::Protocol`] if required manifest/state fields are missing.
pub(in crate::sync) fn parse_container_path_checkpoint_entry<'a>(
    bundle: &'a Value,
    only_folders: Option<&Signatures>,
) -> Result<Option<ParsedManifestCheckpointEntry<'a>>, SyncError> {
    let mh = req_field(bundle, "manifestHash", "container path bundle")?;
    if only_folders.is_some_and(|sigs| !sigs.contains_folder(mh)) {
        return Ok(None);
    }
    parse_bundle_entry(bundle, mh, "containerId", CONTAINER_BUNDLE_LABELS).map(Some)
}

#[derive(Clone, Copy)]
struct BundleLabels {
    state_label: &'static str,
    missing_state: &'static str,
    missing_epoch: &'static str,
}

const CONTAINER_BUNDLE_LABELS: BundleLabels = BundleLabels {
    state_label: "container path bundle.state",
    missing_state: "container path bundle missing state",
    missing_epoch: "container path bundle.state missing integer epoch",
};

const DOCUMENT_BUNDLE_LABELS: BundleLabels = BundleLabels {
    state_label: "documentManifest.state",
    missing_state: "documentManifest missing state",
    missing_epoch: "documentManifest.state missing integer epoch",
};

fn parse_bundle_entry<'a>(
    bundle: &'a Value,
    manifest_hash: &'a str,
    id_field: &str,
    labels: BundleLabels,
) -> Result<ParsedManifestCheckpointEntry<'a>, SyncError> {
    let state = bundle
        .get("state")
        .ok_or_else(|| SyncError::protocol(labels.missing_state))?;
    let object_id = req_field(state, id_field, labels.state_label)?;
    let organization_id = req_field(state, "organizationId", labels.state_label)?;
    let epoch = state
        .get("epoch")
        .and_then(Value::as_i64)
        .ok_or_else(|| SyncError::protocol(labels.missing_epoch))?;
    Ok(ParsedManifestCheckpointEntry {
        manifest_hash,
        object_id,
        organization_id,
        epoch,
        state,
        bundle,
    })
}

/// Extracts a verified document projection's manifest head, lineage links, and
/// linked container paths for atomic checkpoint advancement.
///
/// # Errors
/// Returns [`SyncError::Protocol`] if `documentManifest` or required state fields are missing.
pub(in crate::sync) fn parse_document_checkpoint_wire(
    doc_projection: ServedProjectionRef<'_>,
) -> Result<ParsedDocumentCheckpointWire<'_>, SyncError> {
    let raw = doc_projection.as_value();
    let manifest = raw
        .get("documentManifest")
        .ok_or_else(|| SyncError::protocol("document projection missing documentManifest"))?;
    let mh = req_field(manifest, "manifestHash", "documentManifest")?;
    let doc_entry = parse_bundle_entry(manifest, mh, "documentId", DOCUMENT_BUNDLE_LABELS)?;
    let mut doc_links = StringMap::new();
    collect_manifest_links(std::slice::from_ref(manifest), &mut doc_links);
    if let Some(hist) = raw.get("documentManifestHistory").and_then(Value::as_array) {
        collect_manifest_links(hist, &mut doc_links);
    }
    let mut ctr_links = StringMap::new();
    if let Some(hist) = raw
        .get("documentContainerManifestHistory")
        .and_then(Value::as_array)
    {
        collect_manifest_links(hist, &mut ctr_links);
    }
    for folder in linked_folder_paths(raw) {
        collect_container_projection_links(folder, &mut ctr_links);
    }
    Ok(ParsedDocumentCheckpointWire {
        doc_entry,
        doc_links,
        ctr_links,
    })
}

/// Yields the `path` slice of each linked container projection on a document.
pub(in crate::sync) fn document_linked_container_paths(
    doc_projection: ServedProjectionRef<'_>,
) -> impl Iterator<Item = ContainerPathSliceWire<'_>> {
    linked_folder_paths(doc_projection.as_value()).filter_map(|folder| {
        folder
            .get("path")
            .and_then(Value::as_array)
            .map(|path| ContainerPathSliceWire::from_wire(path))
    })
}

/// Extracts `(path, lineage_links)` for a verified container projection when `path` is an array.
#[must_use]
pub(in crate::sync) fn extract_container_checkpoint_parts(
    projection: ServedProjectionRef<'_>,
) -> Option<(ContainerPathSliceWire<'_>, ManifestLinkMap)> {
    let raw = projection.as_value();
    let path = raw.get("path").and_then(Value::as_array)?;
    let mut links = StringMap::new();
    collect_container_projection_links(raw, &mut links);
    Some((ContainerPathSliceWire::from_wire(path), links))
}

fn parse_manifest_currency_ref<'a>(
    object_kind: &'static str,
    id_field: &str,
    bundle: &'a Value,
) -> Result<Option<ParsedManifestCurrencyRef<'a>>, SyncError> {
    let Some(state) = bundle.get("state") else {
        return Ok(None);
    };
    let organization_id = req_field(state, "organizationId", "manifest state")?;
    let object_id = req_field(state, id_field, "manifest state")?;
    let epoch = state.get("epoch").and_then(Value::as_i64);
    Ok(Some(ParsedManifestCurrencyRef {
        object_kind,
        object_id,
        organization_id,
        epoch,
    }))
}

/// Returns the `path` bundle slice on a container projection, or empty if absent.
#[must_use]
pub(in crate::sync) fn container_path_bundles(projection: ServedProjectionRef<'_>) -> &[Value] {
    projection
        .as_value()
        .get("path")
        .and_then(Value::as_array)
        .map_or(&[], Vec::as_slice)
}

/// Parses one container path bundle's currency key, if `state` is present.
///
/// # Errors
/// Returns [`SyncError::Protocol`] if `state` lacks `organizationId` or `containerId`.
pub(in crate::sync) fn parse_container_path_currency_entry(
    bundle: &Value,
) -> Result<Option<ParsedManifestCurrencyRef<'_>>, SyncError> {
    parse_manifest_currency_ref("container", "containerId", bundle)
}

/// Parses the document manifest currency key from `projection`, if `documentManifest.state` exists.
///
/// # Errors
/// Returns [`SyncError::Protocol`] if `documentManifest.state` lacks `organizationId` or `documentId`.
pub(in crate::sync) fn parse_document_manifest_currency(
    projection: ServedProjectionRef<'_>,
) -> Result<Option<ParsedManifestCurrencyRef<'_>>, SyncError> {
    match projection.as_value().get("documentManifest") {
        Some(manifest) => parse_manifest_currency_ref("document", "documentId", manifest),
        None => Ok(None),
    }
}

/// Yields each linked folder projection on a document as a [`ServedProjectionRef`].
pub(in crate::sync) fn parse_document_linked_containers(
    projection: ServedProjectionRef<'_>,
) -> impl Iterator<Item = ServedProjectionRef<'_>> {
    linked_folder_paths(projection.as_value()).map(ServedProjectionRef::from_wire)
}

#[cfg(test)]
#[path = "step_projection_parse_tests.rs"]
mod tests;
