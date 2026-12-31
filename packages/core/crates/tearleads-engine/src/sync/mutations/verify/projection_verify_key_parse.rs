//! Explicit wire-JSON and verified-head field accessors for content-key bundle
//! authority checks and signer attribution (`projection_verify_doc_key.rs`,
//! `projection_signers.rs`).

use serde_json::Value;
use tearleads_core::canonical::StringMap;

use super::super::{ManifestBundleWire, SignedArtifactWire};
use crate::sync::SyncError;
use crate::sync::held_placements::VerifiedDocumentHeadRef;
use crate::sync::mutations::ack_verify::req_str;
use crate::sync::mutations::author::GroupPrincipalPolicyRef;
use crate::sync::steps::doc::step_doc_parse::ContentKeyBundleWire;

/// Owned map of verified document manifests indexed by `manifestHash`.
///
/// Constructed only inside `sync::mutations` from verified document projections
/// or verified document manifest chains.
pub(in crate::sync::mutations) struct OwnedVerifiedDocumentMap<'a>(StringMap<&'a Value>);

impl<'a> OwnedVerifiedDocumentMap<'a> {
    #[must_use]
    pub(in crate::sync::mutations) fn from_verified(map: StringMap<&'a Value>) -> Self {
        Self(map)
    }

    #[must_use]
    pub(in crate::sync::mutations) fn as_ref(&self) -> BorrowedVerifiedDocMap<'_, 'a> {
        BorrowedVerifiedDocMap(&self.0)
    }

    #[must_use]
    pub(in crate::sync::mutations) fn get(&self, mh: &str) -> Option<ManifestBundleWire<'a>> {
        self.0.get(mh).copied().map(ManifestBundleWire::from_wire)
    }

    #[must_use]
    pub(in crate::sync::mutations) const fn as_raw_map(&self) -> &StringMap<&'a Value> {
        &self.0
    }
}

/// Zero-copy borrowed view over an indexed map of verified document manifests.
#[derive(Clone, Copy)]
pub(in crate::sync) struct BorrowedVerifiedDocMap<'m, 'v>(&'m StringMap<&'v Value>);

impl<'m, 'v> BorrowedVerifiedDocMap<'m, 'v> {
    /// Borrows an indexed map of verified document manifests.
    ///
    /// Caller must ensure every entry in `map` comes from a verified document
    /// projection or verified document manifest chain.
    #[must_use]
    pub(in crate::sync) const fn from_verified(map: &'m StringMap<&'v Value>) -> Self {
        Self(map)
    }

    #[must_use]
    pub(in crate::sync::mutations) fn get(self, mh: &str) -> Option<ManifestBundleWire<'v>> {
        self.0.get(mh).copied().map(ManifestBundleWire::from_wire)
    }
}

/// Owned indexed map of verified container manifest bundles.
pub(in crate::sync::mutations) struct VerifiedContainerBundleMap<'a>(StringMap<&'a Value>);

impl<'a> VerifiedContainerBundleMap<'a> {
    #[must_use]
    pub(in crate::sync::mutations) fn get(
        &self,
        mh: &str,
    ) -> Option<VerifiedContainerBundleRef<'a>> {
        self.0.get(mh).copied().map(VerifiedContainerBundleRef)
    }
}

/// Borrowed view over one verified container manifest bundle.
#[derive(Clone, Copy)]
#[repr(transparent)]
pub(in crate::sync::mutations) struct VerifiedContainerBundleRef<'a>(&'a Value);

impl<'a> VerifiedContainerBundleRef<'a> {
    #[must_use]
    pub(in crate::sync::mutations) fn organization_id(self) -> Option<&'a str> {
        self.0
            .pointer("/state/organizationId")
            .and_then(Value::as_str)
    }

    #[must_use]
    pub(in crate::sync::mutations) fn signer_user_id(self) -> Option<&'a str> {
        self.0
            .pointer("/event/event/signerUserId")
            .and_then(Value::as_str)
    }

    #[must_use]
    pub(in crate::sync::mutations) fn state(self) -> Option<VerifiedContainerStateRef<'a>> {
        self.0.get("state").map(VerifiedContainerStateRef)
    }

    /// Collects all predecessor, parent, and event dependency manifest hashes on this bundle.
    pub(in crate::sync::mutations) fn commitment_and_dependency_edges(self) -> Vec<&'a str> {
        let mut out = Vec::new();
        for edge in [
            self.0.pointer("/event/event/previousManifestHash"),
            self.0.pointer("/state/previousManifestHash"),
            self.0.pointer("/event/body/parentManifestHash"),
            self.0.pointer("/state/parentManifestHash"),
        ] {
            if let Some(dep) = edge.and_then(Value::as_str).filter(|s| !s.is_empty()) {
                out.push(dep);
            }
        }
        if let Some(event) = self.0.pointer("/event/event") {
            for dep in list_in(event, "dependencyManifestHashes") {
                if let Some(dep_mh) = dep.as_str().filter(|s| !s.is_empty()) {
                    out.push(dep_mh);
                }
            }
        }
        out
    }
}

/// Indexes all verified document and container manifests from a verified document head.
pub(in crate::sync::mutations) fn index_verified_projection_manifests(
    head: VerifiedDocumentHeadRef<'_>,
) -> (OwnedVerifiedDocumentMap<'_>, VerifiedContainerBundleMap<'_>) {
    let (docs, ctrs) =
        crate::sync::cited_paths::index_all_verified_projection_manifests(head.as_projection());
    (
        OwnedVerifiedDocumentMap(docs),
        VerifiedContainerBundleMap(ctrs),
    )
}

/// Verified container path entries indexed by `manifestHash`.
pub(in crate::sync::mutations) struct VerifiedFolderEntriesRef<'a>(StringMap<&'a Value>);

/// Borrowed view over one verified container path entry (`{ manifestHash, state, principals }`).
#[derive(Clone, Copy)]
#[repr(transparent)]
pub(in crate::sync::mutations) struct VerifiedFolderEntryRef<'a>(&'a Value);

impl<'a> VerifiedFolderEntryRef<'a> {
    #[must_use]
    pub(in crate::sync::mutations) const fn as_raw(self) -> &'a Value {
        self.0
    }

    #[inline(never)]
    pub(in crate::sync::mutations) fn state_str(self, field: &str) -> Result<&'a str, SyncError> {
        self.0
            .get("state")
            .ok_or_else(|| SyncError::protocol("verified container entry missing state"))
            .and_then(|state| req_str(state, field, "verified container state"))
    }
}

impl<'a> VerifiedFolderEntriesRef<'a> {
    #[must_use]
    pub(in crate::sync::mutations) fn new() -> Self {
        Self(StringMap::new())
    }

    #[must_use]
    pub(in crate::sync::mutations) fn from_owned_map(folders: &'a StringMap<Value>) -> Self {
        Self(StringMap::from_pairs(
            folders.iter().map(|(h, v)| (h.clone(), v)),
        ))
    }

    pub(in crate::sync::mutations) fn insert(
        &mut self,
        key: String,
        entry: VerifiedFolderEntryRef<'a>,
    ) -> Option<VerifiedFolderEntryRef<'a>> {
        self.0.insert(key, entry.0).map(VerifiedFolderEntryRef)
    }

    #[must_use]
    pub(in crate::sync::mutations) fn get(&self, key: &str) -> Option<VerifiedFolderEntryRef<'a>> {
        self.0.get(key).copied().map(VerifiedFolderEntryRef)
    }

    #[must_use]
    pub(in crate::sync::mutations) fn contains_key(&self, key: &str) -> bool {
        self.0.contains_key(key)
    }

    #[must_use]
    pub(in crate::sync::mutations) fn len(&self) -> usize {
        self.0.len()
    }

    #[must_use]
    pub(in crate::sync::mutations) const fn as_raw_map(&self) -> &StringMap<&'a Value> {
        &self.0
    }
}

/// Borrowed wire slice of `contentKeyBundle.targets` entries.
#[derive(Clone, Copy)]
#[repr(transparent)]
pub(in crate::sync::mutations) struct ContentKeyTargetsWire<'a>(&'a [Value]);

/// Borrowed wire view over one `contentKeyBundle.targets[*]` entry.
#[derive(Clone, Copy)]
#[repr(transparent)]
pub(in crate::sync::mutations) struct ContentKeyTargetWire<'a>(&'a Value);

impl<'a> ContentKeyTargetWire<'a> {
    #[inline(never)]
    pub(in crate::sync::mutations) fn container_id(self) -> Result<&'a str, SyncError> {
        req_str(self.0, "containerId", "contentKeyBundle target")
    }

    #[inline(never)]
    pub(in crate::sync::mutations) fn key_epoch_id(self) -> Result<&'a str, SyncError> {
        req_str(self.0, "containerKeyEpochId", "contentKeyBundle target")
    }

    #[inline(never)]
    pub(in crate::sync::mutations) fn manifest_hash(self) -> Result<&'a str, SyncError> {
        req_str(self.0, "containerManifestHash", "contentKeyBundle target")
    }
}

impl<'a> ContentKeyTargetsWire<'a> {
    /// Extracts the required `targets` array from a [`ContentKeyBundleWire`].
    #[inline(never)]
    pub(in crate::sync::mutations) fn from_bundle(
        bundle: ContentKeyBundleWire<'a>,
    ) -> Result<Self, SyncError> {
        bundle
            .as_raw()
            .get("targets")
            .and_then(Value::as_array)
            .map(|a| Self(a.as_slice()))
            .ok_or_else(|| SyncError::protocol("contentKeyBundle missing targets"))
    }

    /// Returns lazily-parsed [`ContentKeyTargetWire`] handles in wire order.
    #[must_use]
    pub(in crate::sync::mutations) fn targets(self) -> Vec<ContentKeyTargetWire<'a>> {
        self.0.iter().map(ContentKeyTargetWire).collect()
    }

    /// Extracts just `containerManifestHash` from every target entry.
    #[inline(never)]
    pub(in crate::sync::mutations) fn manifest_hashes(self) -> Result<Vec<&'a str>, SyncError> {
        let mut out = Vec::with_capacity(self.0.len());
        for target in self.0 {
            out.push(ContentKeyTargetWire(target).manifest_hash()?);
        }
        Ok(out)
    }
}

/// Extracts `signedBundle` from a [`ContentKeyBundleWire`].
#[inline(never)]
pub(in crate::sync::mutations) fn require_signed_bundle(
    bundle: ContentKeyBundleWire<'_>,
) -> Result<SignedArtifactWire<'_>, SyncError> {
    bundle
        .as_raw()
        .get("signedBundle")
        .map(SignedArtifactWire::from_wire)
        .ok_or_else(|| SyncError::protocol("contentKeyBundle missing signedBundle"))
}

/// Extracts `signedBundle` or a null sentinel for signer user ID reading.
#[must_use]
pub(in crate::sync::mutations) fn signed_bundle_or_null(
    bundle: ContentKeyBundleWire<'_>,
) -> SignedArtifactWire<'_> {
    SignedArtifactWire::from_wire(bundle.as_raw().get("signedBundle").unwrap_or(&Value::Null))
}

/// Extracts `documentId` from a `contentKeyBundle`.
#[inline(never)]
pub(in crate::sync::mutations) fn bundle_document_id(
    bundle: ContentKeyBundleWire<'_>,
) -> Result<&str, SyncError> {
    req_str(bundle.as_raw(), "documentId", "contentKeyBundle")
}

/// Extracts `linkSetManifestHash` from a `contentKeyBundle`.
#[inline(never)]
pub(in crate::sync::mutations) fn bundle_link_set_hash(
    bundle: ContentKeyBundleWire<'_>,
) -> Result<&str, SyncError> {
    req_str(bundle.as_raw(), "linkSetManifestHash", "contentKeyBundle")
}

/// Parsed step of a document manifest bundle's link-set transition.
pub(in crate::sync::mutations) enum DocumentLinkStepWire<'a> {
    Link {
        container_id: &'a str,
        container_manifest_hash: &'a str,
        previous_manifest_hash: Option<&'a str>,
    },
    Other,
}

/// Reads the link-event fields from a document manifest bundle.
#[inline(never)]
pub(in crate::sync::mutations) fn parse_document_link_step(
    bundle: ManifestBundleWire<'_>,
) -> Result<DocumentLinkStepWire<'_>, SyncError> {
    let raw = bundle.as_raw();
    let body = raw.pointer("/event/body").unwrap_or(&Value::Null);
    let event_type = req_str(body, "eventType", "document event")?;
    if event_type != "document.link" {
        return Ok(DocumentLinkStepWire::Other);
    }
    Ok(DocumentLinkStepWire::Link {
        container_id: req_str(body, "containerId", "document event")?,
        container_manifest_hash: req_str(body, "containerManifestHash", "document event")?,
        previous_manifest_hash: raw
            .pointer("/event/event/previousManifestHash")
            .and_then(Value::as_str),
    })
}

/// Extracts `(documentManifest.manifestHash, contentKeyBundle)` from a verified head.
#[must_use]
pub(in crate::sync::mutations) fn verified_doc_head_parts(
    head: VerifiedDocumentHeadRef<'_>,
) -> (Option<&str>, Option<ContentKeyBundleWire<'_>>) {
    let raw = head.as_projection();
    let head_hash = raw
        .get("documentManifest")
        .and_then(|m| m.get("manifestHash"))
        .and_then(Value::as_str);
    let bundle = raw
        .get("contentKeyBundle")
        .map(ContentKeyBundleWire::from_wire);
    (head_hash, bundle)
}

/// Extracts signer, dependency hashes, and `containerManifestHash` from a document state bundle.
pub(in crate::sync::mutations) fn document_state_signer_and_folder_deps(
    state: ManifestBundleWire<'_>,
) -> Result<(&str, Vec<&str>), SyncError> {
    let raw = state.as_raw();
    let event = raw.pointer("/event/event").unwrap_or(&Value::Null);
    let signer = req_str(event, "signerUserId", "document event")?;
    let mut deps = Vec::new();
    push_doc_state_folder_deps(raw, &mut deps);
    Ok((signer, deps))
}

/// Extracts direct folder deps and optional `state.previousManifestHash` from a document state bundle.
pub(in crate::sync::mutations) fn document_state_folder_deps_and_prev(
    state: ManifestBundleWire<'_>,
) -> (Vec<&str>, Option<&str>) {
    let raw = state.as_raw();
    let mut deps = Vec::new();
    push_doc_state_folder_deps(raw, &mut deps);
    let prev = raw
        .pointer("/state/previousManifestHash")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty());
    (deps, prev)
}

fn push_doc_state_folder_deps<'a>(state_raw: &'a Value, out: &mut Vec<&'a str>) {
    if let Some(event) = state_raw.pointer("/event/event") {
        for dep in list_in(event, "dependencyManifestHashes") {
            if let Some(dep_mh) = dep.as_str().filter(|s| !s.is_empty()) {
                out.push(dep_mh);
            }
        }
    }
    if let Some(target_mh) = state_raw
        .pointer("/event/body/containerManifestHash")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        out.push(target_mh);
    }
}

/// Borrowed view over a verified container manifest `state` JSON object.
#[derive(Clone, Copy)]
#[repr(transparent)]
pub(in crate::sync::mutations) struct VerifiedContainerStateRef<'a>(&'a Value);

impl<'a> VerifiedContainerStateRef<'a> {
    #[must_use]
    pub(in crate::sync::mutations) const fn from_verified(state: &'a Value) -> Self {
        Self(state)
    }

    /// Returns `userDeviceStateHash` values referenced for `user_id`.
    #[must_use]
    pub(in crate::sync::mutations) fn device_state_hashes_for(self, user_id: &str) -> Vec<&'a str> {
        let mut out = Vec::new();
        for head in list_in(self.0, "referencedUserDeviceHeads") {
            if head.get("userId").and_then(Value::as_str) == Some(user_id) {
                let device_state = head
                    .get("userDeviceStateHash")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                out.push(device_state);
            }
        }
        out
    }

    /// Returns group-vouched identity fingerprints referenced for `user_id`.
    #[must_use]
    pub(in crate::sync::mutations) fn group_identities_for(
        self,
        user_id: &str,
        groups: &'a StringMap<GroupPrincipalPolicyRef>,
    ) -> Vec<&'a str> {
        let mut out = Vec::new();
        for head in list_in(self.0, "referencedPrincipalHeads") {
            let Some(parsed) =
                crate::sync::mutations::codec::author_wire::ReferencedPrincipalHeadRef::from_wire(
                    head,
                )
            else {
                continue;
            };
            let group = groups.get(parsed.principal_id);
            if let Some(identity) =
                group.and_then(|it| it.identity_at_referenced_head(parsed, user_id))
            {
                out.push(identity);
            }
        }
        out
    }
}

/// Returns the JSON array slice in `field`, or an empty slice if absent/non-array.
pub(in crate::sync::mutations) fn list_in<'v>(value: &'v Value, field: &str) -> &'v [Value] {
    value
        .get(field)
        .and_then(Value::as_array)
        .map_or(&[][..], Vec::as_slice)
}
