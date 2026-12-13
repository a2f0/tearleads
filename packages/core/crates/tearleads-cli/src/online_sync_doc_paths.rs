//! Document manifest chain ordering, cited container-path reconstruction, and
//! `AuthorizingPaths` evidence assembly for [`crate::online_sync_docs`].

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Value, json};
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::cited_paths::{
    pack_container_paths, reconstruct_cited_container_paths,
};
use tearleads_engine::sync::document_sync_wire::DocumentWriteAuthorizationEvidence;

use crate::error::CliError;
use crate::online_sync_keys::req_str;
use crate::online_sync_wire::manifest_ref_obj;

const MAX_DOC_HISTORY_CHAIN_STEPS: usize = 1024;

/// Verified container paths reconstructed from a document event's signed
/// `dependencyManifestHashes` and `body.containerManifestHash`.
pub(crate) struct ResolvedDocumentEventPaths {
    pub(crate) dependency_paths: Vec<Vec<Value>>,
    pub(crate) target_path: Value,
}

/// Orders `head` and `history` from genesis (`previousManifestHash: null`) to
/// `head`, refusing duplicate hashes, cycles, missing predecessors, or
/// unreferenced history bundles.
pub(crate) fn collect_document_chain_genesis_first<'a>(
    head: &'a Value,
    history: &'a [Value],
) -> Result<Vec<&'a Value>, CliError> {
    let head_hash = req_str(head, "manifestHash", "document manifest")?;
    let mut by_hash: BTreeMap<&str, &Value> = BTreeMap::new();
    for bundle in history {
        let mh = req_str(bundle, "manifestHash", "document manifest history")?;
        if mh == head_hash {
            return Err(SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::DuplicateEntry,
                "document manifest history repeats the current head",
            ))
            .into());
        }
        if by_hash.insert(mh, bundle).is_some() {
            return Err(SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::DuplicateEntry,
                "document manifest history contains duplicate manifestHash",
            ))
            .into());
        }
    }

    let mut chain = Vec::with_capacity(history.len() + 1);
    let mut seen: BTreeSet<&str> = BTreeSet::new();
    let mut current = head;
    loop {
        let mh = req_str(current, "manifestHash", "document manifest")?;
        if !seen.insert(mh) || chain.len() >= MAX_DOC_HISTORY_CHAIN_STEPS {
            return Err(SyncError::Crypto(
                "document manifest history chain cycle or depth limit exceeded".to_owned(),
            )
            .into());
        }
        chain.push(current);
        match current
            .pointer("/event/event/previousManifestHash")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            None => break,
            Some(prev_mh) => {
                current = by_hash.get(prev_mh).copied().ok_or_else(|| {
                    SyncError::Crypto(format!(
                        "document manifest history missing predecessor {prev_mh}"
                    ))
                })?;
            }
        }
    }
    if chain.len() != history.len() + 1 {
        return Err(SyncError::Crypto(
            "document manifest history contains unreferenced bundle".to_owned(),
        )
        .into());
    }
    chain.reverse();
    Ok(chain)
}

/// Reconstructs every container path cited by `bundle`'s signed
/// `dependencyManifestHashes` from the verified container manifest pool in
/// `verified_paths`, matching `projection_verify_doc_chain.rs` and
/// `documentDependencyPaths.ts`.
pub(crate) fn resolve_document_event_paths(
    bundle: &Value,
    verified_paths: &[Vec<Value>],
) -> Result<ResolvedDocumentEventPaths, CliError> {
    let entries_by_hash = index_verified_path_entries(verified_paths);
    let dep_hashes = read_event_dependency_hashes(bundle)?;
    let target_body = bundle
        .pointer("/event/body")
        .ok_or_else(|| SyncError::Protocol("document bundle missing event.body".to_owned()))?;
    let target_mh = req_str(target_body, "containerManifestHash", "document event body")?;

    let dependency_paths = reconstruct_cited_container_paths(&dep_hashes, &entries_by_hash)?;
    let target = dependency_paths
        .iter()
        .find(|path| {
            path.last()
                .and_then(|leaf| leaf.get("manifestHash"))
                .and_then(Value::as_str)
                == Some(target_mh)
        })
        .cloned()
        .ok_or_else(|| {
            SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::MissingDependency,
                "document event target containerManifestHash missing from dependency paths",
            ))
        })?;
    Ok(ResolvedDocumentEventPaths {
        dependency_paths,
        target_path: Value::Array(target),
    })
}

fn index_verified_path_entries(verified_paths: &[Vec<Value>]) -> BTreeMap<&str, &Value> {
    let mut entries = BTreeMap::new();
    for path in verified_paths {
        for entry in path {
            if let Some(mh) = entry.get("manifestHash").and_then(Value::as_str) {
                let _ = entries.insert(mh, entry);
            }
        }
    }
    entries
}

fn read_event_dependency_hashes(bundle: &Value) -> Result<Vec<&str>, CliError> {
    let arr = bundle
        .pointer("/event/event/dependencyManifestHashes")
        .and_then(Value::as_array)
        .ok_or_else(|| {
            SyncError::Protocol("document event missing dependencyManifestHashes".to_owned())
        })?;
    let mut out = Vec::with_capacity(arr.len());
    for entry in arr {
        let hash = entry.as_str().filter(|s| !s.is_empty()).ok_or_else(|| {
            SyncError::Protocol("document dependencyManifestHashes entry must be string".to_owned())
        })?;
        out.push(hash);
    }
    Ok(out)
}

/// Builds inline `AuthorizingPaths` JSON evidence for non-initial document
/// link-set events (`previousManifest != null`).
#[must_use]
pub(crate) fn build_authorizing_paths_evidence(
    dep_paths: &[Vec<Value>],
    principal_policies: Option<&Value>,
) -> Value {
    let (containers, chains, auth_paths) = pack_container_paths(dep_paths);
    json!({
        "containers": containers,
        "chains": chains,
        "authorizingContainerPaths": auth_paths,
        "principalPolicies": principal_policies.cloned().unwrap_or(Value::Null),
    })
}

/// Builds fallback/attachment [`DocumentWriteAuthorizationEvidence`] from verified paths.
#[must_use]
pub(crate) fn build_doc_auth_evidence(
    doc_manifest: &Value,
    doc_kek_targets: &Value,
    verified_paths: &[Vec<Value>],
    principal_policies: Option<Value>,
) -> DocumentWriteAuthorizationEvidence {
    let (containers, chains, auth_paths) = pack_container_paths(verified_paths);
    DocumentWriteAuthorizationEvidence {
        document_manifest: manifest_ref_obj(doc_manifest),
        document_kek_targets: doc_kek_targets.clone(),
        containers,
        chains,
        authorizing_container_paths: auth_paths,
        principal_policies,
        historical: false,
    }
}
