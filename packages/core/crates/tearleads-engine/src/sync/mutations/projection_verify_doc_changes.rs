//! Verification of what happened to a document and to its folders since the states
//! that this device has verified, without the writer projection that a deleted
//! document no longer has.

use std::collections::BTreeMap;

use serde_json::Value;
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::{KeyingRefusal, KeyingRefusalKind, KeyingVerificationCode};

use super::super::{SyncError, WriterKeyMap};
use super::ack_verify::req_str;
use super::author::GroupPrincipalPolicyRef;
use super::projection_replay::{VerificationMemo, path_entry_json};
use super::projection_verify::{is_missing_projection_signer, verify_container_manifest_path};
use super::projection_verify_doc::verify_dependency_container_paths;
use super::projection_verify_doc_chain::{
    assert_folders_follow_document_history, verify_document_manifest_chain_with_core,
};

/// Verifies the signed history that a deleted document's proof carries.
///
/// `evidence` names its parts as a writer projection does. The heads of its `path`
/// are verified from the first state of each folder on. `extra_folder_history`
/// supplies already-verified predecessor bundles (for example from a later folder
/// read) without overriding bundles served in `evidence`. If `evidence` has a
/// `documentManifest`, that one is verified from the manifest `since` on, which this
/// device has verified before, or from the document's first one, and `path` must
/// descend from every container head cited in that document history.
///
/// # Errors
/// Returns [`SyncError::MissingPurgeProof`] if a bundle, predecessor, or signer key
/// is missing, [`SyncError::Keying`] if a change is tampered with, rolled back, or
/// unauthorized, or another [`SyncError`] if malformed.
pub(in crate::sync) fn verify_purge_history(
    evidence: &Value,
    since: Option<&str>,
    extra_folder_history: &[&Value],
    signer_public_keys: &WriterKeyMap,
    group_policies: &StringMap<GroupPrincipalPolicyRef>,
) -> Result<(), SyncError> {
    let bundles = |field| {
        let bundles = evidence.get(field).and_then(Value::as_array);
        bundles.map_or(&[][..], Vec::as_slice)
    };
    let path = bundles("path");
    let mut memo = VerificationMemo::new();
    let mut folders = StringMap::new();
    for &bundle in extra_folder_history {
        if let Some(mh) = bundle.get("manifestHash").and_then(Value::as_str) {
            let _ = folders.insert(mh.to_owned(), bundle);
        }
    }
    let proof_bundles = bundles("documentContainerManifestHistory")
        .iter()
        .chain(path.iter());
    let mut proof_folders: StringMap<&Value> = StringMap::new();
    for bundle in proof_bundles {
        if let Some(mh) = bundle.get("manifestHash").and_then(Value::as_str)
            && let Some(prev) = proof_folders.insert(mh.to_owned(), bundle)
            && prev != bundle
        {
            return Err(SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::HashMismatch,
                format!("conflicting container manifest bundle bytes for {mh}"),
            )));
        }
    }
    folders.extend(proof_folders);
    let verified = verify_container_manifest_path(
        path,
        &folders,
        true,
        signer_public_keys,
        group_policies,
        &mut memo,
    )
    .and_then(|verified_path| {
        let Some(head) = evidence.get("documentManifest") else {
            return Ok(());
        };
        let state = head
            .get("state")
            .ok_or_else(|| SyncError::protocol("documentManifest missing state"))?;
        verify_dependency_container_paths(
            evidence,
            &mut folders,
            signer_public_keys,
            group_policies,
            &mut memo,
        )?;
        let (_, cited_folders) = verify_document_manifest_chain_with_core(
            head,
            req_str(state, "documentId", "documentManifest state")?,
            req_str(state, "organizationId", "documentManifest state")?,
            bundles("documentManifestHistory"),
            &folders,
            signer_public_keys,
            group_policies,
            &mut memo,
            since,
        )?;
        let served_folders: BTreeMap<String, String> = verified_path
            .iter()
            .map(|node| (node.container_id.clone(), node.manifest_hash.clone()))
            .collect();
        let verified_folders: StringMap<Value> = memo
            .iter()
            .map(|(hash, node)| (hash.clone(), path_entry_json(node)))
            .collect();
        assert_folders_follow_document_history(
            &served_folders,
            &cited_folders,
            &[],
            &verified_folders,
        )
    });
    verified.map_err(|err| match err {
        err if is_missing_purge_evidence(&err) => SyncError::MissingPurgeProof,
        SyncError::Crypto(msg) => SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::HashMismatch,
            msg,
        )),
        err => err,
    })
}

fn is_missing_purge_evidence(err: &SyncError) -> bool {
    if is_missing_projection_signer(err) {
        return true;
    }
    if let SyncError::Keying(KeyingRefusal {
        kind: KeyingRefusalKind::Verification(KeyingVerificationCode::MissingDependency),
        message,
    }) = err
        && (message.contains(" cites unavailable container manifest ")
            || message.starts_with("missing container manifest ")
            || message.starts_with("document manifest history is missing predecessor "))
    {
        return true;
    }
    matches!(
        err,
        SyncError::Crypto(msg)
            if msg.starts_with("missing container manifest bundle for ")
                || msg.starts_with("document manifest history missing predecessor ")
                || msg.starts_with("missing verified ancestor manifest ")
                || msg.contains("missing verified predecessor ")
                || msg.ends_with("missing predecessor")
    )
}
