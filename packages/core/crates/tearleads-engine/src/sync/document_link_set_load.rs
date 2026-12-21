//! Loads the document and the folder of a link or unlink and resolves its
//! authorizing paths and next wrap targets.

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::containers::get_container;
use tearleads_core::canonical::{StringSet, compare_canonical_strings};

use super::SyncError;
use super::document_link_set::{DocumentLinkSetOp, DocumentLinkSetOutcome};
use super::document_link_set_bundle::ParsedDocLinkState;
use super::document_link_set_helpers::persist_link_set_local_ack;
use super::document_stale_heal_support::{
    VerifiedDocWrapTarget, req_field, resolve_verified_wrap_targets,
};
use super::executor::DefaultSyncLaneExecutor;
use super::executor_trust::{
    fetch_and_verify_container_projection, fetch_and_verify_document_projection,
};
use super::manifest_epoch::ManifestEpoch;
use super::refuted_roles::{ensure_destination_role_unchanged, fetch_and_verify_destination};
use super::step_recipient_refresh::MutationPorts;
use super::step_repair::RepairDocumentAncestorsStep;

pub(super) fn read_link_target_role<S: StoragePort + ?Sized>(
    storage: &mut S,
    op: DocumentLinkSetOp,
    target_container_id: &str,
) -> Result<Option<String>, SyncError> {
    Ok((op == DocumentLinkSetOp::Link)
        .then(|| get_container(storage, target_container_id))
        .transpose()?
        .flatten()
        .and_then(|held| held.system_slot))
}

pub(super) fn evict_link_set_projections(
    exec: &mut DefaultSyncLaneExecutor,
    document_id: &str,
    target_container_id: &str,
) {
    exec.remove_verified_doc_projection(document_id);
    exec.remove_verified_container_projection(target_container_id);
}

pub(super) fn container_path_refs(projection: &Value) -> Result<Vec<Value>, SyncError> {
    let path = projection
        .get("path")
        .and_then(Value::as_array)
        .filter(|a| !a.is_empty())
        .ok_or_else(|| SyncError::protocol("container projection missing path"))?;
    let mut refs = Vec::with_capacity(path.len());
    for bundle in path {
        let cid = bundle
            .get("state")
            .and_then(|s| s.get("containerId"))
            .and_then(Value::as_str)
            .ok_or_else(|| SyncError::protocol("path bundle missing containerId"))?;
        let mh = req_field(bundle, "manifestHash", "path bundle")?;
        refs.push(crate::json_obj! { "containerId": cid, "manifestHash": mh });
    }
    Ok(refs)
}

pub(super) fn authorizing_path_refs_for_link_set(
    doc_projection: &Value,
    op: DocumentLinkSetOp,
    target_container_id: &str,
) -> Result<(Vec<Value>, Vec<String>), SyncError> {
    let paths = doc_projection
        .get("authorizingContainerPaths")
        .and_then(Value::as_array)
        .ok_or_else(|| SyncError::protocol("doc projection missing authorizingContainerPaths"))?;
    let mut all_refs = Vec::new();
    let mut flat_hashes = StringSet::new();
    for auth in paths {
        let refs = container_path_refs(auth)?;
        let leaf_cid = refs
            .last()
            .and_then(|r| r.get("containerId"))
            .and_then(Value::as_str);
        if op == DocumentLinkSetOp::Unlink && leaf_cid == Some(target_container_id) {
            continue;
        }
        for r in &refs {
            if let Some(mh) = r.get("manifestHash").and_then(Value::as_str) {
                flat_hashes.insert(mh.to_owned());
            }
        }
        all_refs.push(Value::Array(refs));
    }
    if all_refs.is_empty() {
        return Err(SyncError::protocol(
            "document link-set authorizing paths are missing",
        ));
    }
    Ok((all_refs, flat_hashes.into_iter().collect()))
}

pub(super) fn resolve_next_link_targets(
    doc_proj: &Value,
    doc_state: &Value,
    op: DocumentLinkSetOp,
    target_container_id: &str,
    target_wrap: &VerifiedDocWrapTarget,
) -> Result<(Vec<VerifiedDocWrapTarget>, Vec<String>), SyncError> {
    let kek_targets = doc_proj
        .get("documentKekTargets")
        .ok_or_else(|| SyncError::protocol("doc projection missing documentKekTargets"))?;
    let mut next_targets = resolve_verified_wrap_targets(doc_proj, doc_state, kek_targets)?;
    match op {
        DocumentLinkSetOp::Link => next_targets.push(target_wrap.clone()),
        DocumentLinkSetOp::Unlink => next_targets.retain(|t| t.id != target_container_id),
    }
    tearleads_core::canonical::sort_stable_by(&mut next_targets, |a, b| {
        compare_canonical_strings(&a.id, &b.id)
    });
    let next_linked_ids = next_targets.iter().map(|t| t.id.clone()).collect();
    Ok((next_targets, next_linked_ids))
}

pub(super) fn load_target_container_projection<S, H, K, C, R>(
    ports: &mut MutationPorts<'_, '_, S, H, K, C, R>,
    target_container_id: &str,
    op: DocumentLinkSetOp,
    chosen_role: Option<&str>,
    use_cache: bool,
    now_iso: &str,
) -> Result<(Value, bool), SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let (proj, from_cache) = if use_cache
        && let Some(cached) = ports
            .exec
            .cached_container_projection(ports.storage, target_container_id)?
    {
        (cached.clone(), true)
    } else {
        let fetched = match op {
            DocumentLinkSetOp::Link => fetch_and_verify_destination(
                ports.exec,
                ports.storage,
                ports.client,
                ports.held,
                target_container_id,
                now_iso,
            )?,
            // Taking a document out of a folder is right, whatever its role is.
            DocumentLinkSetOp::Unlink => fetch_and_verify_container_projection(
                ports.exec,
                ports.storage,
                ports.client,
                ports.held,
                target_container_id,
                now_iso,
            )?,
        };
        (fetched, false)
    };
    ensure_destination_role_unchanged(ports.storage, target_container_id, chosen_role)?;
    Ok((proj, from_cache))
}

/// The document with the keys of its folders current, rekeying them if needed,
/// together with whether it came from the in-memory verified projection cache.
pub(super) fn load_current_document<S, H, K, C, R>(
    ports: &mut MutationPorts<'_, '_, S, H, K, C, R>,
    document_id: &str,
    use_cached: bool,
    now_iso: &str,
) -> Result<(Value, bool), SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let cached = if use_cached {
        ports
            .exec
            .cached_document_projection(ports.storage, document_id)?
    } else {
        None
    };
    let from_cache = cached.is_some();
    let document = match cached {
        Some(cached) => cached,
        None => fetch_and_verify_document_projection(
            ports.exec,
            ports.storage,
            ports.client,
            ports.held,
            document_id,
            now_iso,
        )?,
    };
    let step = RepairDocumentAncestorsStep::new(document_id.to_owned(), document);
    let doc_proj = ports.run_repair(step, now_iso)?;
    ports
        .exec
        .insert_verified_doc_projection(document_id.to_owned(), doc_proj.clone());
    Ok((doc_proj, from_cache))
}

pub(super) fn unchanged_link_set(
    document_id: &str,
    parsed: &ParsedDocLinkState<'_>,
) -> DocumentLinkSetOutcome {
    DocumentLinkSetOutcome {
        document_id: document_id.to_owned(),
        linked_container_ids: parsed.current_linked.clone(),
        manifest_hash: parsed.prev_manifest_hash.to_owned(),
        content_key_epoch: parsed.current_ck_epoch,
        mutated: false,
    }
}

pub(super) fn check_idempotent_link_set<S: StoragePort + ?Sized>(
    storage: &mut S,
    document_id: &str,
    target_container_id: &str,
    op: DocumentLinkSetOp,
    parsed: &ParsedDocLinkState<'_>,
    now_iso: &str,
) -> Result<Option<DocumentLinkSetOutcome>, SyncError> {
    let already_linked = parsed
        .current_linked
        .iter()
        .any(|c| c == target_container_id);
    match op {
        DocumentLinkSetOp::Link if already_linked => {}
        DocumentLinkSetOp::Unlink if !already_linked => {}
        DocumentLinkSetOp::Unlink if parsed.current_linked.len() <= 1 => {
            return Err(SyncError::Protocol(format!(
                "cannot unlink last remaining container {target_container_id} from document {document_id}"
            )));
        }
        _ => return Ok(None),
    }
    persist_link_set_local_ack(
        storage,
        "documents",
        document_id,
        &parsed.current_linked,
        parsed.prev_manifest_hash,
        ManifestEpoch::of_state(parsed.doc_state)?,
        now_iso,
    )?;
    Ok(Some(unchanged_link_set(document_id, parsed)))
}
