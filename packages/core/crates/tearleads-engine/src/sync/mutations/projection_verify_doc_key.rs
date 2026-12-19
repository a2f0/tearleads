//! Whether a document's content key was signed by someone who may write to the
//! document.
//!
//! Wrapping a key needs only a folder's public key, so the server could wrap
//! one that it chose. The bundle's signature says who made the key, and this
//! module holds that signer to write access in one of the folders the document
//! was in, at the states the bundle cites. A later loss of access does not undo
//! a key: access is read at the cited states, never at the current ones.

use std::collections::BTreeMap;

use serde_json::Value;
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};

use super::super::SyncError;
use super::super::cited_paths::{
    CitedPathFloors, collect_container_event_dependencies, collect_document_manifest_floor_hashes,
    container_path_entry_from_bundle, descends_from, index_verified_projection_manifests,
    reconstruct_cited_container_paths,
};
use super::super::cited_paths_floors::assert_container_heads_descend_from_floors;
use super::super::container_path_access::container_path_allows_write;
use super::ack_verify::req_str;
use super::author::GroupPrincipalPolicyRef;

fn refusal(code: KeyingVerificationCode, what: impl AsRef<str>) -> SyncError {
    SyncError::Keying(KeyingRefusal::verification(
        code,
        format!("document content-key bundle {}", what.as_ref()),
    ))
}

/// The verified manifests that a bundle's citations are looked up in.
pub(in crate::sync) struct KeyBundleEvidence<'a> {
    /// The document's manifests by hash.
    pub(super) documents: StringMap<&'a Value>,
    /// The folder states by manifest hash, as entries of a container path.
    pub(super) folders: StringMap<Value>,
    /// The manifests that each folder state's own event cites.
    pub(super) citations: StringMap<Vec<String>>,
    pub(super) organization_id: &'a str,
}

impl<'a> KeyBundleEvidence<'a> {
    /// The manifests of a projection that
    /// [`super::projection_verify_doc::verify_document_writer_projection`] accepted.
    ///
    /// # Errors
    /// Returns [`SyncError::Protocol`] if a manifest lacks its state.
    pub(in crate::sync) fn of_verified_projection(
        projection: &'a Value,
        organization_id: &'a str,
    ) -> Result<Self, SyncError> {
        let (documents, mut bundles) = index_verified_projection_manifests(projection);
        for path in json_array(projection, "linkedContainerPublicPaths") {
            for bundle in json_array(path, "path") {
                let hash = req_str(bundle, "manifestHash", "public path")?;
                let _ = bundles.insert(hash.to_owned(), bundle);
            }
        }
        let mut folders = StringMap::new();
        for (hash, bundle) in &bundles {
            let _ = folders.insert(hash.clone(), container_path_entry_from_bundle(bundle)?);
        }
        Ok(Self {
            documents,
            folders,
            citations: collect_container_event_dependencies(&bundles),
            organization_id,
        })
    }

    /// The document manifest whose folders `signed` was made for.
    pub(super) fn opening_document(&self, signed: &Value) -> Result<&'a Value, SyncError> {
        let hash = req_str(signed, "linkSetManifestHash", "signedBundle")?;
        self.documents.get(hash).copied().ok_or_else(|| {
            refusal(
                KeyingVerificationCode::MissingDependency,
                "signedBundle.linkSetManifestHash is not in verified document manifest chain",
            )
        })
    }
}

/// The folder manifests that a bundle cites: the states it was signed at, the
/// paths that give its signer access, and those its key is wrapped to.
pub(super) fn cited_folder_hashes(bundle: &Value) -> Result<Vec<&str>, SyncError> {
    let signed = signed_bundle(bundle)?;
    let mut hashes = hash_list(signed, "openingContainerManifestHashes")?;
    hashes.extend(hash_list(signed, "authorizingManifestHashes")?);
    for target in key_targets(bundle)? {
        hashes.push(req_str(
            target,
            "containerManifestHash",
            "contentKeyBundle target",
        )?);
    }
    Ok(hashes)
}

/// Refuses a content-key bundle whose signer could not write to the document at
/// the folder states that the bundle cites, or whose key is wrapped to other
/// folder keys than those states have. The bundle's signature is checked apart.
///
/// # Errors
/// Returns [`SyncError::Keying`], which is an integrity failure: the caller
/// uses no key of the bundle and records a security incident.
#[inline(never)]
pub(super) fn verify_content_key_bundle_authority(
    bundle: &Value,
    evidence: &KeyBundleEvidence<'_>,
    group_policies: &StringMap<GroupPrincipalPolicyRef>,
) -> Result<(), SyncError> {
    let signed = signed_bundle(bundle)?;
    let document = evidence.opening_document(signed)?;
    let opening = hash_list(signed, "openingContainerManifestHashes")?;
    let authorizing = hash_list(signed, "authorizingManifestHashes")?;
    let entries =
        StringMap::from_pairs(evidence.folders.iter().map(|(hash, it)| (hash.clone(), it)));
    let floor_hashes = collect_document_manifest_floor_hashes(document, &evidence.documents)?;
    let floors = CitedPathFloors {
        floor_manifest_hashes: &floor_hashes,
        floor_by_container_id: None,
        container_event_dependencies: Some(&evidence.citations),
    };

    let opened = opening_folders(&opening, document, evidence.organization_id, &entries)?;
    assert_container_heads_descend_from_floors(&opened, &entries, &floors)?;
    assert_targets_match(key_targets(bundle)?, &opened, &evidence.documents, &entries)?;

    let author = req_str(signed, "signerUserId", "signedBundle")?;
    for path in &reconstruct_cited_container_paths(&authorizing, &entries, &floors)? {
        let is_opening = path
            .last()
            .and_then(|leaf| leaf.get("manifestHash")?.as_str())
            .is_some_and(|hash| opening.contains(&hash));
        if is_opening && container_path_allows_write(path, author, group_policies)? {
            return Ok(());
        }
    }
    Err(refusal(
        KeyingVerificationCode::Unauthorized,
        "signer lacks write access on any linked container",
    ))
}

fn json_array<'a>(owner: &'a Value, field: &str) -> &'a [Value] {
    owner
        .get(field)
        .and_then(Value::as_array)
        .map_or(&[], Vec::as_slice)
}

fn signed_bundle(bundle: &Value) -> Result<&Value, SyncError> {
    bundle
        .get("signedBundle")
        .ok_or_else(|| SyncError::protocol("contentKeyBundle missing signedBundle"))
}

fn key_targets(bundle: &Value) -> Result<&[Value], SyncError> {
    bundle
        .get("targets")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .ok_or_else(|| SyncError::protocol("contentKeyBundle missing targets"))
}

fn hash_list<'a>(signed: &'a Value, field: &str) -> Result<Vec<&'a str>, SyncError> {
    signed
        .get(field)
        .and_then(Value::as_array)
        .and_then(|hashes| hashes.iter().map(Value::as_str).collect())
        .ok_or_else(|| SyncError::Protocol(format!("signedBundle missing {field}")))
}

/// The folder states the key was made for, by folder. They are exactly the
/// folders that the document was linked in at the cited link set.
fn opening_folders<'a>(
    opening: &[&str],
    document: &Value,
    organization_id: &str,
    entries: &StringMap<&'a Value>,
) -> Result<StringMap<&'a Value>, SyncError> {
    let mut opened = StringMap::new();
    for hash in opening {
        let entry = entries.get(hash).copied().ok_or_else(|| {
            refusal(
                KeyingVerificationCode::MissingDependency,
                format!("cites unverified opening container manifest {hash}"),
            )
        })?;
        if state_str(entry, "organizationId")? != organization_id {
            return Err(refusal(
                KeyingVerificationCode::ObjectMismatch,
                "opening container manifest crosses organizations",
            ));
        }
        let folder = state_str(entry, "containerId")?.to_owned();
        if opened.insert(folder, entry).is_some() {
            return Err(refusal(
                KeyingVerificationCode::DuplicateEntry,
                "names a linked container more than once",
            ));
        }
    }
    let linked = document
        .pointer("/state/linkedContainerIds")
        .and_then(Value::as_array)
        .ok_or_else(|| SyncError::protocol("document manifest missing linkedContainerIds"))?;
    let same = linked.len() == opened.len()
        && linked
            .iter()
            .all(|id| id.as_str().is_some_and(|id| opened.contains_key(id)));
    if !same {
        return Err(refusal(
            KeyingVerificationCode::ObjectMismatch,
            "opening container manifests do not match the opening link set",
        ));
    }
    Ok(opened)
}

/// Every opening folder has one target, and every target is wrapped to the
/// folder key that the document's writers signed for, at the signed state of the
/// folder or a later one with the same key.
fn assert_targets_match(
    targets: &[Value],
    opened: &StringMap<&Value>,
    documents: &StringMap<&Value>,
    entries: &StringMap<&Value>,
) -> Result<(), SyncError> {
    let mut by_folder: BTreeMap<&str, &Value> = BTreeMap::new();
    for target in targets {
        let folder = req_str(target, "containerId", "contentKeyBundle target")?;
        if by_folder.insert(folder, target).is_some() {
            return Err(refusal(
                KeyingVerificationCode::DuplicateEntry,
                "repeats a container target",
            ));
        }
    }
    if let Some(folder) = opened
        .keys()
        .find(|it| !by_folder.contains_key(it.as_str()))
    {
        return Err(refusal(
            KeyingVerificationCode::ObjectMismatch,
            format!("target for container {folder} is missing"),
        ));
    }
    for (folder, target) in by_folder {
        let mismatch = |what: &str| {
            refusal(
                KeyingVerificationCode::ObjectMismatch,
                format!("target for container {folder} {what}"),
            )
        };
        let signed = opened
            .get(folder)
            .copied()
            .or_else(|| linked_state(folder, documents, entries))
            .ok_or_else(|| mismatch("is not for a linked container"))?;
        let key = state_str(signed, "containerKeyEpochId")?;
        if req_str(target, "containerKeyEpochId", "contentKeyBundle target")? != key {
            return Err(mismatch("has another key than its signed manifest"));
        }
        let hash = req_str(target, "containerManifestHash", "contentKeyBundle target")?;
        let served = entries
            .get(hash)
            .copied()
            .ok_or_else(|| mismatch("cites an unverified manifest"))?;
        if state_str(served, "containerId")? != folder
            || state_str(served, "containerKeyEpochId")? != key
        {
            return Err(mismatch("does not match its signed manifest"));
        }
        if !descends_from(entries, served, signed) {
            return Err(refusal(
                KeyingVerificationCode::Rollback,
                format!("target for container {folder} does not descend from its signed manifest"),
            ));
        }
    }
    Ok(())
}

/// The state that `folder` had when the document was last linked to it. A key
/// is carried to a folder that is linked later, with no new signature on it.
fn linked_state<'a>(
    folder: &str,
    documents: &StringMap<&Value>,
    entries: &StringMap<&'a Value>,
) -> Option<&'a Value> {
    let link = documents
        .values()
        .filter_map(|manifest| {
            let body = manifest.pointer("/event/body")?;
            let is_link = body.get("eventType")?.as_str()? == "document.link"
                && body.get("containerId")?.as_str()? == folder;
            is_link.then_some((manifest.pointer("/state/epoch")?.as_u64()?, body))
        })
        .max_by_key(|(epoch, _)| *epoch)?;
    let hash = link.1.get("containerManifestHash")?.as_str()?;
    entries.get(hash).copied()
}

fn state_str<'a>(entry: &'a Value, field: &str) -> Result<&'a str, SyncError> {
    entry
        .get("state")
        .ok_or_else(|| SyncError::protocol("verified container entry missing state"))
        .and_then(|state| req_str(state, field, "verified container state"))
}
