//! Verification of what happened to a document and to its folders since the states
//! that this device has verified, without the writer projection that a deleted
//! document no longer has.

use serde_json::Value;
use tearleads_core::canonical::StringMap;

use super::super::{SyncError, WriterKeyMap};
use super::ack_verify::req_str;
use super::author::GroupPrincipalPolicyRef;
use super::projection_replay::VerificationMemo;
use super::projection_verify::{collect_history_by_hash, verify_container_manifest_path};
use super::projection_verify_doc::verify_dependency_container_paths;
use super::projection_verify_doc_chain::verify_document_manifest_chain_with_core;

/// Verifies the signed history that a deleted document's proof carries.
///
/// `evidence` names its parts as a writer projection does. The heads of its `path`
/// are verified from the first state of each folder on. If it has a
/// `documentManifest`, that one is verified from the manifest `since` on, which this
/// device has verified before, or from the document's first one.
///
/// # Errors
/// Returns [`SyncError::MissingPurgeProof`] if a part is missing or does not fit,
/// or another [`SyncError`] if a change is not signed by somebody who was allowed to
/// make it.
pub(in crate::sync) fn verify_purge_history(
    evidence: &Value,
    since: Option<&str>,
    signer_public_keys: &WriterKeyMap,
    group_policies: &StringMap<GroupPrincipalPolicyRef>,
) -> Result<(), SyncError> {
    let bundles = |field| {
        let bundles = evidence.get(field).and_then(Value::as_array);
        bundles.map_or(&[][..], Vec::as_slice)
    };
    let path = bundles("path");
    let mut memo = VerificationMemo::new();
    let mut folders = collect_history_by_hash(bundles("documentContainerManifestHistory"));
    folders.extend(collect_history_by_hash(path));
    let verified = verify_container_manifest_path(
        path,
        &folders,
        true,
        signer_public_keys,
        group_policies,
        &mut memo,
    )
    .and_then(|_| {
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
        verify_document_manifest_chain_with_core(
            head,
            req_str(state, "documentId", "documentManifest state")?,
            req_str(state, "organizationId", "documentManifest state")?,
            bundles("documentManifestHistory"),
            &folders,
            signer_public_keys,
            group_policies,
            &mut memo,
            since,
        )
        .map(drop)
    });
    verified.map_err(|err| match err {
        SyncError::Crypto(_) => SyncError::MissingPurgeProof,
        err => err,
    })
}
