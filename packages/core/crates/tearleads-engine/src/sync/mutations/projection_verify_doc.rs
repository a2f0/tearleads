//! Cryptographic verification of `DocumentWriterProjection` (`documentManifest`,
//! `authorizingContainerPaths`, `linkedContainerPublicPaths`, and signed
//! `contentKeyBundle`) against trusted `WriterKeyIdentity` ML-DSA-87 keys.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::Value;
use tearleads_core::canonical::StringMap;

use super::super::SyncError;
use super::super::cited_paths::collect_container_event_dependencies;
use super::super::projections_verify::verify_content_key_bundle_signature;
use super::super::step_projection_checkpoints::linked_folder_paths;
use super::ack_verify::req_str;
use super::author::GroupPrincipalPolicyRef;
use super::projection_replay::{VerificationMemo, path_entry_json};
use super::projection_signers::document_signers;
use super::projection_verify::{
    collect_history_by_hash, resolve_signer_pk, verify_container_manifest_path,
    verify_container_writer_projection_with_memo,
};
use super::projection_verify_doc_chain::{
    assert_folders_follow_document_history, ensure_cited_containers_verified,
    verify_document_manifest_chain_with_core,
};
use super::projection_verify_doc_key::{
    KeyBundleEvidence, cited_folder_hashes, current_document, linked_folders, opening_document,
    verify_content_key_bundle_authority,
};
use super::wire_types::MAX_CONTAINER_PATH_LENGTH;

/// Cryptographically verifies a `DocumentWriterProjection` (`documentManifest`,
/// `authorizingContainerPaths`, `linkedContainerPublicPaths`, and signed
/// `contentKeyBundle`) against `signer_public_keys`.
///
/// # Errors
/// Returns [`SyncError`] if any manifest signature, linked-container public key,
/// duplicate public-path container, organization boundary, or `contentKeyBundle`
/// signature fails verification.
pub fn verify_document_writer_projection(
    doc_projection: &Value,
    signer_public_keys: &super::super::WriterKeyMap,
    group_policies: &tearleads_core::canonical::StringMap<GroupPrincipalPolicyRef>,
) -> Result<(), SyncError> {
    signers_of_document_projection(doc_projection, signer_public_keys, group_policies).map(drop)
}

/// Verifies `doc_projection` as [`verify_document_writer_projection`] does. Returns the IDs
/// of the users whose signatures the document rests on: the server can send folders along
/// that it does not refer to.
pub(in crate::sync) fn signers_of_document_projection(
    doc_projection: &Value,
    signer_public_keys: &super::super::WriterKeyMap,
    group_policies: &tearleads_core::canonical::StringMap<GroupPrincipalPolicyRef>,
) -> Result<BTreeSet<String>, SyncError> {
    let document_id = req_str(doc_projection, "documentId", "document projection")?;
    let doc_manifest = doc_projection
        .get("documentManifest")
        .ok_or_else(|| SyncError::protocol("document projection missing documentManifest"))?;
    let doc_history = doc_projection
        .get("documentManifestHistory")
        .and_then(Value::as_array)
        .map_or(&[][..], Vec::as_slice);
    let doc_org_id = doc_manifest
        .get("state")
        .and_then(|s| s.get("organizationId"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| SyncError::protocol("documentManifest missing state.organizationId"))?
        .to_owned();

    let mut memo = VerificationMemo::new();
    let (seen_containers, cited_hashes, mut history_by_hash) = verify_authorizing_paths(
        doc_projection,
        &doc_org_id,
        signer_public_keys,
        group_policies,
        &mut memo,
    )?;
    let served_folders = verify_public_paths(
        doc_projection,
        &doc_org_id,
        seen_containers,
        cited_hashes,
        &mut history_by_hash,
        signer_public_keys,
        group_policies,
        &mut memo,
    )?;
    verify_dependency_container_paths(
        doc_projection,
        &mut history_by_hash,
        signer_public_keys,
        group_policies,
        &mut memo,
    )?;

    let (verified_doc_hashes, cited_folders) = verify_document_manifest_chain_with_core(
        doc_manifest,
        document_id,
        &doc_org_id,
        doc_history,
        &history_by_hash,
        signer_public_keys,
        group_policies,
        &mut memo,
    )?;
    assert_served_folders_are_linked(doc_projection, doc_manifest)?;
    let verified_head_mh = req_str(doc_manifest, "manifestHash", "documentManifest")?;
    if let Some(kek_targets) = doc_projection
        .get("documentKekTargets")
        .filter(|v| !v.is_null())
    {
        let cited_mh = req_str(kek_targets, "linkSetManifestHash", "documentKekTargets")?;
        if cited_mh != verified_head_mh {
            return Err(SyncError::Crypto(
                "documentKekTargets linkSetManifestHash disagrees with verified documentManifest"
                    .to_owned(),
            ));
        }
    }
    let documents = StringMap::from_pairs(
        std::iter::once(doc_manifest)
            .chain(doc_history)
            .filter_map(|manifest| Some((manifest.get("manifestHash")?.as_str()?, manifest)))
            .filter(|(hash, _)| verified_doc_hashes.contains(*hash))
            .map(|(hash, manifest)| (hash.to_owned(), manifest)),
    );
    let bundle = doc_projection
        .get("contentKeyBundle")
        .ok_or_else(|| SyncError::protocol("document projection missing contentKeyBundle"))?;
    verify_key_bundle_signature(
        bundle,
        document_id,
        &doc_org_id,
        &documents,
        signer_public_keys,
    )?;
    ensure_cited_containers_verified(
        "document content-key bundle",
        cited_folder_hashes(bundle)?,
        &history_by_hash,
        signer_public_keys,
        group_policies,
        &mut memo,
    )?;
    let signers = document_signers(doc_projection, &documents, bundle, &memo)?;
    let evidence = KeyBundleEvidence {
        documents,
        folders: memo
            .iter()
            .map(|(hash, node)| (hash.clone(), path_entry_json(node)))
            .collect(),
        citations: collect_container_event_dependencies(&history_by_hash),
        organization_id: &doc_org_id,
    };
    assert_folders_follow_document_history(&served_folders, &cited_folders, &evidence.folders)?;
    verify_content_key_bundle_authority(bundle, &evidence, group_policies)?;
    Ok(signers)
}

#[allow(clippy::type_complexity)]
#[inline(never)]
fn verify_authorizing_paths<'a>(
    doc_projection: &'a Value,
    doc_org_id: &str,
    signer_public_keys: &super::super::WriterKeyMap,
    group_policies: &tearleads_core::canonical::StringMap<GroupPrincipalPolicyRef>,
    memo: &mut VerificationMemo,
) -> Result<
    (
        BTreeSet<String>,
        BTreeMap<String, String>,
        tearleads_core::canonical::StringMap<&'a Value>,
    ),
    SyncError,
> {
    let extra_ctr_history = doc_projection
        .get("documentContainerManifestHistory")
        .and_then(Value::as_array)
        .map_or(&[][..], Vec::as_slice);
    let mut history_by_hash = collect_history_by_hash(extra_ctr_history);
    let auth_paths = doc_projection
        .get("authorizingContainerPaths")
        .and_then(Value::as_array)
        .filter(|a| !a.is_empty())
        .ok_or_else(|| {
            SyncError::protocol("document projection missing authorizingContainerPaths")
        })?;
    let mut seen_containers = BTreeSet::new();
    let mut cited_hashes: BTreeMap<String, String> = BTreeMap::new();
    for auth in auth_paths {
        verify_container_writer_projection_with_memo(
            auth,
            extra_ctr_history,
            signer_public_keys,
            group_policies,
            memo,
        )?;
        let path_arr = auth
            .get("path")
            .and_then(Value::as_array)
            .ok_or_else(|| SyncError::protocol("authorizing path missing path"))?;
        for node in path_arr {
            if let Some(mh) = node.get("manifestHash").and_then(Value::as_str) {
                let _ = history_by_hash.insert(mh.to_owned(), node);
            }
            if let (Some(cid), Some(mh)) = (
                node.get("state")
                    .and_then(|s| s.get("containerId"))
                    .and_then(Value::as_str),
                node.get("manifestHash").and_then(Value::as_str),
            ) {
                if let Some(prev_mh) = cited_hashes.get(cid)
                    && prev_mh != mh
                {
                    return Err(SyncError::Crypto(format!(
                        "authorizing paths disagree on manifestHash for container {cid}"
                    )));
                }
                let _ = cited_hashes.insert(cid.to_owned(), mh.to_owned());
            }
        }
        let leaf_state = path_arr.last().and_then(|b| b.get("state"));
        if leaf_state
            .and_then(|s| s.get("organizationId"))
            .and_then(Value::as_str)
            != Some(doc_org_id)
        {
            return Err(SyncError::crypto(
                "authorizing container path organization disagrees with document",
            ));
        }
        if let Some(cid) = leaf_state
            .and_then(|s| s.get("containerId"))
            .and_then(Value::as_str)
        {
            let _ = seen_containers.insert(cid.to_owned());
        }
        if let Some(keks) = auth.get("containerKeks").and_then(Value::as_array) {
            for level in keks {
                if let Some(hist) = level
                    .get("containerManifestHistory")
                    .and_then(Value::as_array)
                {
                    for b in hist {
                        if let Some(mh) = b.get("manifestHash").and_then(Value::as_str) {
                            let _ = history_by_hash.insert(mh.to_owned(), b);
                        }
                    }
                }
            }
        }
    }
    Ok((seen_containers, cited_hashes, history_by_hash))
}

#[allow(clippy::too_many_arguments)]
#[inline(never)]
fn verify_public_paths<'a>(
    doc_projection: &'a Value,
    doc_org_id: &str,
    mut seen_containers: BTreeSet<String>,
    mut cited_hashes: BTreeMap<String, String>,
    history_by_hash: &mut tearleads_core::canonical::StringMap<&'a Value>,
    signer_public_keys: &super::super::WriterKeyMap,
    group_policies: &tearleads_core::canonical::StringMap<GroupPrincipalPolicyRef>,
    memo: &mut VerificationMemo,
) -> Result<BTreeMap<String, String>, SyncError> {
    let Some(public_paths) = doc_projection
        .get("linkedContainerPublicPaths")
        .and_then(Value::as_array)
    else {
        return Ok(cited_hashes);
    };
    for entry in public_paths {
        if let Some(path) = entry.get("path").and_then(Value::as_array) {
            for b in path {
                if let Some(mh) = b.get("manifestHash").and_then(Value::as_str) {
                    let _ = history_by_hash.insert(mh.to_owned(), b);
                }
            }
        }
    }
    for entry in public_paths {
        let cid = req_str(entry, "containerId", "linkedContainerPublicPaths entry")?;
        if !seen_containers.insert(cid.to_owned()) {
            return Err(SyncError::Crypto(format!(
                "linkedContainerPublicPaths duplicates container {cid}"
            )));
        }
        verify_linked_container_public_path(
            entry,
            doc_org_id,
            &mut cited_hashes,
            history_by_hash,
            signer_public_keys,
            group_policies,
            memo,
        )?;
    }
    Ok(cited_hashes)
}

/// Refuses a folder that the server adds to those of the verified `document`, in
/// either list. It would get no key, but its state would be recorded.
fn assert_served_folders_are_linked(
    doc_projection: &Value,
    document: &Value,
) -> Result<(), SyncError> {
    let linked = linked_folders(document)?;
    for folder in linked_folder_paths(doc_projection) {
        let path = folder.get("path").and_then(Value::as_array);
        let leaf = path.and_then(|path| path.last()?.pointer("/state/containerId")?.as_str());
        if !leaf.is_some_and(|id| linked.contains(&id)) {
            return Err(SyncError::crypto(
                "document projection names a container that the document is not linked to",
            ));
        }
    }
    Ok(())
}

#[inline(never)]
fn verify_dependency_container_paths<'a>(
    doc_projection: &'a Value,
    history_by_hash: &mut tearleads_core::canonical::StringMap<&'a Value>,
    signer_public_keys: &super::super::WriterKeyMap,
    group_policies: &tearleads_core::canonical::StringMap<GroupPrincipalPolicyRef>,
    memo: &mut VerificationMemo,
) -> Result<(), SyncError> {
    let Some(dep_paths) = doc_projection
        .get("documentManifestContainerPaths")
        .and_then(Value::as_array)
    else {
        return Ok(());
    };
    for path_val in dep_paths {
        if let Some(path) = path_val.as_array() {
            for b in path {
                if let Some(mh) = b.get("manifestHash").and_then(Value::as_str) {
                    let _ = history_by_hash.insert(mh.to_owned(), b);
                }
            }
        }
    }
    for path_val in dep_paths {
        let path = path_val.as_array().ok_or_else(|| {
            SyncError::protocol("documentManifestContainerPaths entry must be array")
        })?;
        if !path.is_empty() {
            // Historical `documentManifestContainerPaths` entries are creation-pin
            // evidence bundles (`servedAsCurrent: false` in the TS verifier); current
            // ancestor descent is enforced on `authorizingContainerPaths` and
            // `linkedContainerPublicPaths`.
            let _ = verify_container_manifest_path(
                path,
                history_by_hash,
                false,
                signer_public_keys,
                group_policies,
                memo,
            )?;
        }
    }
    Ok(())
}

/// Verifies a served content-key bundle of any epoch: its signature, its
/// signer's right to write to the document, and what its key is wrapped to.
///
/// # Errors
/// Returns [`SyncError`] if the bundle is not one that a writer of the document
/// made for the folders it cites.
pub(in crate::sync) fn verify_content_key_bundle(
    bundle: &Value,
    document_id: &str,
    evidence: &KeyBundleEvidence<'_>,
    signer_public_keys: &super::super::WriterKeyMap,
    group_policies: &StringMap<GroupPrincipalPolicyRef>,
) -> Result<(), SyncError> {
    verify_key_bundle_signature(
        bundle,
        document_id,
        evidence.organization_id,
        &evidence.documents,
        signer_public_keys,
    )?;
    verify_content_key_bundle_authority(bundle, evidence, group_policies)
}

#[inline(never)]
fn verify_key_bundle_signature(
    bundle: &Value,
    document_id: &str,
    organization_id: &str,
    documents: &StringMap<&Value>,
    signer_public_keys: &super::super::WriterKeyMap,
) -> Result<(), SyncError> {
    if req_str(bundle, "documentId", "contentKeyBundle")? != document_id {
        return Err(SyncError::crypto(
            "contentKeyBundle documentId disagrees with document projection",
        ));
    }
    let signed = bundle
        .get("signedBundle")
        .ok_or_else(|| SyncError::protocol("contentKeyBundle missing signedBundle"))?;
    let _ = current_document(bundle, documents)?;
    let _ = opening_document(signed, documents)?;
    let _ = verify_content_key_bundle_signature(
        bundle,
        resolve_signer_pk(signed, signer_public_keys)?,
        organization_id,
        Some(req_str(signed, "linkSetManifestHash", "signedBundle")?),
        false,
    )?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
#[inline(never)]
fn verify_linked_container_public_path(
    entry: &Value,
    expected_org_id: &str,
    cited_hashes: &mut BTreeMap<String, String>,
    bundles_by_hash: &tearleads_core::canonical::StringMap<&Value>,
    signer_public_keys: &super::super::WriterKeyMap,
    group_policies: &tearleads_core::canonical::StringMap<GroupPrincipalPolicyRef>,
    memo: &mut VerificationMemo,
) -> Result<(), SyncError> {
    let cid = req_str(entry, "containerId", "linkedContainerPublicPaths entry")?;
    let claimed_key_epoch = entry
        .get("containerKeyEpoch")
        .and_then(Value::as_u64)
        .filter(|&e| e >= 1)
        .ok_or_else(|| {
            SyncError::protocol(
                "linkedContainerPublicPaths entry missing positive containerKeyEpoch",
            )
        })?;
    let path = entry
        .get("path")
        .and_then(Value::as_array)
        .filter(|a| !a.is_empty() && a.len() <= MAX_CONTAINER_PATH_LENGTH)
        .ok_or_else(|| {
            SyncError::protocol("linkedContainerPublicPaths entry missing valid path")
        })?;
    let verified_path = verify_container_manifest_path(
        path,
        bundles_by_hash,
        true,
        signer_public_keys,
        group_policies,
        memo,
    )?;
    for node in &verified_path {
        if node.organization_id != expected_org_id {
            return Err(SyncError::Crypto(format!(
                "linkedContainerPublicPaths container {cid} organization disagrees with document"
            )));
        }
        if let Some(prev_mh) = cited_hashes.get(&node.container_id)
            && prev_mh != &node.manifest_hash
        {
            return Err(SyncError::Crypto(format!(
                "linkedContainerPublicPaths equivocates on shared container {}",
                node.container_id
            )));
        }
        let _ = cited_hashes.insert(node.container_id.clone(), node.manifest_hash.clone());
    }
    let leaf = verified_path
        .last()
        .ok_or_else(|| SyncError::protocol("empty verified public path"))?;
    if leaf.container_id != cid {
        return Err(SyncError::Crypto(format!(
            "linkedContainerPublicPaths leaf containerId disagrees with {cid}"
        )));
    }
    if claimed_key_epoch != u64::from(leaf.key_epoch) {
        return Err(SyncError::Crypto(format!(
            "linkedContainerPublicPaths containerKeyEpoch {claimed_key_epoch} disagrees with verified leaf epoch {} for {cid}",
            leaf.key_epoch
        )));
    }
    let _ = req_str(&leaf.state, "containerKeyEpochId", "public path leaf")?;
    let _ = req_str(&leaf.state, "containerKeyPublicKey", "public path leaf")?;
    Ok(())
}
