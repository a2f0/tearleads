//! Explicit wire-JSON and verified-head parsing boundary for content-key bundle
//! authority checks and signer attribution (`projection_verify_doc_key.rs`,
//! `projection_signers.rs`).

use serde_json::Value;
use tearleads_core::canonical::{StringMap, StringSet};

use super::super::{DocumentProjectionWire, ManifestBundleWire, SignedArtifactWire};
use crate::sync::SyncError;
use crate::sync::held_placements::VerifiedDocumentHeadRef;
use crate::sync::mutations::ack_verify::req_str;
use crate::sync::mutations::author::GroupPrincipalPolicyRef;
use crate::sync::mutations::projection_signers::Named;
use crate::sync::steps::doc::step_doc_parse::ContentKeyBundleWire;

/// Verified document manifests indexed by `manifestHash`.
pub(in crate::sync) struct VerifiedDocumentMapRef<'a>(StringMap<&'a Value>);

impl<'a> VerifiedDocumentMapRef<'a> {
    #[must_use]
    pub(in crate::sync) fn from_verified_map(map: StringMap<&'a Value>) -> Self {
        Self(map)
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

/// Parsed identity of one `contentKeyBundle.targets` entry.
pub(in crate::sync::mutations) struct ContentKeyTargetFields<'a> {
    pub(in crate::sync::mutations) container_id: &'a str,
    pub(in crate::sync::mutations) key_epoch_id: &'a str,
    pub(in crate::sync::mutations) manifest_hash: &'a str,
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

    /// Parses all target entries' `(containerId, containerKeyEpochId, containerManifestHash)`.
    #[inline(never)]
    pub(in crate::sync::mutations) fn parse_entries(
        self,
    ) -> Result<Vec<ContentKeyTargetFields<'a>>, SyncError> {
        let mut out = Vec::with_capacity(self.0.len());
        for target in self.0 {
            out.push(ContentKeyTargetFields {
                container_id: req_str(target, "containerId", "contentKeyBundle target")?,
                key_epoch_id: req_str(target, "containerKeyEpochId", "contentKeyBundle target")?,
                manifest_hash: req_str(target, "containerManifestHash", "contentKeyBundle target")?,
            });
        }
        Ok(out)
    }

    /// Extracts just `containerManifestHash` from every target entry.
    #[inline(never)]
    pub(in crate::sync::mutations) fn manifest_hashes(self) -> Result<Vec<&'a str>, SyncError> {
        let mut out = Vec::with_capacity(self.0.len());
        for target in self.0 {
            out.push(req_str(
                target,
                "containerManifestHash",
                "contentKeyBundle target",
            )?);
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

/// Parsed fields of a document manifest bundle's link event body.
pub(in crate::sync::mutations) struct DocumentLinkStepWire<'a> {
    pub(in crate::sync::mutations) event_type: &'a str,
    pub(in crate::sync::mutations) container_id: &'a str,
    pub(in crate::sync::mutations) container_manifest_hash: &'a str,
    pub(in crate::sync::mutations) previous_manifest_hash: Option<&'a str>,
}

/// Reads the link-event fields from a document manifest bundle.
#[inline(never)]
pub(in crate::sync::mutations) fn parse_document_link_step(
    bundle: ManifestBundleWire<'_>,
) -> Result<DocumentLinkStepWire<'_>, SyncError> {
    let raw = bundle.as_raw();
    let body = raw.pointer("/event/body").unwrap_or(&Value::Null);
    let event_type = req_str(body, "eventType", "document event")?;
    let container_id = if event_type == "document.link" {
        req_str(body, "containerId", "document event")?
    } else {
        ""
    };
    let container_manifest_hash = if event_type == "document.link" {
        req_str(body, "containerManifestHash", "document event")?
    } else {
        ""
    };
    let previous_manifest_hash = raw
        .pointer("/event/event/previousManifestHash")
        .and_then(Value::as_str);
    Ok(DocumentLinkStepWire {
        event_type,
        container_id,
        container_manifest_hash,
        previous_manifest_hash,
    })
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

    /// Appends every device-head or group-identity reference to `user_id` into `named`.
    pub(in crate::sync::mutations) fn collect_named_for(
        self,
        user_id: &str,
        groups: &'a StringMap<GroupPrincipalPolicyRef>,
        named: &mut Vec<Named<'a>>,
    ) {
        let text = |value: &'a Value, field: &str| value.get(field).and_then(Value::as_str);
        for head in list_in(self.0, "referencedUserDeviceHeads") {
            if text(head, "userId") == Some(user_id) {
                let device_state = text(head, "userDeviceStateHash").unwrap_or_default();
                named.push(Named::Devices(device_state));
            }
        }
        for head in list_in(self.0, "referencedPrincipalHeads") {
            let group = text(head, "principalId").and_then(|id| groups.get(id));
            let identity = group.and_then(|it| it.identity_at_referenced_head(head, user_id));
            named.extend(identity.map(Named::Identity));
        }
    }
}

/// Collects direct folder manifest hashes cited by a verified document's
/// `contentKeyBundle` and `documentManifest` -> `previousManifestHash` chain.
pub(in crate::sync::mutations) fn collect_verified_doc_cited_folder_hashes<'s>(
    document: VerifiedDocumentHeadRef<'s>,
    docs: &VerifiedDocumentMapRef<'s>,
) -> Vec<&'s str> {
    let raw = document.as_projection();
    let mut hashes = Vec::new();
    if let Some(bundle) = raw
        .get("contentKeyBundle")
        .map(ContentKeyBundleWire::from_wire)
        && let Ok(cited) =
            crate::sync::mutations::projection_verify_doc_key::cited_folder_hashes(bundle)
    {
        hashes.extend(cited);
    }
    let mut doc_seen = StringSet::new();
    let mut next_doc = raw
        .get("documentManifest")
        .and_then(|m| m.get("manifestHash"))
        .and_then(Value::as_str);
    while let Some(mh) = next_doc.filter(|mh| doc_seen.insert_str(mh)) {
        let Some(doc_state) = docs.get(mh) else {
            break;
        };
        let state_raw = doc_state.as_raw();
        push_doc_state_folder_deps(state_raw, &mut hashes);
        next_doc = state_raw
            .pointer("/state/previousManifestHash")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty());
    }
    hashes
}

/// Collects what the verified folder states reachable from `document` (within
/// `organization_id`, signed by somebody other than `user_id`) say of `user_id`.
pub(in crate::sync::mutations) fn collect_named_in_verified_document<'s>(
    document: VerifiedDocumentHeadRef<'s>,
    organization_id: &str,
    user_id: &str,
    groups: &'s StringMap<GroupPrincipalPolicyRef>,
) -> Vec<Named<'s>> {
    let raw = document.as_projection();
    let (docs, ctrs) = crate::sync::cited_paths::index_all_verified_projection_manifests(raw);
    let docs_ref = VerifiedDocumentMapRef::from_verified_map(docs);
    let mut stack = DocumentProjectionWire::from_wire(raw).present_folder_hashes();
    stack.extend(collect_verified_doc_cited_folder_hashes(
        document, &docs_ref,
    ));
    let mut visited = StringSet::new();
    let mut named = Vec::new();
    while let Some(mh) = stack.pop() {
        if !visited.insert_str(mh) {
            continue;
        }
        let Some(&bundle) = ctrs.get(mh) else {
            continue;
        };
        if bundle
            .pointer("/state/organizationId")
            .and_then(Value::as_str)
            != Some(organization_id)
        {
            continue;
        }
        let signer = bundle
            .pointer("/event/event/signerUserId")
            .and_then(Value::as_str);
        if signer.is_some_and(|s| s != user_id)
            && let Some(state) = bundle.get("state")
        {
            VerifiedContainerStateRef::from_verified(state)
                .collect_named_for(user_id, groups, &mut named);
        }
        for edge in [
            bundle.pointer("/event/event/previousManifestHash"),
            bundle.pointer("/state/previousManifestHash"),
            bundle.pointer("/event/body/parentManifestHash"),
            bundle.pointer("/state/parentManifestHash"),
        ] {
            if let Some(dep) = edge.and_then(Value::as_str).filter(|s| !s.is_empty())
                && !visited.contains(dep)
            {
                stack.push(dep);
            }
        }
        if let Some(event) = bundle.pointer("/event/event") {
            for dep in list_in(event, "dependencyManifestHashes") {
                if let Some(dep_mh) = dep.as_str().filter(|s| !s.is_empty())
                    && !visited.contains(dep_mh)
                {
                    stack.push(dep_mh);
                }
            }
        }
    }
    named
}

/// Returns the JSON array slice in `field`, or an empty slice if absent/non-array.
pub(in crate::sync::mutations) fn list_in<'v>(value: &'v Value, field: &str) -> &'v [Value] {
    value
        .get(field)
        .and_then(Value::as_array)
        .map_or(&[][..], Vec::as_slice)
}
