//! Cryptographic verification of `DocumentWriterProjection` (`documentManifest`,
//! `authorizingContainerPaths`, `linkedContainerPublicPaths`, and signed
//! `contentKeyBundle`) against trusted `WriterKeyIdentity` ML-DSA-87 keys.

use tearleads_core::canonical::{StringMap, StringSet};

use super::super::SyncError;
use super::super::cited_paths::{
    CitedContainerBundlesWireRef, collect_container_event_dependencies,
};
use super::super::ids::{ManifestHash, OrganizationId};
use super::super::proj::projections_bundle_parse::parse_document_content_key_bundle_wire;
use super::super::projections_verify::verify_content_key_bundle_signature;
use super::author::GroupPrincipalPolicyRef;
use super::projection_replay::{VerificationMemo, path_entry_json};
use super::projection_verify::parse::doc_parse::{
    OwnedVerifiedDocumentMap, PublicPathEntryWire, bundle_document_id, require_signed_bundle,
};
use super::projection_verify::parse::{
    BundleMapWire, ContainerProjectionWire, DocumentProjectionWire, ManifestBundleWire,
    ProjectionVerifyTrust,
};
use super::projection_verify::{
    resolve_signer_pk, verify_container_manifest_path, verify_container_writer_projection_with_memo,
};
use super::projection_verify_doc_chain::{
    DocumentChainVerifyInput, assert_document_head_matches_targets,
    assert_folders_follow_document_history, assert_served_folders_are_linked,
    ensure_cited_containers_verified, verify_document_manifest_chain_with_core,
};
use super::projection_verify_doc_key::{
    KeyBundleEvidence, cited_folder_hashes, current_document, opening_document,
    verify_content_key_bundle_authority,
};
use crate::sync::steps::doc::step_doc_parse::ContentKeyBundleWire;
use crate::sync::transport::fields_parse::req_str;

struct VerifiedAuthorizingPaths<'a> {
    seen_containers: StringSet,
    cited_hashes: StringMap<String>,
    history_by_hash: BundleMapWire<'a>,
}

/// Cryptographically verifies a `DocumentWriterProjection` (`documentManifest`,
/// `authorizingContainerPaths`, `linkedContainerPublicPaths`, and signed
/// `contentKeyBundle`) against `signer_public_keys`.
///
/// # Errors
/// Returns [`SyncError`] if any manifest signature, linked-container public key,
/// duplicate public-path container, organization boundary, or `contentKeyBundle`
/// signature fails verification.
pub fn verify_document_writer_projection(
    doc_projection: DocumentProjectionWire<'_>,
    signer_public_keys: &super::super::WriterKeyMap,
    group_policies: &StringMap<GroupPrincipalPolicyRef>,
) -> Result<(), SyncError> {
    let trust = ProjectionVerifyTrust {
        signer_public_keys,
        group_policies,
    };
    verify_document_writer_projection_with_memo(doc_projection, trust).map(drop)
}

pub(super) fn verify_document_writer_projection_with_memo(
    doc_projection: DocumentProjectionWire<'_>,
    trust: ProjectionVerifyTrust<'_>,
) -> Result<(StringSet, VerificationMemo), SyncError> {
    let header = doc_projection.parse_header()?;
    let mut memo = VerificationMemo::new();
    let auth = verify_authorizing_paths(doc_projection, header.doc_org_id, trust, &mut memo)?;
    let (served_folders, mut history_by_hash) =
        verify_public_paths(doc_projection, header.doc_org_id, auth, trust, &mut memo)?;
    verify_dependency_container_paths(doc_projection, &mut history_by_hash, trust, &mut memo)?;

    let (verified_doc_hashes, cited_folders) = verify_document_manifest_chain_with_core(
        &DocumentChainVerifyInput {
            head_bundle: header.doc_manifest,
            expected_document_id: header.document_id,
            expected_org_id: header.doc_org_id,
            doc_history: header.doc_history,
            since: None,
        },
        &history_by_hash,
        trust,
        &mut memo,
    )?;
    assert_served_folders_are_linked(doc_projection, header.doc_manifest)?;
    assert_document_head_matches_targets(doc_projection, header.doc_manifest)?;
    let documents = OwnedVerifiedDocumentMap::from_verified(StringMap::from_pairs(
        std::iter::once(header.doc_manifest.as_raw())
            .chain(header.doc_history.as_slice())
            .filter_map(|manifest| {
                Some((
                    ManifestBundleWire::from_wire(manifest).manifest_hash()?,
                    manifest,
                ))
            })
            .filter(|(hash, _)| verified_doc_hashes.contains(hash))
            .map(|(hash, manifest)| (hash.to_owned(), manifest)),
    ));
    let bundle = doc_projection.require_content_key_bundle()?;
    verify_key_bundle_signature(
        bundle,
        header.document_id,
        header.doc_org_id,
        &documents,
        trust.signer_public_keys,
    )?;
    let bundle_cited = cited_folder_hashes(bundle)?;
    let bundle_floors: Vec<String> = bundle_cited.iter().map(|&h| h.to_owned()).collect();
    ensure_cited_containers_verified(
        "document content-key bundle",
        &bundle_cited,
        &history_by_hash,
        trust,
        &mut memo,
    )?;
    let evidence = KeyBundleEvidence {
        documents,
        folders: memo
            .iter()
            .map(|(hash, node)| (hash.clone(), path_entry_json(node)))
            .collect(),
        citations: collect_container_event_dependencies(CitedContainerBundlesWireRef::from_wire(
            history_by_hash.as_raw_map(),
        )),
        organization_id: header.doc_org_id,
    };
    verify_content_key_bundle_authority(bundle, &evidence, trust.group_policies)?;
    assert_folders_follow_document_history(
        &served_folders,
        &cited_folders,
        &bundle_floors,
        &evidence.folders,
    )?;
    Ok((verified_doc_hashes, memo))
}

#[inline(never)]
fn verify_authorizing_paths<'a>(
    doc_projection: DocumentProjectionWire<'a>,
    doc_org_id: &str,
    trust: ProjectionVerifyTrust<'_>,
    memo: &mut VerificationMemo,
) -> Result<VerifiedAuthorizingPaths<'a>, SyncError> {
    let extra_ctr_history = doc_projection.extra_container_history();
    let mut history_by_hash = extra_ctr_history.collect_by_hash();
    let auth_paths = doc_projection.require_authorizing_paths()?;
    let mut seen_containers = StringSet::new();
    let mut cited_hashes: StringMap<String> = StringMap::new();
    for raw_auth in auth_paths.as_slice() {
        let auth = ContainerProjectionWire::from_wire(raw_auth);
        verify_container_writer_projection_with_memo(auth, extra_ctr_history, trust, memo)?;
        let path_slice = auth
            .require_valid_path()
            .map_err(|_| SyncError::protocol("authorizing path missing path"))?;
        for raw_node in path_slice.as_slice() {
            let node = ManifestBundleWire::from_wire(raw_node);
            if let Some(mh) = node.manifest_hash() {
                let _ = history_by_hash.insert(mh.to_owned(), node);
            }
            if let Some((cid, mh)) = node.container_id_and_hash() {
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
        let (leaf_org, leaf_cid) = path_slice
            .last()
            .map_or((None, None), ManifestBundleWire::state_org_and_container_id);
        if leaf_org != Some(doc_org_id) {
            return Err(SyncError::crypto(
                "authorizing container path organization disagrees with document",
            ));
        }
        if let Some(cid) = leaf_cid {
            let _ = seen_containers.insert(cid.to_owned());
        }
        auth.index_bundles_into(&mut history_by_hash);
    }
    Ok(VerifiedAuthorizingPaths {
        seen_containers,
        cited_hashes,
        history_by_hash,
    })
}

#[inline(never)]
fn verify_public_paths<'a>(
    doc_projection: DocumentProjectionWire<'a>,
    doc_org_id: &str,
    mut auth: VerifiedAuthorizingPaths<'a>,
    trust: ProjectionVerifyTrust<'_>,
    memo: &mut VerificationMemo,
) -> Result<(StringMap<String>, BundleMapWire<'a>), SyncError> {
    let Some(public_paths) = doc_projection.linked_public_paths() else {
        return Ok((auth.cited_hashes, auth.history_by_hash));
    };
    public_paths.index_paths_into(&mut auth.history_by_hash);
    for raw_entry in public_paths.as_slice() {
        let entry = PublicPathEntryWire::from_wire(raw_entry);
        verify_linked_container_public_path(
            entry,
            doc_org_id,
            &mut auth.seen_containers,
            &mut auth.cited_hashes,
            &auth.history_by_hash,
            trust,
            memo,
        )?;
    }
    Ok((auth.cited_hashes, auth.history_by_hash))
}

#[inline(never)]
pub(super) fn verify_dependency_container_paths<'a>(
    doc_projection: DocumentProjectionWire<'a>,
    history_by_hash: &mut BundleMapWire<'a>,
    trust: ProjectionVerifyTrust<'_>,
    memo: &mut VerificationMemo,
) -> Result<(), SyncError> {
    let Some(dep_paths) = doc_projection.dependency_container_paths() else {
        return Ok(());
    };
    dep_paths.index_paths_into(history_by_hash);
    for path_val in dep_paths.as_slice() {
        let path =
            super::projection_verify::parse::doc_parse::DependencyPathsWire::parse_entry(path_val)?;
        if !path.is_empty() {
            // Historical `documentManifestContainerPaths` entries are creation-pin
            // evidence bundles (`servedAsCurrent: false` in the TS verifier); current
            // ancestor descent is enforced on `authorizingContainerPaths` and
            // `linkedContainerPublicPaths`.
            let _ = verify_container_manifest_path(path, history_by_hash, false, trust, memo)?;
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
    bundle: ContentKeyBundleWire<'_>,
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
    bundle: ContentKeyBundleWire<'_>,
    document_id: &str,
    organization_id: &str,
    documents: &OwnedVerifiedDocumentMap<'_>,
    signer_public_keys: &super::super::WriterKeyMap,
) -> Result<(), SyncError> {
    if bundle_document_id(bundle)? != document_id {
        return Err(SyncError::Keying(
            tearleads_core::keying::KeyingRefusal::verification(
                tearleads_core::keying::KeyingVerificationCode::ObjectMismatch,
                "contentKeyBundle documentId disagrees with document projection",
            ),
        ));
    }
    let signed = require_signed_bundle(bundle)?;
    let _ = current_document(bundle, documents)?;
    let _ = opening_document(signed, documents)?;
    let bundle_wire = parse_document_content_key_bundle_wire(bundle.as_raw())?;
    let _ = verify_content_key_bundle_signature(
        &bundle_wire,
        resolve_signer_pk(signed, signer_public_keys)?,
        OrganizationId::new(organization_id),
        Some(ManifestHash::new(signed.link_set_manifest_hash()?)),
        false,
    )?;
    Ok(())
}

#[inline(never)]
pub(super) fn verify_linked_container_public_path(
    entry: PublicPathEntryWire<'_>,
    expected_org_id: &str,
    seen_containers: &mut StringSet,
    cited_hashes: &mut StringMap<String>,
    bundles_by_hash: &BundleMapWire<'_>,
    trust: ProjectionVerifyTrust<'_>,
    memo: &mut VerificationMemo,
) -> Result<(), SyncError> {
    let cid = entry.require_container_id()?;
    if !seen_containers.insert(cid.to_owned()) {
        return Err(SyncError::Crypto(format!(
            "linkedContainerPublicPaths duplicates container {cid}"
        )));
    }
    let (path, claimed_key_epoch) = entry.parse_path_and_epoch()?;
    let verified_path = verify_container_manifest_path(path, bundles_by_hash, true, trust, memo)?;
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
            "linkedContainerPublicPaths containerKeyEpoch {} disagrees with verified leaf epoch {} for {cid}",
            claimed_key_epoch, leaf.key_epoch
        )));
    }
    let _ = req_str(&leaf.state, "containerKeyEpochId", "public path leaf")?;
    let _ = req_str(&leaf.state, "containerKeyPublicKey", "public path leaf")?;
    Ok(())
}
