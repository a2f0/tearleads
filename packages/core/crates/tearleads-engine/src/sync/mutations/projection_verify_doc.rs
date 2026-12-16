//! Cryptographic verification of `DocumentWriterProjection` (`documentManifest`,
//! `authorizingContainerPaths`, `linkedContainerPublicPaths`, and signed
//! `contentKeyBundle`) against trusted `WriterKeyIdentity` ML-DSA-87 keys.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::Value;

use super::super::SyncError;
use super::super::projections_verify::verify_signed_document_content_key_bundle_with_opening;
use super::ack_verify::req_str;
use super::author::GroupPrincipalPolicyRef;
use super::projection_replay::VerificationMemo;
use super::projection_verify::{
    collect_history_by_hash, resolve_signer_pk, verify_container_manifest_path,
    verify_container_writer_projection_with_memo,
};
use super::projection_verify_doc_chain::verify_document_manifest_chain_with_core;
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
    verify_public_paths(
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

    let verified_doc_hashes = verify_document_manifest_chain_with_core(
        doc_manifest,
        document_id,
        &doc_org_id,
        doc_history,
        &history_by_hash,
        signer_public_keys,
        group_policies,
        &mut memo,
    )?;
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
    verify_document_content_key_bundle_in_projection(
        doc_projection,
        document_id,
        &doc_org_id,
        &verified_doc_hashes,
        signer_public_keys,
    )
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
) -> Result<(), SyncError> {
    let Some(public_paths) = doc_projection
        .get("linkedContainerPublicPaths")
        .and_then(Value::as_array)
    else {
        return Ok(());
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

#[inline(never)]
fn verify_document_content_key_bundle_in_projection(
    doc_projection: &Value,
    document_id: &str,
    doc_org_id: &str,
    verified_doc_manifest_hashes: &BTreeSet<String>,
    signer_public_keys: &super::super::WriterKeyMap,
) -> Result<(), SyncError> {
    let ckb = doc_projection
        .get("contentKeyBundle")
        .ok_or_else(|| SyncError::protocol("document projection missing contentKeyBundle"))?;
    if req_str(ckb, "documentId", "contentKeyBundle")? != document_id {
        return Err(SyncError::crypto(
            "contentKeyBundle documentId disagrees with document projection",
        ));
    }
    let ckb_mh = req_str(ckb, "linkSetManifestHash", "contentKeyBundle")?;
    if !verified_doc_manifest_hashes.contains(ckb_mh) {
        return Err(SyncError::Crypto(
            "contentKeyBundle linkSetManifestHash is not in verified document manifest chain"
                .to_owned(),
        ));
    }
    let signed_bundle = ckb
        .get("signedBundle")
        .ok_or_else(|| SyncError::protocol("contentKeyBundle missing signedBundle"))?;
    let opening_mh = req_str(signed_bundle, "linkSetManifestHash", "signedBundle")?;
    if !verified_doc_manifest_hashes.contains(opening_mh) {
        return Err(SyncError::Crypto(
            "contentKeyBundle signedBundle.linkSetManifestHash is not in verified document manifest chain"
                .to_owned(),
        ));
    }
    let ckb_signer_pk = resolve_signer_pk(signed_bundle, signer_public_keys)?;
    let _ = verify_signed_document_content_key_bundle_with_opening(
        ckb,
        ckb_signer_pk,
        doc_org_id,
        Some(opening_mh),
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
