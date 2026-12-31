//! Explicit wire-JSON parsing boundary for document writer projections and
//! purge-history evidence (`projection_verify_doc*.rs`).

use serde_json::Value;

use super::{
    BundleMapWire, ContainerProjectionWire, DocumentProjectionWire, ManifestBundleSliceWire,
    ManifestBundleWire,
};
use crate::sync::SyncError;
use crate::sync::mutations::ack_verify::req_str;
use crate::sync::mutations::wire_types::MAX_CONTAINER_PATH_LENGTH;
use crate::sync::steps::doc::step_doc_parse::ContentKeyBundleWire;
use crate::sync::steps::policy::step_projection_checkpoints::{
    linked_folder_leaf_id, linked_folder_paths,
};

#[path = "projection_verify_key_parse.rs"]
mod key_parse;

pub(in crate::sync) use self::key_parse::BorrowedVerifiedDocMap;
pub(in crate::sync::mutations) use self::key_parse::{
    ContentKeyTargetsWire, DocumentLinkStepWire, OwnedVerifiedDocumentMap,
    VerifiedContainerStateRef, VerifiedFolderEntriesRef, bundle_document_id, bundle_link_set_hash,
    document_state_folder_deps_and_prev, document_state_signer_and_folder_deps,
    index_verified_projection_manifests, list_in, parse_document_link_step, require_signed_bundle,
    signed_bundle_or_null, verified_doc_head_parts,
};

/// Where a document names the present states of its folders.
const PRESENT_FOLDERS: [&str; 2] = ["authorizingContainerPaths", "linkedContainerPublicPaths"];

/// Parsed top-level header of an unverified `DocumentWriterProjection`.
pub(in crate::sync::mutations) struct DocumentProjectionHeaderWire<'a> {
    pub(in crate::sync::mutations) document_id: &'a str,
    pub(in crate::sync::mutations) doc_manifest: ManifestBundleWire<'a>,
    pub(in crate::sync::mutations) doc_history: ManifestBundleSliceWire<'a>,
    pub(in crate::sync::mutations) doc_org_id: &'a str,
}

wire_slice_newtype!(pub(in crate::sync::mutations) struct AuthorizingPathsWire);
wire_slice_newtype!(pub(in crate::sync::mutations) struct PublicPathsWire);

impl<'a> PublicPathsWire<'a> {
    /// Indexes all `path` bundles across every public path entry into `out`.
    pub(in crate::sync::mutations) fn index_paths_into(self, out: &mut BundleMapWire<'a>) {
        for entry in self.0 {
            if let Some(path) = entry.get("path").and_then(Value::as_array) {
                ManifestBundleSliceWire::from_wire(path.as_slice()).insert_all_into(out);
            }
        }
    }
}

/// Borrowed wire view over one `linkedContainerPublicPaths` entry.
#[derive(Clone, Copy)]
#[repr(transparent)]
pub(in crate::sync::mutations) struct PublicPathEntryWire<'a>(&'a Value);

/// Parsed fields of a `linkedContainerPublicPaths` entry.
pub(in crate::sync::mutations) struct ParsedPublicPathEntryWire<'a> {
    pub(in crate::sync::mutations) container_id: &'a str,
    pub(in crate::sync::mutations) claimed_key_epoch: u64,
    pub(in crate::sync::mutations) path: ManifestBundleSliceWire<'a>,
}

impl<'a> PublicPathEntryWire<'a> {
    #[must_use]
    pub(in crate::sync::mutations) const fn from_wire(entry: &'a Value) -> Self {
        Self(entry)
    }

    #[inline(never)]
    pub(in crate::sync::mutations) fn parse(
        self,
    ) -> Result<ParsedPublicPathEntryWire<'a>, SyncError> {
        let container_id = req_str(self.0, "containerId", "linkedContainerPublicPaths entry")?;
        let claimed_key_epoch = self
            .0
            .get("containerKeyEpoch")
            .and_then(Value::as_u64)
            .filter(|&e| e >= 1)
            .ok_or_else(|| {
                SyncError::protocol(
                    "linkedContainerPublicPaths entry missing positive containerKeyEpoch",
                )
            })?;
        let path = self
            .0
            .get("path")
            .and_then(Value::as_array)
            .filter(|a| !a.is_empty() && a.len() <= MAX_CONTAINER_PATH_LENGTH)
            .map(|a| ManifestBundleSliceWire::from_wire(a.as_slice()))
            .ok_or_else(|| {
                SyncError::protocol("linkedContainerPublicPaths entry missing valid path")
            })?;
        Ok(ParsedPublicPathEntryWire {
            container_id,
            claimed_key_epoch,
            path,
        })
    }
}

wire_slice_newtype!(pub(in crate::sync::mutations) struct DependencyPathsWire);

impl<'a> DependencyPathsWire<'a> {
    /// Indexes all bundles across every array entry into `out`.
    pub(in crate::sync::mutations) fn index_paths_into(self, out: &mut BundleMapWire<'a>) {
        for path_val in self.0 {
            if let Some(path) = path_val.as_array() {
                ManifestBundleSliceWire::from_wire(path.as_slice()).insert_all_into(out);
            }
        }
    }

    /// Validates one entry as a bundle slice.
    #[inline(never)]
    pub(in crate::sync::mutations) fn parse_entry(
        entry: &'a Value,
    ) -> Result<ManifestBundleSliceWire<'a>, SyncError> {
        entry
            .as_array()
            .map(|a| ManifestBundleSliceWire::from_wire(a.as_slice()))
            .ok_or_else(|| {
                SyncError::protocol("documentManifestContainerPaths entry must be array")
            })
    }
}

impl<'a> DocumentProjectionWire<'a> {
    /// Parses `documentId`, `documentManifest`, `documentManifestHistory`, and org ID.
    #[inline(never)]
    pub(in crate::sync::mutations) fn parse_header(
        self,
    ) -> Result<DocumentProjectionHeaderWire<'a>, SyncError> {
        let document_id = req_str(self.as_raw(), "documentId", "document projection")?;
        let doc_manifest = self
            .as_raw()
            .get("documentManifest")
            .map(ManifestBundleWire::from_wire)
            .ok_or_else(|| SyncError::protocol("document projection missing documentManifest"))?;
        let doc_history = ManifestBundleSliceWire::from_wire(
            self.as_raw()
                .get("documentManifestHistory")
                .and_then(Value::as_array)
                .map_or(&[][..], Vec::as_slice),
        );
        let doc_org_id = doc_manifest
            .as_raw()
            .get("state")
            .and_then(|s| s.get("organizationId"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| SyncError::protocol("documentManifest missing state.organizationId"))?;
        Ok(DocumentProjectionHeaderWire {
            document_id,
            doc_manifest,
            doc_history,
            doc_org_id,
        })
    }

    /// Returns `documentContainerManifestHistory` (empty when absent).
    #[must_use]
    pub(in crate::sync::mutations) fn extra_container_history(self) -> ManifestBundleSliceWire<'a> {
        ManifestBundleSliceWire::from_wire(
            self.as_raw()
                .get("documentContainerManifestHistory")
                .and_then(Value::as_array)
                .map_or(&[][..], Vec::as_slice),
        )
    }

    /// Validates and returns non-empty `authorizingContainerPaths`.
    #[inline(never)]
    pub(in crate::sync::mutations) fn require_authorizing_paths(
        self,
    ) -> Result<AuthorizingPathsWire<'a>, SyncError> {
        self.as_raw()
            .get("authorizingContainerPaths")
            .and_then(Value::as_array)
            .filter(|a| !a.is_empty())
            .map(|a| AuthorizingPathsWire::from_wire(a.as_slice()))
            .ok_or_else(|| {
                SyncError::protocol("document projection missing authorizingContainerPaths")
            })
    }

    /// Returns optional `linkedContainerPublicPaths`.
    #[must_use]
    pub(in crate::sync::mutations) fn linked_public_paths(self) -> Option<PublicPathsWire<'a>> {
        self.as_raw()
            .get("linkedContainerPublicPaths")
            .and_then(Value::as_array)
            .map(|a| PublicPathsWire::from_wire(a.as_slice()))
    }

    /// Returns optional `documentManifestContainerPaths`.
    #[must_use]
    pub(in crate::sync::mutations) fn dependency_container_paths(
        self,
    ) -> Option<DependencyPathsWire<'a>> {
        self.as_raw()
            .get("documentManifestContainerPaths")
            .and_then(Value::as_array)
            .map(|a| DependencyPathsWire::from_wire(a.as_slice()))
    }

    /// Returns required `contentKeyBundle`.
    #[inline(never)]
    pub(in crate::sync::mutations) fn require_content_key_bundle(
        self,
    ) -> Result<ContentKeyBundleWire<'a>, SyncError> {
        self.as_raw()
            .get("contentKeyBundle")
            .map(ContentKeyBundleWire::from_wire)
            .ok_or_else(|| SyncError::protocol("document projection missing contentKeyBundle"))
    }

    /// Returns required `documentManifest`.
    #[inline(never)]
    pub(in crate::sync::mutations) fn require_document_manifest(
        self,
    ) -> Result<ManifestBundleWire<'a>, SyncError> {
        self.as_raw()
            .get("documentManifest")
            .map(ManifestBundleWire::from_wire)
            .ok_or_else(|| SyncError::protocol("document projection missing documentManifest"))
    }

    /// Returns `documentManifestHistory` (empty when absent).
    #[must_use]
    pub(in crate::sync::mutations) fn document_manifest_history(
        self,
    ) -> ManifestBundleSliceWire<'a> {
        ManifestBundleSliceWire::from_wire(
            self.as_raw()
                .get("documentManifestHistory")
                .and_then(Value::as_array)
                .map_or(&[][..], Vec::as_slice),
        )
    }

    /// Returns `true` iff every served linked folder leaf ID is contained in `linked`.
    #[must_use]
    pub(in crate::sync::mutations) fn all_served_folders_in(self, linked: &[&str]) -> bool {
        linked_folder_paths(self.as_raw())
            .all(|folder| linked_folder_leaf_id(folder).is_some_and(|id| linked.contains(&id)))
    }

    /// Reads optional `documentKekTargets.linkSetManifestHash`.
    #[inline(never)]
    pub(in crate::sync::mutations) fn kek_targets_link_set_hash(
        self,
    ) -> Result<Option<&'a str>, SyncError> {
        let Some(kek_targets) = self
            .as_raw()
            .get("documentKekTargets")
            .filter(|v| !v.is_null())
        else {
            return Ok(None);
        };
        req_str(kek_targets, "linkSetManifestHash", "documentKekTargets").map(Some)
    }

    /// Collects all `manifestHash` values present across `authorizingContainerPaths`
    /// and `linkedContainerPublicPaths`.
    pub(in crate::sync::mutations) fn present_folder_hashes(self) -> Vec<&'a str> {
        let mut out = Vec::new();
        for field in PRESENT_FOLDERS {
            for folder in list_in(self.as_raw(), field) {
                for state in list_in(folder, "path") {
                    if let Some(mh) = state.get("manifestHash").and_then(Value::as_str) {
                        out.push(mh);
                    }
                }
            }
        }
        out
    }
}

/// Borrowed wire view over purge-history verification evidence.
#[derive(Clone, Copy)]
#[repr(transparent)]
pub(in crate::sync) struct PurgeHistoryWire<'a>(&'a Value);

/// Borrowed slice of extra verified folder history bundles for purge verification.
#[derive(Clone, Copy)]
#[repr(transparent)]
pub(in crate::sync) struct ExtraFolderHistoryWire<'a>(&'a [&'a Value]);

/// Parsed document-manifest head inside purge history evidence, when present.
pub(in crate::sync::mutations) struct PurgeDocumentHeadWire<'a> {
    pub(in crate::sync::mutations) head: ManifestBundleWire<'a>,
    pub(in crate::sync::mutations) document_id: &'a str,
    pub(in crate::sync::mutations) organization_id: &'a str,
    pub(in crate::sync::mutations) history: ManifestBundleSliceWire<'a>,
}

impl<'a> ExtraFolderHistoryWire<'a> {
    #[must_use]
    pub(in crate::sync) const fn from_refs(bundles: &'a [&'a Value]) -> Self {
        Self(bundles)
    }

    pub(in crate::sync::mutations) fn insert_all_into(self, out: &mut BundleMapWire<'a>) {
        for &bundle in self.0 {
            if let Some(mh) = bundle.get("manifestHash").and_then(Value::as_str) {
                let _ = out.insert(mh.to_owned(), ManifestBundleWire::from_wire(bundle));
            }
        }
    }
}

impl<'a> PurgeHistoryWire<'a> {
    #[must_use]
    pub(in crate::sync) const fn from_wire(evidence: &'a Value) -> Self {
        Self(evidence)
    }

    #[must_use]
    pub(in crate::sync::mutations) const fn as_document_projection(
        self,
    ) -> DocumentProjectionWire<'a> {
        DocumentProjectionWire::from_wire(self.0)
    }

    #[must_use]
    pub(in crate::sync::mutations) fn path_bundles(self) -> ManifestBundleSliceWire<'a> {
        ManifestBundleSliceWire::from_wire(list_in(self.0, "path"))
    }

    #[must_use]
    pub(in crate::sync::mutations) fn container_history_bundles(
        self,
    ) -> ManifestBundleSliceWire<'a> {
        ManifestBundleSliceWire::from_wire(list_in(self.0, "documentContainerManifestHistory"))
    }

    /// Parses optional `documentManifest` and its required `state.{documentId,organizationId}`.
    #[inline(never)]
    pub(in crate::sync::mutations) fn parse_document_head(
        self,
    ) -> Result<Option<PurgeDocumentHeadWire<'a>>, SyncError> {
        let Some(head) = self.0.get("documentManifest") else {
            return Ok(None);
        };
        let state = head
            .get("state")
            .ok_or_else(|| SyncError::protocol("documentManifest missing state"))?;
        Ok(Some(PurgeDocumentHeadWire {
            head: ManifestBundleWire::from_wire(head),
            document_id: req_str(state, "documentId", "documentManifest state")?,
            organization_id: req_str(state, "organizationId", "documentManifest state")?,
            history: ManifestBundleSliceWire::from_wire(list_in(self.0, "documentManifestHistory")),
        }))
    }
}

/// Convenience alias for `ContainerProjectionWire::from_wire` inside authorizing path loops.
#[must_use]
pub(in crate::sync::mutations) const fn authorizing_entry_wire(
    value: &Value,
) -> ContainerProjectionWire<'_> {
    ContainerProjectionWire::from_wire(value)
}
