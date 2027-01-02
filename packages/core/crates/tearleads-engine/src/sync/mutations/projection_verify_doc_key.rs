//! Whether a document's content key was signed by someone who may write to the
//! document.
//!
//! Wrapping a key needs only a folder's public key, so the server could wrap
//! one that it chose. The bundle's signature says who made the key, and this
//! module holds that signer to write access in one of the folders the document
//! was in, at the states the bundle cites. A later loss of access does not undo
//! a key: access is read at the cited states, never at the current ones.

use serde_json::Value;
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};

use super::super::SyncError;
use super::super::cited_paths::{
    CitedContainerBundlesWireRef, CitedContainerEntriesRef, CitedContainerEntryRef,
    CitedContainerHeadsByIdRef, CitedDocumentBundleRef, CitedDocumentBundlesRef, CitedPathFloors,
    collect_container_event_dependencies, collect_document_manifest_floor_hashes,
    container_path_entry_from_bundle, descends_from, index_all_verified_projection_manifests,
    reconstruct_cited_container_paths,
};
use super::author::GroupPrincipalPolicyRef;
use super::projection_verify::parse::doc_parse::{
    ContentKeyTargetsWire, DocumentLinkStepWire, OwnedVerifiedDocumentMap,
    VerifiedFolderEntriesRef, bundle_link_set_hash, parse_document_link_step,
    require_signed_bundle,
};
use super::projection_verify::parse::{ManifestBundleWire, SignedArtifactWire};
use crate::sync::crawl::cited_paths_floors::assert_container_heads_descend_from_floors;
use crate::sync::crawl::container_path_access::{
    VerifiedContainerPathSlice, container_path_allows_write,
};
use crate::sync::held_placements::VerifiedDocumentHeadRef;
use crate::sync::steps::doc::step_doc_parse::ContentKeyBundleWire;

fn refusal(code: KeyingVerificationCode, what: impl AsRef<str>) -> SyncError {
    SyncError::Keying(KeyingRefusal::verification(
        code,
        format!("document content-key bundle {}", what.as_ref()),
    ))
}

/// The verified manifests that a bundle's citations are looked up in.
pub(in crate::sync) struct KeyBundleEvidence<'a> {
    /// The document's manifests by hash.
    pub(super) documents: OwnedVerifiedDocumentMap<'a>,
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
        projection: VerifiedDocumentHeadRef<'a>,
        organization_id: &'a str,
    ) -> Result<Self, SyncError> {
        let (documents, bundles) = index_all_verified_projection_manifests(projection);
        let mut folders = StringMap::new();
        for (hash, bundle) in &bundles {
            let _ = folders.insert(hash.clone(), container_path_entry_from_bundle(bundle)?);
        }
        Ok(Self {
            documents: OwnedVerifiedDocumentMap::from_verified(documents),
            folders,
            citations: collect_container_event_dependencies(
                CitedContainerBundlesWireRef::from_wire(&bundles),
            ),
            organization_id,
        })
    }
}

/// The document manifest whose folders `signed` was made for.
pub(super) fn opening_document<'a>(
    signed: SignedArtifactWire<'_>,
    documents: &OwnedVerifiedDocumentMap<'a>,
) -> Result<ManifestBundleWire<'a>, SyncError> {
    let hash = signed.link_set_manifest_hash()?;
    documents.get(hash).ok_or_else(|| {
        refusal(
            KeyingVerificationCode::MissingDependency,
            "signedBundle.linkSetManifestHash is not in verified document manifest chain",
        )
    })
}

/// The document manifest whose folders the bundle's key is wrapped for now: the
/// opening one, or a later one that only added folders. It is not signed, and a
/// newer one than this projection knows is no integrity failure.
pub(super) fn current_document<'a>(
    bundle: ContentKeyBundleWire<'_>,
    documents: &OwnedVerifiedDocumentMap<'a>,
) -> Result<ManifestBundleWire<'a>, SyncError> {
    let hash = bundle_link_set_hash(bundle)?;
    documents.get(hash).ok_or_else(|| {
        SyncError::crypto(
            "contentKeyBundle linkSetManifestHash is not in verified document manifest chain",
        )
    })
}

/// The folder manifests that a bundle cites: the states it was signed at, the
/// paths that give its signer access, and those its key is wrapped to.
pub(super) fn cited_folder_hashes(
    bundle: ContentKeyBundleWire<'_>,
) -> Result<Vec<&str>, SyncError> {
    let signed = require_signed_bundle(bundle)?;
    let mut hashes = signed.hash_list("openingContainerManifestHashes")?;
    hashes.extend(signed.hash_list("authorizingManifestHashes")?);
    hashes.extend(ContentKeyTargetsWire::from_bundle(bundle)?.manifest_hashes()?);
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
    bundle: ContentKeyBundleWire<'_>,
    evidence: &KeyBundleEvidence<'_>,
    group_policies: &StringMap<GroupPrincipalPolicyRef>,
) -> Result<(), SyncError> {
    let signed = require_signed_bundle(bundle)?;
    let document = opening_document(signed, &evidence.documents)?;
    let current = current_document(bundle, &evidence.documents)?;
    let links = links_since(document, current, &evidence.documents)?;
    let opening = signed.hash_list("openingContainerManifestHashes")?;
    let authorizing = signed.hash_list("authorizingManifestHashes")?;
    let entries = VerifiedFolderEntriesRef::from_owned_map(&evidence.folders);
    let floor_hashes = collect_document_manifest_floor_hashes(
        CitedDocumentBundleRef::from_verified(document.as_raw()),
        CitedDocumentBundlesRef::from_verified(evidence.documents.as_raw_map()),
    )?;
    let floors = CitedPathFloors {
        floor_manifest_hashes: &floor_hashes,
        floor_by_container_id: None,
        container_event_dependencies: Some(&evidence.citations),
    };

    let opened = opening_folders(&opening, document, evidence.organization_id, &entries)?;
    assert_container_heads_descend_from_floors(
        CitedContainerHeadsByIdRef::from_verified(opened.as_raw_map()),
        CitedContainerEntriesRef::from_verified(entries.as_raw_map()),
        &floors,
    )?;
    assert_targets_match(
        ContentKeyTargetsWire::from_bundle(bundle)?,
        current,
        &opened,
        &links,
        &entries,
    )?;

    // A folder inside another one still names the outer one's earlier state,
    // where the signer may have had access that the key is too new for.
    let signed_at: Vec<String> = floor_hashes
        .iter()
        .map(String::as_str)
        .chain(opening.iter().copied())
        .map(str::to_owned)
        .collect();
    let access_floors = CitedPathFloors {
        floor_manifest_hashes: &signed_at,
        ..floors
    };
    let author = signed.signer_user_id("signedBundle")?;
    for path in &reconstruct_cited_container_paths(
        &authorizing,
        CitedContainerEntriesRef::from_verified(entries.as_raw_map()),
        &access_floors,
    )? {
        let is_opening = path
            .last()
            .and_then(|leaf| leaf.get("manifestHash")?.as_str())
            .is_some_and(|hash| opening.contains(&hash));
        if is_opening
            && container_path_allows_write(
                VerifiedContainerPathSlice::from_verified(path),
                author,
                group_policies,
            )?
        {
            return Ok(());
        }
    }
    Err(refusal(
        KeyingVerificationCode::Unauthorized,
        "signer lacks write access on any linked container",
    ))
}

/// The folder states the key was made for, by folder. They are exactly the
/// folders that the document was linked in at the cited link set.
fn opening_folders<'a>(
    opening: &[&str],
    document: ManifestBundleWire<'_>,
    organization_id: &str,
    entries: &VerifiedFolderEntriesRef<'a>,
) -> Result<VerifiedFolderEntriesRef<'a>, SyncError> {
    let mut opened = VerifiedFolderEntriesRef::new();
    for hash in opening {
        let entry = entries.get(hash).ok_or_else(|| {
            refusal(
                KeyingVerificationCode::MissingDependency,
                format!("cites unverified opening container manifest {hash}"),
            )
        })?;
        if entry.state_str("organizationId")? != organization_id {
            return Err(refusal(
                KeyingVerificationCode::ObjectMismatch,
                "opening container manifest crosses organizations",
            ));
        }
        let folder = entry.state_str("containerId")?.to_owned();
        if opened.insert(folder, entry).is_some() {
            return Err(refusal(
                KeyingVerificationCode::DuplicateEntry,
                "names a linked container more than once",
            ));
        }
    }
    assert_linked_folders(
        document,
        opened.len(),
        &|id| opened.contains_key(id),
        "opening container manifests do not match the opening link set",
    )?;
    Ok(opened)
}

/// Refuses with `message` unless `document` is linked to `count` folders, all `named`.
fn assert_linked_folders(
    document: ManifestBundleWire<'_>,
    count: usize,
    named: &dyn Fn(&str) -> bool,
    message: &str,
) -> Result<(), SyncError> {
    let linked = linked_folders(document)?;
    if linked.len() == count && linked.iter().all(|id| named(id)) {
        return Ok(());
    }
    Err(refusal(KeyingVerificationCode::ObjectMismatch, message))
}

pub(super) fn linked_folders(document: ManifestBundleWire<'_>) -> Result<Vec<&str>, SyncError> {
    document.linked_container_ids()
}

/// The state of each folder that the document was linked to after `opening`, up
/// to `current`. Such a folder gets the key with no new signature on it. An
/// unlink takes a folder's readers away, so no key outlives one.
fn links_since<'a>(
    opening: ManifestBundleWire<'_>,
    current: ManifestBundleWire<'a>,
    documents: &OwnedVerifiedDocumentMap<'a>,
) -> Result<StringMap<&'a str>, SyncError> {
    let opening_hash = opening.req_manifest_hash("document manifest")?;
    let mut links = StringMap::new();
    let mut at = current;
    while at.req_manifest_hash("document manifest")? != opening_hash {
        let DocumentLinkStepWire::Link {
            container_id,
            container_manifest_hash,
            previous_manifest_hash,
        } = parse_document_link_step(at)?
        else {
            return Err(refusal(
                KeyingVerificationCode::ObjectMismatch,
                "carries its key over an unlink",
            ));
        };
        let _ = links.get_or_insert_with(container_id, || container_manifest_hash);
        at = previous_manifest_hash
            .and_then(|previous| documents.get(previous))
            .ok_or_else(|| {
                refusal(
                    KeyingVerificationCode::Rollback,
                    "is for an older link set than the one it was signed for",
                )
            })?;
    }
    Ok(links)
}

/// Every folder of the link set `current` has one target, wrapped to the folder
/// key that the document's writers signed for: in the bundle, or in the event
/// that linked the folder later. The target names that folder state, or a later
/// one with the same key.
fn assert_targets_match(
    targets: ContentKeyTargetsWire<'_>,
    current: ManifestBundleWire<'_>,
    opened: &VerifiedFolderEntriesRef<'_>,
    links: &StringMap<&str>,
    entries: &VerifiedFolderEntriesRef<'_>,
) -> Result<(), SyncError> {
    let mut by_folder = StringMap::new();
    for target in targets.targets() {
        let folder = target.container_id()?;
        if by_folder.insert(folder.to_owned(), target).is_some() {
            return Err(refusal(
                KeyingVerificationCode::DuplicateEntry,
                "repeats a container target",
            ));
        }
    }
    assert_linked_folders(
        current,
        by_folder.len(),
        &|id| by_folder.contains_key(id),
        "targets do not match its link set",
    )?;
    for (folder, target) in by_folder {
        let mismatch = |what: &str| {
            refusal(
                KeyingVerificationCode::ObjectMismatch,
                format!("target for container {folder} {what}"),
            )
        };
        let linked_at = || entries.get(links.get(&folder).copied()?);
        let signed = opened
            .get(&folder)
            .or_else(linked_at)
            .ok_or_else(|| mismatch("is for a container with no signed state"))?;
        let key = signed.state_str("containerKeyEpochId")?;
        if target.key_epoch_id()? != key {
            return Err(mismatch("has another key than its signed manifest"));
        }
        let hash = target.manifest_hash()?;
        let served = entries.get(hash).ok_or_else(|| {
            refusal(
                KeyingVerificationCode::MissingDependency,
                format!("target for container {folder} cites an unverified manifest"),
            )
        })?;
        if served.state_str("containerId")? != folder
            || served.state_str("containerKeyEpochId")? != key
        {
            return Err(mismatch("does not match its signed manifest"));
        }
        if !descends_from(
            CitedContainerEntriesRef::from_verified(entries.as_raw_map()),
            CitedContainerEntryRef::from_verified(served.as_raw()),
            CitedContainerEntryRef::from_verified(signed.as_raw()),
        ) {
            return Err(refusal(
                KeyingVerificationCode::Rollback,
                format!("target for container {folder} does not descend from its signed manifest"),
            ));
        }
    }
    Ok(())
}
