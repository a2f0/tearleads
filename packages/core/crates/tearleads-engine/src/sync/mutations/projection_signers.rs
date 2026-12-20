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

/// The signers of the verified `documents`, the states of the document in `projection`, of
/// its `key_bundle`, and of the folders in `memo` that these rest on.
///
/// Each of them had the right to sign. Whether the server made somebody up who has the
/// rights of a real person is not checked here.
pub(super) fn document_signers(
    projection: &Value,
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
    signers.extend(signers_of_cited(cited, current_folders(projection), memo));
    Ok(signers)
}

/// The present state of each folder that the server sent with a document. The document's
/// older folders are only there as evidence: nothing compares those with the state that this
/// device has verified.
fn current_folders(projection: &Value) -> impl Iterator<Item = &str> {
    ["authorizingContainerPaths", "linkedContainerPublicPaths"]
        .into_iter()
        .flat_map(|field| list_in(projection, field))
        .flat_map(|folder| list_in(folder, "path"))
        .filter_map(|state| state.get("manifestHash")?.as_str())
}

/// The list in `field` of `value`, which is empty if there is none.
pub(in crate::sync) fn list_in<'v>(value: &'v Value, field: &str) -> &'v [Value] {
    let list = value.get(field).and_then(Value::as_array);
    list.map_or(&[][..], Vec::as_slice)
}

/// The signers of the folder states in `memo` that `cited` names, of those that such a state
/// refers to, and of those that came after it on the way to a state in `current`.
fn signers_of_cited<'m>(
    cited: Vec<&'m str>,
    current: impl Iterator<Item = &'m str>,
    memo: &'m VerificationMemo,
) -> BTreeSet<String> {
    let mut later: BTreeMap<&str, BTreeSet<&str>> = BTreeMap::new();
    for head in current {
        let mut at = memo.get(head);
        while let Some(node) = at {
            let previous = node.previous_manifest_hash.as_deref();
            at = previous
                .filter(|hash| later.entry(*hash).or_default().insert(&node.manifest_hash))
                .and_then(|hash| memo.get(hash));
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
