//! Verification of what happened to a document and to its folders since the states
//! that this device has verified, without the writer projection that a deleted
//! document no longer has.

use serde_json::Value;
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::{KeyingRefusal, KeyingRefusalKind, KeyingVerificationCode};

use super::super::{SyncError, WriterKeyMap};
use super::author::GroupPrincipalPolicyRef;
use super::projection_replay::{VerificationMemo, path_entry_json};
use super::projection_verify::parse::doc_parse::{ExtraFolderHistoryWire, PurgeHistoryWire};
use super::projection_verify::parse::{BundleMapWire, ManifestBundleWire, ProjectionVerifyTrust};
use super::projection_verify::{is_missing_projection_signer, verify_container_manifest_path};
use super::projection_verify_doc::verify_dependency_container_paths;
use super::projection_verify_doc_chain::{
    DocumentChainVerifyInput, assert_folders_follow_document_history,
    verify_document_manifest_chain_with_core,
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
    evidence: PurgeHistoryWire<'_>,
    since: Option<&str>,
    extra_folder_history: ExtraFolderHistoryWire<'_>,
    signer_public_keys: &WriterKeyMap,
    group_policies: &StringMap<GroupPrincipalPolicyRef>,
) -> Result<(), SyncError> {
    let path = evidence.path_bundles();
    let mut memo = VerificationMemo::new();
    let mut folders = BundleMapWire::new();
    extra_folder_history.insert_all_into(&mut folders);
    let mut proof_folders = BundleMapWire::new();
    for raw_bundle in evidence
        .container_history_bundles()
        .as_slice()
        .iter()
        .chain(path.as_slice().iter())
    {
        let bundle = ManifestBundleWire::from_wire(raw_bundle);
        if let Some(mh) = bundle.manifest_hash()
            && let Some(prev) = proof_folders.insert(mh.to_owned(), bundle)
            && !prev.json_eq(bundle)
        {
            return Err(SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::HashMismatch,
                format!("conflicting container manifest bundle bytes for {mh}"),
            )));
        }
    }
    folders.extend(proof_folders);
    let trust = ProjectionVerifyTrust {
        signer_public_keys,
        group_policies,
    };
    let verified = verify_container_manifest_path(path, &folders, true, trust, &mut memo).and_then(
        |verified_path| {
            let Some(doc_head) = evidence.parse_document_head()? else {
                return Ok(());
            };
            verify_dependency_container_paths(
                evidence.as_document_projection(),
                &mut folders,
                trust,
                &mut memo,
            )?;
            let (_, cited_folders) = verify_document_manifest_chain_with_core(
                &DocumentChainVerifyInput {
                    head_bundle: doc_head.head,
                    expected_document_id: doc_head.document_id,
                    expected_org_id: doc_head.organization_id,
                    doc_history: doc_head.history,
                    since,
                },
                &folders,
                trust,
                &mut memo,
            )?;
            let served_folders: StringMap<String> = verified_path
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
        },
    );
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
        ..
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
