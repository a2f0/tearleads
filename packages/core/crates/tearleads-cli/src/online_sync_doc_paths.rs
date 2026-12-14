//! Thin CLI wrapper over [`tearleads_engine::sync::cited_paths`] for
//! [`crate::online_sync_docs`].

use serde_json::Value;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::cited_paths::{
    CitedPathFloors, collect_document_manifest_floor_hashes, pack_container_paths,
    reconstruct_cited_container_paths, select_target_container_path,
};
use tearleads_engine::sync::document_sync_wire::DocumentWriteAuthorizationEvidence;

use crate::error::CliError;
use crate::online_sync_keys::req_str;
use crate::online_sync_wire::manifest_ref_obj;

/// Verified container paths reconstructed from a document event's signed
/// `dependencyManifestHashes` and `body.containerManifestHash`.
pub(crate) struct ResolvedDocumentEventPaths {
    pub(crate) dependency_paths: Vec<Vec<Value>>,
    pub(crate) target_path: Value,
}

/// Reconstructs every container path cited by `bundle`'s signed
/// `dependencyManifestHashes` from the verified container manifest pool in
/// `verified_paths`, enforcing `floors` via [`reconstruct_cited_container_paths`].
pub(crate) fn resolve_document_event_paths(
    bundle: &Value,
    verified_paths: &[Vec<Value>],
    floors: &CitedPathFloors<'_>,
) -> Result<ResolvedDocumentEventPaths, CliError> {
    let mut entries_by_hash: tearleads_core::canonical::StringMap<&Value> =
        tearleads_core::canonical::StringMap::new();
    for path in verified_paths {
        for entry in path {
            if let Some(mh) = entry.get("manifestHash").and_then(Value::as_str) {
                let _ = entries_by_hash.insert(mh.to_owned(), entry);
            }
        }
    }
    let arr = bundle
        .pointer("/event/event/dependencyManifestHashes")
        .and_then(Value::as_array)
        .ok_or_else(|| {
            SyncError::Protocol("document event missing dependencyManifestHashes".to_owned())
        })?;
    let mut dep_hashes = Vec::with_capacity(arr.len());
    for entry in arr {
        let hash = entry.as_str().filter(|s| !s.is_empty()).ok_or_else(|| {
            SyncError::Protocol("document dependencyManifestHashes entry must be string".to_owned())
        })?;
        dep_hashes.push(hash);
    }
    let target_body = bundle
        .pointer("/event/body")
        .ok_or_else(|| SyncError::Protocol("document bundle missing event.body".to_owned()))?;
    let target_mh = req_str(target_body, "containerManifestHash", "document event body")?;

    let dependency_paths =
        reconstruct_cited_container_paths(&dep_hashes, &entries_by_hash, floors)?;
    let target = select_target_container_path(&dependency_paths, target_mh)?;
    Ok(ResolvedDocumentEventPaths {
        dependency_paths,
        target_path: Value::Array(target),
    })
}

/// Builds fallback/attachment [`DocumentWriteAuthorizationEvidence`] from verified paths.
pub(crate) fn build_doc_auth_evidence(
    doc_manifest: &Value,
    doc_manifest_history: &[Value],
    doc_kek_targets: &Value,
    verified_paths: &[Vec<Value>],
    container_event_dependencies: tearleads_core::canonical::StringMap<Vec<String>>,
    principal_policies: Option<Value>,
) -> Result<DocumentWriteAuthorizationEvidence, CliError> {
    let mut doc_by_hash: tearleads_core::canonical::StringMap<&Value> =
        tearleads_core::canonical::StringMap::new();
    if let Some(mh) = doc_manifest.get("manifestHash").and_then(Value::as_str) {
        let _ = doc_by_hash.insert(mh.to_owned(), doc_manifest);
    }
    for hist in doc_manifest_history {
        if let Some(mh) = hist.get("manifestHash").and_then(Value::as_str) {
            let _ = doc_by_hash.insert(mh.to_owned(), hist);
        }
    }
    let floor_manifest_hashes = collect_document_manifest_floor_hashes(doc_manifest, &doc_by_hash)?;
    let (containers, chains, auth_paths) = pack_container_paths(verified_paths);
    Ok(DocumentWriteAuthorizationEvidence {
        document_manifest: manifest_ref_obj(doc_manifest),
        document_kek_targets: doc_kek_targets.clone(),
        containers,
        chains,
        authorizing_container_paths: auth_paths,
        principal_policies,
        historical: false,
        floor_manifest_hashes,
        container_event_dependencies,
    })
}
