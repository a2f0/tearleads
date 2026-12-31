//! Document purge submission/verification and frontier/metadata helpers for
//! [`crate::sync::runner::executor::DefaultSyncLaneExecutor`].

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::container_access::recompute_documents_effective_access_for_server_ids;
use tearleads_client::repos::documents::{
    DocumentSyncFailure, get_document, get_document_projection, replace_document_container_links,
    set_document_sync_failure, update_document_projection_container, upsert_document,
};
use tearleads_client::repos::intent_ops::get_local_intent;
use tearleads_client::repos::intents::LocalIntentLane;
use tearleads_client::repos::{RepoError, run_in_savepoint};

use crate::crdt::encode_version_vector;
use crate::editing::DOCUMENTS_APP_KIND;
use crate::editing::document_relink_intent::mark_parked_placement_reconciled_for_doc;

use crate::sync::SyncError;
use crate::sync::deletions::purge::{
    CommittedDocumentPurge, DocumentPurgeCommitContext, VerifiedContainerPath,
    submit_document_purge, verify_and_commit_document_purge_proof,
};
use crate::sync::deletions::purge_claim::fetch_and_commit_claim;
use crate::sync::deletions::purge_placement::{DocumentPurgeOutcome, ExpectedPurgePlacement};
use crate::sync::deletions::purge_types::FetchPurgeClaimContext;
use crate::sync::documents::document_loro_isolation::read_isolating_page_limit;
use crate::sync::documents::document_pull::read_sendable_processed_cursor;
use crate::sync::documents::document_stale_heal_seal::extract_doc_org_id;
use crate::sync::documents::document_stale_heal_support::req_field;
use crate::sync::documents::document_sync_wire::DocumentPullFrontier;
use crate::sync::documents::document_write::random_uuid_v4;
use crate::sync::documents::tail_settlement::reconstruct_document_from_storage;
use crate::sync::ids::{DocumentId, OrganizationId};
use crate::sync::mutations::author::{AccessEventSignInput, sign_access_event};
use crate::sync::mutations::wire_types::is_already_purged_or_missing_doc_error;
use crate::sync::placements::held_placements::{
    VerifiedDocumentHeadRef, decide_places_by_head, forget_deleted_note,
};
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::runner::executor_authz::build_optional_policies;
use crate::sync::runner::executor_doc_adopt_move::{
    has_cancelled_placement_intent, has_replayable_placement_intent,
};
use crate::sync::transport::http::SyncHttpClient;
use crate::sync::transport::manifest_epoch::ManifestEpoch;

/// Persists a non-terminal [`DocumentSyncFailure`] diagnostic on `(app_kind, local_id)`.
pub(in crate::sync) fn record_sync_failure<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    code: &str,
    message: &str,
    now_iso: &str,
) -> Result<(), SyncError> {
    let _ = set_document_sync_failure(
        storage,
        app_kind,
        local_id,
        &DocumentSyncFailure::Failed {
            code: Some(code.to_owned()),
            message: message.to_owned(),
            attempted_at: now_iso.to_owned(),
        },
        now_iso,
    )?;
    Ok(())
}

/// Resolves `(expected_link_set_manifest_hash, expected_target_hash)` for a
/// read-only pull against `doc_projection`: the pair of the latest stored
/// `contentKeyBundle`. It is the current pair unless a linked container rotated
/// its KEK after the document's last write, and then the API still permits
/// read-only pulls bound to it. Whether the key is out of date is a question
/// for the next write, and only a writer is served what answers it.
pub(crate) fn pull_frontier_expectations(
    doc_projection: &Value,
) -> Result<(String, String), SyncError> {
    let bundle = doc_projection
        .get("contentKeyBundle")
        .ok_or_else(|| SyncError::protocol("doc projection missing contentKeyBundle"))?;
    let bundle_ls = req_field(bundle, "linkSetManifestHash", "contentKeyBundle")?;
    let bundle_th = req_field(bundle, "targetHash", "contentKeyBundle")?;
    let head_mh = doc_projection
        .get("documentManifest")
        .and_then(|m| m.get("manifestHash"))
        .and_then(Value::as_str);
    let in_history = doc_projection
        .get("documentManifestHistory")
        .and_then(Value::as_array)
        .is_some_and(|history| {
            history
                .iter()
                .any(|entry| entry.get("manifestHash").and_then(Value::as_str) == Some(bundle_ls))
        });
    if head_mh != Some(bundle_ls) && !in_history {
        return Err(SyncError::Crypto(
            "contentKeyBundle linkSetManifestHash missing from verified document manifest history"
                .to_owned(),
        ));
    }
    Ok((bundle_ls.to_owned(), bundle_th.to_owned()))
}

/// Builds the current [`DocumentPullFrontier`] and optional sendable cursor.
pub(in crate::sync) fn build_current_frontier<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    document_id: &str,
    doc_projection: &Value,
    peer_id: u64,
) -> Result<(DocumentPullFrontier, Option<String>), SyncError> {
    let recon = reconstruct_document_from_storage(storage, app_kind, local_id, peer_id)?;
    let local_vv = if recon.doc.oplog_vv().is_empty() {
        None
    } else {
        Some(encode_version_vector(&recon.doc))
    };
    let sent_cursor = match local_vv.as_deref() {
        Some(vv) => read_sendable_processed_cursor(storage, app_kind, local_id, document_id, vv)?,
        None => None,
    };
    let (expected_ls, expected_th) = pull_frontier_expectations(doc_projection)?;
    let content_key_epoch = read_bundle_epoch(doc_projection)?;
    let max_page_updates = read_isolating_page_limit(storage, app_kind, local_id, document_id)?;
    let min_lsn = get_document(storage, app_kind, local_id)?.and_then(|d| d.last_commit_lsn);
    Ok((
        DocumentPullFrontier {
            document_id: document_id.to_owned(),
            content_key_epoch,
            expected_link_set_manifest_hash: expected_ls,
            expected_target_hash: expected_th,
            local_version_vector: local_vv,
            max_page_updates,
            min_lsn,
            processed_through_update_id: sent_cursor.clone(),
            pull_cursor: None,
        },
        sent_cursor,
    ))
}

/// Reads the positive `contentKeyEpoch` from a verified `DocumentWriterProjection`.
pub(crate) fn read_bundle_epoch(doc_projection: &Value) -> Result<u32, SyncError> {
    let ep_u64 = doc_projection
        .get("contentKeyBundle")
        .and_then(|b| b.get("contentKeyEpoch"))
        .and_then(Value::as_u64)
        .filter(|&e| e >= 1)
        .ok_or_else(|| {
            SyncError::protocol("doc projection contentKeyBundle missing contentKeyEpoch")
        })?;
    u32::try_from(ep_u64).map_err(|_| SyncError::protocol("contentKeyEpoch exceeds u32"))
}

/// Stores the epoch and hash of the verified access manifest, and its container links.
pub(in crate::sync) fn sync_document_access_metadata<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    document_id: &str,
    doc_projection: &Value,
    now_iso: &str,
) -> Result<(), SyncError> {
    let epoch = ManifestEpoch::of_projection(doc_projection)?;
    let doc_mh = doc_projection
        .get("documentManifest")
        .and_then(|m| m.get("manifestHash"))
        .and_then(Value::as_str)
        .map(str::to_owned);
    run_in_savepoint(storage, "sync_doc_access_meta", |tx| {
        if let Some(mut row) = get_document(tx, app_kind, local_id)? {
            row.access_epoch = epoch.get();
            row.access_state_hash = doc_mh;
            now_iso.clone_into(&mut row.updated_at);
            let _ = upsert_document(tx, &row)?;
        }
        store_links_of_head(tx, local_id, document_id, doc_projection, now_iso)
    })?;
    Ok(())
}

/// [`show_where_head_names`] for the deletion of a folder, which takes its notes along.
pub(in crate::sync) fn sync_document_links<S: StoragePort + ?Sized>(
    storage: &mut S,
    local_id: &str,
    document_id: &str,
    doc_projection: &Value,
    now_iso: &str,
) -> Result<(), RepoError> {
    show_where_head_names(
        storage,
        DOCUMENTS_APP_KIND,
        local_id,
        document_id,
        doc_projection,
        now_iso,
    )
}

/// Shows a note in the folders of its verified head, unless a move made on this
/// device is still to be sent. A listing may have hidden the note in one of them.
/// The head is the newest one, since nothing is awaited between its check and this.
pub(in crate::sync) fn show_where_head_names<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    document_id: &str,
    doc_projection: &Value,
    now_iso: &str,
) -> Result<(), RepoError> {
    run_in_savepoint(storage, "sync_shown_links", |tx| {
        if forget_deleted_note(tx, app_kind, local_id, document_id)? {
            return Ok(());
        }
        store_links_of_head(tx, local_id, document_id, doc_projection, now_iso)?;
        let head = VerifiedDocumentHeadRef::from_verified(doc_projection);
        let _ = decide_places_by_head(tx, local_id, document_id, head, now_iso)?;
        Ok(())
    })
}

/// Sets a document's local folders to those of its verified head, unless a move
/// made on this device is still to be sent. The caller knows that no newer head is.
pub(in crate::sync) fn store_links_of_head<S: StoragePort + ?Sized>(
    storage: &mut S,
    local_id: &str,
    document_id: &str,
    doc_projection: &Value,
    now_iso: &str,
) -> Result<(), RepoError> {
    let linked: Vec<String> = doc_projection
        .get("documentManifest")
        .and_then(|m| m.get("state"))
        .and_then(|s| s.get("linkedContainerIds"))
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    run_in_savepoint(storage, "sync_doc_links", |tx| {
        if !linked.is_empty()
            && !has_replayable_placement_intent(tx, document_id)?
            && !has_cancelled_placement_intent(tx, document_id)?
        {
            let parked_intent =
                get_local_intent(tx, LocalIntentLane::DocumentPlacement, document_id)?;
            let had_parked = parked_intent.is_some();
            let parked_source = parked_intent.and_then(|intent| intent.source_container_id);
            let linked_refs: Vec<&str> = linked.iter().map(String::as_str).collect();
            replace_document_container_links(tx, document_id, &linked_refs, now_iso)?;
            mark_parked_placement_reconciled_for_doc(tx, document_id, now_iso)?;
            if let Some(proj) = get_document_projection(tx, local_id)? {
                let proj_still_linked = proj
                    .container_id
                    .as_deref()
                    .is_some_and(|cid| linked.iter().any(|l| l == cid));
                if !proj_still_linked {
                    let next_primary = parked_source
                        .as_deref()
                        .filter(|src| linked.iter().any(|l| l == src))
                        .or_else(|| linked.first().map(String::as_str));
                    update_document_projection_container(tx, local_id, next_primary, now_iso)?;
                }
            }
            if had_parked {
                let _ = recompute_documents_effective_access_for_server_ids(tx, &[document_id])?;
            }
        }
        Ok(())
    })
}

/// Signs and submits `POST /documents/{id}/purge` for the verified head
/// `doc_projection`, then verifies and commits the returned terminal purge
/// proof locally. Signs nothing, and corrects the local folders instead, unless
/// that head still has the document only where it is `expected`.
#[allow(clippy::too_many_arguments)]
pub(in crate::sync) fn submit_and_commit_document_purge<S, H, K, R>(
    exec: &DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    rng: &mut R,
    app_kind: &str,
    local_id: &str,
    document_id: &str,
    doc_projection: &Value,
    expected: &ExpectedPurgePlacement,
    now_iso: &str,
) -> Result<DocumentPurgeOutcome, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    let links = expected.split_links(
        &crate::sync::deletions::purge_parse::parse_doc_placement_view(doc_projection)?,
    );
    if links.inside.len() != 1 || !links.outside.is_empty() {
        show_where_head_names(
            storage,
            app_kind,
            local_id,
            document_id,
            doc_projection,
            now_iso,
        )?;
        return Ok(DocumentPurgeOutcome::Kept);
    }
    let (org_id, cid, doc_mh, auth_hashes, path_refs, matched_path_entry) =
        extract_purge_plan_inputs(doc_projection)?;
    let ctr_mh = auth_hashes
        .last()
        .ok_or_else(|| SyncError::protocol("empty authorizing path for purge"))?;
    let body = crate::json_obj! {
        "authorizingContainerManifestHashes": &auth_hashes,
        "containerId": cid,
        "containerManifestHash": ctr_mh,
        "documentManifestHash": &doc_mh,
        "eventType": "document.purge",
    };
    let event_id = random_uuid_v4(rng)?;
    let signed = sign_access_event(
        rng,
        &AccessEventSignInput {
            object_kind: "document",
            object_id: document_id,
            organization_id: &org_id,
            event_type: "document.purge",
            previous_manifest_hash: Some(&doc_mh),
            dependency_manifest_hashes: &auth_hashes,
            body: &body,
            event_id: &event_id,
            signed_at: now_iso,
        },
        exec.author(),
    )?;
    let req_body = crate::json_obj! {
        "authorizingContainerPathRefs": path_refs,
        "body": body,
        "event": signed.event,
    };
    let proof = match submit_document_purge(storage, client, document_id, &req_body) {
        Ok(proof) => proof,
        // The document or a folder above it changed after the head was read.
        Err(ref err) if err.is_http_status(409) && !is_already_purged_or_missing_doc_error(err) => {
            return Ok(DocumentPurgeOutcome::Kept);
        }
        Err(err) => return Err(err),
    };
    let verified_path = VerifiedContainerPath::from_verified_projection(matched_path_entry)?;
    let policies = build_optional_policies(exec.group_policies());
    let commit_ctx = DocumentPurgeCommitContext {
        document_id: DocumentId::new(document_id),
        organization_id: OrganizationId::new(&org_id),
        signer_public_key: &exec.author().signer_public_key,
        authorizing_path: &verified_path,
        principal_policies: policies.as_ref(),
        recreation_secret: None,
        app_kind,
        now_iso,
    };
    let committed = verify_and_commit_document_purge_proof(storage, &proof, &commit_ctx)?;
    Ok(DocumentPurgeOutcome::Purged(Box::new(committed)))
}

#[allow(clippy::type_complexity)]
fn extract_purge_plan_inputs(
    doc_projection: &Value,
) -> Result<(String, String, String, Vec<String>, Vec<Value>, &Value), SyncError> {
    let org_id = extract_doc_org_id(doc_projection)?;
    let doc_manifest = doc_projection
        .get("documentManifest")
        .ok_or_else(|| SyncError::protocol("doc projection missing documentManifest"))?;
    let doc_mh = req_field(doc_manifest, "manifestHash", "documentManifest")?.to_owned();
    let linked = doc_manifest
        .get("state")
        .and_then(|s| s.get("linkedContainerIds"))
        .and_then(Value::as_array)
        .filter(|a| a.len() == 1)
        .ok_or_else(|| {
            SyncError::protocol("document purge requires exactly one linked container")
        })?;
    let cid = linked
        .first()
        .and_then(Value::as_str)
        .ok_or_else(|| SyncError::protocol("invalid linked container id"))?
        .to_owned();
    let matched_entry = doc_projection
        .get("authorizingContainerPaths")
        .and_then(Value::as_array)
        .and_then(|arr| {
            arr.iter().find(|p| {
                p.get("path")
                    .and_then(Value::as_array)
                    .and_then(|nodes| nodes.last())
                    .and_then(|leaf| leaf.get("state"))
                    .and_then(|s| s.get("containerId"))
                    .and_then(Value::as_str)
                    == Some(cid.as_str())
            })
        })
        .ok_or_else(|| SyncError::protocol("document purge authorizing path unavailable"))?;
    let auth_path_arr = matched_entry
        .get("path")
        .and_then(Value::as_array)
        .ok_or_else(|| SyncError::protocol("document purge authorizing path unavailable"))?;
    let mut auth_hashes = Vec::with_capacity(auth_path_arr.len());
    let mut path_refs = Vec::with_capacity(auth_path_arr.len());
    for node in auth_path_arr {
        let mh = req_field(node, "manifestHash", "purge auth path bundle")?;
        let node_cid = req_field(
            node.get("state")
                .ok_or_else(|| SyncError::protocol("node missing state"))?,
            "containerId",
            "purge auth path state",
        )?;
        auth_hashes.push(mh.to_owned());
        path_refs.push(crate::json_obj! { "containerId": node_cid, "manifestHash": mh });
    }
    Ok((org_id, cid, doc_mh, auth_hashes, path_refs, matched_entry))
}

/// Fetches `GET /documents/{document_id}/purge`, verifies against trusted signers,
/// and commits the terminal purge checkpoint locally.
#[allow(clippy::too_many_arguments)]
pub(in crate::sync) fn fetch_and_verify_purge_proof_impl<S, H, K>(
    exec: &DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    app_kind: &str,
    document_id: &str,
    organization_id: &str,
    verified_container_projection: &Value,
    checkpoint_manifest_hash: Option<&str>,
    now_iso: &str,
) -> Result<CommittedDocumentPurge, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let signers = exec.signers_for_org(Some(organization_id));
    let claim_ctx = FetchPurgeClaimContext {
        signers: &signers,
        groups: exec.group_policies(),
        document_id: DocumentId::new(document_id),
        organization_id: OrganizationId::new(organization_id),
        folder: verified_container_projection,
        verified_head: checkpoint_manifest_hash,
        app_kind,
        now_iso,
    };
    fetch_and_commit_claim(storage, client, &claim_ctx)
}
