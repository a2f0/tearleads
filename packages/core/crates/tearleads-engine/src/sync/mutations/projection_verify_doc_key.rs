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
    container_path_entry_from_bundle, descends_from, index_all_verified_projection_manifests,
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
        let (documents, bundles) = index_all_verified_projection_manifests(projection);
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
}

/// The document manifest whose folders `signed` was made for.
pub(super) fn opening_document<'a>(
    signed: &Value,
    documents: &StringMap<&'a Value>,
) -> Result<&'a Value, SyncError> {
    let hash = req_str(signed, "linkSetManifestHash", "signedBundle")?;
    documents.get(hash).copied().ok_or_else(|| {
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
    bundle: &Value,
    documents: &StringMap<&'a Value>,
) -> Result<&'a Value, SyncError> {
    let hash = req_str(bundle, "linkSetManifestHash", "contentKeyBundle")?;
    documents.get(hash).copied().ok_or_else(|| {
        SyncError::crypto(
            "contentKeyBundle linkSetManifestHash is not in verified document manifest chain",
        )
    })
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
    let document = opening_document(signed, &evidence.documents)?;
    let current = current_document(bundle, &evidence.documents)?;
    let links = links_since(document, current, &evidence.documents)?;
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
    assert_targets_match(key_targets(bundle)?, current, &opened, &links, &entries)?;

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
    let author = req_str(signed, "signerUserId", "signedBundle")?;
    for path in &reconstruct_cited_container_paths(&authorizing, &entries, &access_floors)? {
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

pub(super) fn hash_list<'a>(signed: &'a Value, field: &str) -> Result<Vec<&'a str>, SyncError> {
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
    let linked = linked_folders(document)?;
    if linked.len() != opened.len() || !linked.iter().all(|id| opened.contains_key(id)) {
        return Err(refusal(
            KeyingVerificationCode::ObjectMismatch,
            "opening container manifests do not match the opening link set",
        ));
    }
    Ok(opened)
}

pub(super) fn linked_folders(document: &Value) -> Result<Vec<&str>, SyncError> {
    document
        .pointer("/state/linkedContainerIds")
        .and_then(Value::as_array)
        .and_then(|ids| ids.iter().map(Value::as_str).collect())
        .ok_or_else(|| SyncError::protocol("document manifest missing linkedContainerIds"))
}

/// The state of each folder that the document was linked to after `opening`, up
/// to `current`. Such a folder gets the key with no new signature on it. An
/// unlink takes a folder's readers away, so no key outlives one.
fn links_since<'a>(
    opening: &Value,
    current: &'a Value,
    documents: &StringMap<&'a Value>,
) -> Result<BTreeMap<&'a str, &'a str>, SyncError> {
    let opening = req_str(opening, "manifestHash", "document manifest")?;
    let mut links = BTreeMap::new();
    let mut at = current;
    while req_str(at, "manifestHash", "document manifest")? != opening {
        let body = at.pointer("/event/body").unwrap_or(&Value::Null);
        if req_str(body, "eventType", "document event")? != "document.link" {
            return Err(refusal(
                KeyingVerificationCode::ObjectMismatch,
                "carries its key over an unlink",
            ));
        }
        let folder = req_str(body, "containerId", "document event")?;
        let state = req_str(body, "containerManifestHash", "document event")?;
        let _ = links.entry(folder).or_insert(state);
        at = at
            .pointer("/event/event/previousManifestHash")
            .and_then(Value::as_str)
            .and_then(|previous| documents.get(previous).copied())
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
    targets: &[Value],
    current: &Value,
    opened: &StringMap<&Value>,
    links: &BTreeMap<&str, &str>,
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
    let linked = linked_folders(current)?;
    if linked.len() != by_folder.len() || !linked.iter().all(|id| by_folder.contains_key(id)) {
        return Err(refusal(
            KeyingVerificationCode::ObjectMismatch,
            "targets do not match its link set",
        ));
    }
    for (folder, target) in by_folder {
        let mismatch = |what: &str| {
            refusal(
                KeyingVerificationCode::ObjectMismatch,
                format!("target for container {folder} {what}"),
            )
        };
        let linked_at = || entries.get(links.get(folder)?).copied();
        let signed = opened
            .get(folder)
            .copied()
            .or_else(linked_at)
            .ok_or_else(|| mismatch("is for a container with no signed state"))?;
        let key = state_str(signed, "containerKeyEpochId")?;
        if req_str(target, "containerKeyEpochId", "contentKeyBundle target")? != key {
            return Err(mismatch("has another key than its signed manifest"));
        }
        let hash = req_str(target, "containerManifestHash", "contentKeyBundle target")?;
        let served = entries.get(hash).copied().ok_or_else(|| {
            refusal(
                KeyingVerificationCode::MissingDependency,
                format!("target for container {folder} cites an unverified manifest"),
            )
        })?;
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

fn state_str<'a>(entry: &'a Value, field: &str) -> Result<&'a str, SyncError> {
    entry
        .get("state")
        .ok_or_else(|| SyncError::protocol("verified container entry missing state"))
        .and_then(|state| req_str(state, field, "verified container state"))
}
