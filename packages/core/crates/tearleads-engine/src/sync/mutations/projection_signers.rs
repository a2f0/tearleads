//! Whose signatures a served projection rests on.
//!
//! The server can send states along that nothing refers to, and it can have signed them
//! itself. Whoever signed those does not count.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::Value;
use tearleads_core::canonical::{StringMap, collect_btree_set};

use super::super::SyncError;
use super::ack_verify::req_str;
use super::projection_replay::VerificationMemo;
use super::projection_verify_doc_key::{cited_folder_hashes, hash_list};

/// The signers of a folder's projection. Only what its path refers to is verified, so
/// everything in `memo` counts.
pub(super) fn container_signers(memo: &VerificationMemo) -> BTreeSet<String> {
    collect_btree_set(memo.iter().map(|(_, node)| node.signer_user_id.clone()))
}

/// The signers of the verified `documents`, the states of one document, of its
/// `key_bundle`, and of the folders in `memo` that these refer to.
pub(super) fn document_signers(
    documents: &StringMap<&Value>,
    key_bundle: &Value,
    memo: &VerificationMemo,
) -> Result<BTreeSet<String>, SyncError> {
    let mut cited = cited_folder_hashes(key_bundle)?;
    let mut signers = BTreeSet::new();
    for (_, document) in documents {
        if let Some(event) = document.pointer("/event/event") {
            let _ = signers.insert(req_str(event, "signerUserId", "document event")?.to_owned());
            cited.extend(hash_list(event, "dependencyManifestHashes")?);
        }
        let folder = document.pointer("/event/body/containerManifestHash");
        cited.extend(folder.and_then(Value::as_str));
    }
    if let Some(signed) = key_bundle.get("signedBundle") {
        let _ = signers.insert(req_str(signed, "signerUserId", "signedBundle")?.to_owned());
    }
    signers.extend(signers_of_cited(cited, memo));
    Ok(signers)
}

/// The signers of the folder states in `memo` that `cited` names, of those that such a state
/// refers to, and of those that came after it.
fn signers_of_cited(cited: Vec<&str>, memo: &VerificationMemo) -> BTreeSet<String> {
    let mut later: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
    for (_, node) in memo {
        if let Some(previous) = node.previous_manifest_hash.as_deref() {
            later.entry(previous).or_default().push(&node.manifest_hash);
        }
    }
    let (mut open, mut seen, mut signers) = (cited, BTreeSet::new(), BTreeSet::new());
    while let Some(hash) = open.pop() {
        let Some(node) = memo.get(hash).filter(|_| seen.insert(hash)) else {
            continue;
        };
        let _ = signers.insert(node.signer_user_id.clone());
        open.extend(node.previous_manifest_hash.as_deref());
        open.extend(node.parent_manifest_hash.as_deref());
        open.extend(node.dependency_manifest_hashes.iter().map(String::as_str));
        open.extend(later.get(hash).into_iter().flatten().copied());
    }
    signers
}
