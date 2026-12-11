//! Cryptographic verification of `DocumentWriterProjection` (`documentManifest`,
//! `authorizingContainerPaths`, `linkedContainerPublicPaths`, and signed
//! `contentKeyBundle`) against trusted `WriterKeyIdentity` ML-DSA-87 keys.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::Value;

use super::super::SyncError;
use super::super::document_sync_types::WriterKeyIdentity;
use super::super::projections_verify::verify_signed_document_content_key_bundle;
use super::ack_verify::req_str;
use super::author::{GroupPrincipalPolicyRef, derive_document_link_set_manifest_from_state};
use super::projection_replay::VerificationMemo;
use super::projection_verify::{
    MAX_HISTORY_CHAIN_STEPS, collect_history_by_hash, resolve_signer_pk,
    verify_container_manifest_path, verify_container_writer_projection_with_memo,
    verify_signed_access_bundle_event,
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
    signer_public_keys: &BTreeMap<WriterKeyIdentity, Vec<u8>>,
    group_policies: &BTreeMap<String, GroupPrincipalPolicyRef>,
) -> Result<(), SyncError> {
    let document_id = req_str(doc_projection, "documentId", "document projection")?;
    let doc_manifest = doc_projection.get("documentManifest").ok_or_else(|| {
        SyncError::Protocol("document projection missing documentManifest".to_owned())
    })?;
    let doc_history = doc_projection
        .get("documentManifestHistory")
        .and_then(Value::as_array)
        .map_or(&[][..], Vec::as_slice);
    let doc_org_id = verify_document_manifest_chain(
        doc_manifest,
        document_id,
        &collect_history_by_hash(doc_history),
        signer_public_keys,
    )?;
    if let Some(kek_targets) = doc_projection
        .get("documentKekTargets")
        .filter(|v| !v.is_null())
    {
        let verified_mh = req_str(doc_manifest, "manifestHash", "documentManifest")?;
        let cited_mh = req_str(kek_targets, "linkSetManifestHash", "documentKekTargets")?;
        if cited_mh != verified_mh {
            return Err(SyncError::Crypto(
                "documentKekTargets linkSetManifestHash disagrees with verified documentManifest"
                    .to_owned(),
            ));
        }
    }

    let mut memo = VerificationMemo::new();
    let (seen_containers, cited_hashes, history_by_hash) = verify_authorizing_paths(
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
        &history_by_hash,
        signer_public_keys,
        group_policies,
        &mut memo,
    )?;
    verify_document_content_key_bundle_in_projection(
        doc_projection,
        document_id,
        &doc_org_id,
        signer_public_keys,
    )
}

#[allow(clippy::type_complexity)]
fn verify_authorizing_paths<'a>(
    doc_projection: &'a Value,
    doc_org_id: &str,
    signer_public_keys: &BTreeMap<WriterKeyIdentity, Vec<u8>>,
    group_policies: &BTreeMap<String, GroupPrincipalPolicyRef>,
    memo: &mut VerificationMemo,
) -> Result<
    (
        BTreeSet<String>,
        BTreeMap<String, String>,
        BTreeMap<String, &'a Value>,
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
            SyncError::Protocol("document projection missing authorizingContainerPaths".to_owned())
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
            .ok_or_else(|| SyncError::Protocol("authorizing path missing path".to_owned()))?;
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
            return Err(SyncError::Crypto(
                "authorizing container path organization disagrees with document".to_owned(),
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
fn verify_public_paths<'a>(
    doc_projection: &'a Value,
    doc_org_id: &str,
    mut seen_containers: BTreeSet<String>,
    mut cited_hashes: BTreeMap<String, String>,
    history_by_hash: &BTreeMap<String, &'a Value>,
    signer_public_keys: &BTreeMap<WriterKeyIdentity, Vec<u8>>,
    group_policies: &BTreeMap<String, GroupPrincipalPolicyRef>,
    memo: &mut VerificationMemo,
) -> Result<(), SyncError> {
    let Some(public_paths) = doc_projection
        .get("linkedContainerPublicPaths")
        .and_then(Value::as_array)
    else {
        return Ok(());
    };
    let mut bundles_by_hash = history_by_hash.clone();
    for entry in public_paths {
        if let Some(path) = entry.get("path").and_then(Value::as_array) {
            for b in path {
                if let Some(mh) = b.get("manifestHash").and_then(Value::as_str) {
                    let _ = bundles_by_hash.insert(mh.to_owned(), b);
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
            &bundles_by_hash,
            signer_public_keys,
            group_policies,
            memo,
        )?;
    }
    Ok(())
}

fn verify_document_content_key_bundle_in_projection(
    doc_projection: &Value,
    document_id: &str,
    doc_org_id: &str,
    signer_public_keys: &BTreeMap<WriterKeyIdentity, Vec<u8>>,
) -> Result<(), SyncError> {
    let ckb = doc_projection.get("contentKeyBundle").ok_or_else(|| {
        SyncError::Protocol("document projection missing contentKeyBundle".to_owned())
    })?;
    if req_str(ckb, "documentId", "contentKeyBundle")? != document_id {
        return Err(SyncError::Crypto(
            "contentKeyBundle documentId disagrees with document projection".to_owned(),
        ));
    }
    let signed_bundle = ckb
        .get("signedBundle")
        .ok_or_else(|| SyncError::Protocol("contentKeyBundle missing signedBundle".to_owned()))?;
    let ckb_signer_pk = resolve_signer_pk(signed_bundle, signer_public_keys)?;
    let _ = verify_signed_document_content_key_bundle(ckb, ckb_signer_pk, doc_org_id, false)?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn verify_linked_container_public_path(
    entry: &Value,
    expected_org_id: &str,
    cited_hashes: &mut BTreeMap<String, String>,
    bundles_by_hash: &BTreeMap<String, &Value>,
    signer_public_keys: &BTreeMap<WriterKeyIdentity, Vec<u8>>,
    group_policies: &BTreeMap<String, GroupPrincipalPolicyRef>,
    memo: &mut VerificationMemo,
) -> Result<(), SyncError> {
    let cid = req_str(entry, "containerId", "linkedContainerPublicPaths entry")?;
    let claimed_key_epoch = entry
        .get("containerKeyEpoch")
        .and_then(Value::as_u64)
        .filter(|&e| e >= 1)
        .ok_or_else(|| {
            SyncError::Protocol(
                "linkedContainerPublicPaths entry missing positive containerKeyEpoch".to_owned(),
            )
        })?;
    let path = entry
        .get("path")
        .and_then(Value::as_array)
        .filter(|a| !a.is_empty() && a.len() <= MAX_CONTAINER_PATH_LENGTH)
        .ok_or_else(|| {
            SyncError::Protocol("linkedContainerPublicPaths entry missing valid path".to_owned())
        })?;
    let verified_path = verify_container_manifest_path(
        path,
        bundles_by_hash,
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
        .ok_or_else(|| SyncError::Protocol("empty verified public path".to_owned()))?;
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

fn verify_document_manifest_chain(
    bundle: &Value,
    expected_document_id: &str,
    history_by_hash: &BTreeMap<String, &Value>,
    signer_public_keys: &BTreeMap<WriterKeyIdentity, Vec<u8>>,
) -> Result<String, SyncError> {
    let (org_id, _links) = verify_document_manifest_step(
        bundle,
        expected_document_id,
        history_by_hash,
        signer_public_keys,
        0,
    )?;
    Ok(org_id)
}

fn verify_document_manifest_step(
    bundle: &Value,
    expected_document_id: &str,
    history_by_hash: &BTreeMap<String, &Value>,
    signer_public_keys: &BTreeMap<WriterKeyIdentity, Vec<u8>>,
    depth: usize,
) -> Result<(String, BTreeSet<String>), SyncError> {
    if depth > MAX_HISTORY_CHAIN_STEPS {
        return Err(SyncError::Crypto(
            "document manifest history chain exceeded maximum depth".to_owned(),
        ));
    }
    let (raw_event, raw_body, raw_manifest, claimed_hash, state, event_hash) =
        verify_signed_access_bundle_event(bundle, "document", signer_public_keys)?;
    if req_str(raw_event, "objectKind", "document event")? != "document" {
        return Err(SyncError::Crypto(
            "document bundle event objectKind mismatch".to_owned(),
        ));
    }
    let doc_id = req_str(state, "documentId", "document state")?;
    let org_id = req_str(state, "organizationId", "document state")?;
    if doc_id != expected_document_id
        || req_str(raw_event, "objectId", "document event")? != expected_document_id
    {
        return Err(SyncError::Crypto(
            "document manifest documentId mismatch".to_owned(),
        ));
    }
    if req_str(state, "eventHash", "document state")? != event_hash {
        return Err(SyncError::Crypto(
            "document state eventHash disagrees with signed event".to_owned(),
        ));
    }
    let derived = derive_document_link_set_manifest_from_state(state)?;
    if derived.manifest_hash != claimed_hash || derived.manifest != *raw_manifest {
        return Err(SyncError::Crypto(
            "document manifestHash disagrees with derived state".to_owned(),
        ));
    }
    let state_links: BTreeSet<String> = state
        .get("linkedContainerIds")
        .and_then(Value::as_array)
        .ok_or_else(|| SyncError::Protocol("document state missing linkedContainerIds".to_owned()))?
        .iter()
        .filter_map(|v| v.as_str().map(str::to_owned))
        .collect();
    let event_type = req_str(raw_body, "eventType", "document body")?;
    match event_type {
        "document.create" => {
            let cid = req_str(raw_body, "containerId", "document.create body")?;
            let expected: BTreeSet<String> = [cid.to_owned()].into_iter().collect();
            if state_links != expected || state.get("epoch").and_then(Value::as_u64) != Some(1) {
                return Err(SyncError::Crypto(
                    "document.create state linkedContainerIds disagrees with signed body"
                        .to_owned(),
                ));
            }
        }
        "document.link" if state.get("previousManifestHash").is_none_or(Value::is_null) => {
            let cid = req_str(raw_body, "containerId", "document.link genesis body")?;
            let expected: BTreeSet<String> = [cid.to_owned()].into_iter().collect();
            if state_links != expected || state.get("epoch").and_then(Value::as_u64) != Some(1) {
                return Err(SyncError::Crypto(
                    "document.link genesis linkedContainerIds disagrees with signed body"
                        .to_owned(),
                ));
            }
        }
        "document.link" | "document.unlink" => {
            let prev_hash = req_str(state, "previousManifestHash", "document state")?;
            let prev_bundle = history_by_hash.get(prev_hash).copied().ok_or_else(|| {
                SyncError::Crypto(format!(
                    "{event_type} for {doc_id} missing verified predecessor {prev_hash}"
                ))
            })?;
            let (prev_org, mut expected) = verify_document_manifest_step(
                prev_bundle,
                expected_document_id,
                history_by_hash,
                signer_public_keys,
                depth + 1,
            )?;
            if prev_org != org_id {
                return Err(SyncError::Crypto(
                    "document history organization mismatch".to_owned(),
                ));
            }
            let cid = req_str(raw_body, "containerId", "document link body")?;
            if event_type == "document.link" {
                let _ = expected.insert(cid.to_owned());
            } else {
                let _ = expected.remove(cid);
            }
            if state_links != expected {
                return Err(SyncError::Crypto(format!(
                    "{event_type} linkedContainerIds disagrees with verified predecessor chain"
                )));
            }
        }
        other => {
            return Err(SyncError::Crypto(format!(
                "unsupported document eventType {other}"
            )));
        }
    }
    Ok((org_id.to_owned(), state_links))
}
