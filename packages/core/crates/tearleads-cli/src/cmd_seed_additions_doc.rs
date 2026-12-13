//! Single-document pull, edit, and delta push helpers for collaborative
//! member additions during `tearleads seed --roster`.

use std::collections::{BTreeMap, BTreeSet};

use loro::PeerID;
use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort, RngPort};
use tearleads_client::repos::documents::get_document;
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, PartialVersionRange, append_history_updates,
};
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::crdt::document_shape::DocumentRowAttribution;
use tearleads_engine::crdt::{
    derive_peer_id, encode_base64, encode_version_vector, export_updates_since,
    get_import_blob_metadata,
};
use tearleads_engine::seed::document_builder::{
    apply_file_addition_to_doc, apply_note_addition_to_doc,
};
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::document_push::{
    DocumentPushOutcome, DocumentPushRequest, push_queued_document_updates,
};
use tearleads_engine::sync::document_sync_wire::DocumentPullFrontier;
use tearleads_engine::sync::document_write::random_uuid_v4;
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_engine::sync::projections::{
    query_document_writer_projections, unwrap_document_dek_from_targets,
};
use tearleads_engine::sync::projections_wire::DecodedDocumentProjectionItem;
use tearleads_engine::sync::tail_settlement::reconstruct_document_from_storage;
use tearleads_host::account_store::NativeAccountStore;
use zeroize::Zeroizing;

use crate::cmd_seed_additions::PendingMemberTask;
use crate::error::CliError;
use crate::io_ctx::DerivedIdentity;
use crate::online_sync_attachments::{SyncSingleDocInput, sync_single_document_projection};
use crate::online_sync_keys::SyncKeyContext;
use crate::sync_transfer::extract_path_refs_and_hashes;
use crate::trace::Tracer;

const DOCUMENTS_APP_KIND: &str = "documents";

#[allow(clippy::too_many_arguments)]
pub(crate) fn apply_one_member_task<
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
>(
    keys: &mut SyncKeyContext,
    store: &mut NativeAccountStore,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: PureRustBulkCrypto,
    rng: &mut R,
    owner_org_id: &str,
    member_user_id: &str,
    derived: &DerivedIdentity,
    task: &PendingMemberTask,
    now_iso: &str,
    tracer: &Tracer,
) -> Result<bool, CliError> {
    let (folder_id, local_id, document_id) = match task {
        PendingMemberTask::Note {
            folder_id,
            local_id,
            document_id,
            ..
        }
        | PendingMemberTask::File {
            folder_id,
            local_id,
            document_id,
            ..
        } => (folder_id.as_str(), local_id.as_str(), document_id.as_str()),
    };
    let mut peer_seed = [0_u8; 32];
    rng.fill_bytes(&mut peer_seed)
        .map_err(|e| CliError::Runtime(e.to_string()))?;
    let own_peer_id = derive_peer_id(&peer_seed);

    let batch = query_document_writer_projections(
        client,
        &[document_id.to_owned()],
        &mut keys.held_citations,
    )?;
    let projection = unwrap_single_member_projection(batch.results, document_id)?;
    let _ = sync_single_document_projection(
        keys,
        store,
        client,
        crypto,
        &SyncSingleDocInput {
            app_kind: DOCUMENTS_APP_KIND,
            local_id,
            document_id,
            organization_id: owner_org_id,
            primary_container_id: folder_id,
            own_peer_id,
            projection: &projection,
            include_blobs: false,
            now_iso,
            doc_index: 1,
        },
        tracer,
    )?;

    let recon = reconstruct_document_from_storage(
        store.db_mut(),
        DOCUMENTS_APP_KIND,
        local_id,
        own_peer_id,
    )?;
    let before_vv = encode_version_vector(&recon.doc);
    let changed = match task {
        PendingMemberTask::Note { text, .. } => apply_note_addition_to_doc(&recon.doc, text)?,
        PendingMemberTask::File {
            addition,
            later,
            addition_idx,
            ..
        } => apply_file_addition_to_doc(
            &recon.doc,
            addition,
            later,
            local_id,
            *addition_idx,
            &derived.keys.signing_secret_key,
            &DocumentRowAttribution {
                user_id: member_user_id.to_owned(),
                at: now_iso.to_owned(),
            },
        )?,
    };
    if !changed {
        return Ok(false);
    }

    push_member_doc_delta(
        keys,
        store,
        client,
        crypto,
        rng,
        &projection,
        &recon.doc,
        &before_vv,
        owner_org_id,
        member_user_id,
        derived,
        local_id,
        document_id,
        now_iso,
    )
}

#[allow(clippy::too_many_arguments)]
fn push_member_doc_delta<H: HttpPort + ?Sized, K: ClockPort + ?Sized, R: RngPort + ?Sized>(
    keys: &SyncKeyContext,
    store: &mut NativeAccountStore,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: PureRustBulkCrypto,
    rng: &mut R,
    projection: &Value,
    doc: &loro::LoroDoc,
    before_vv: &str,
    owner_org_id: &str,
    member_user_id: &str,
    derived: &DerivedIdentity,
    local_id: &str,
    document_id: &str,
    now_iso: &str,
) -> Result<bool, CliError> {
    let delta_bytes =
        export_updates_since(doc, Some(before_vv)).map_err(|e| CliError::Runtime(e.to_string()))?;
    let meta =
        get_import_blob_metadata(&delta_bytes).map_err(|e| CliError::Runtime(e.to_string()))?;
    let update_id = random_uuid_v4(rng)?;
    append_history_updates(
        store.db_mut(),
        &[DocumentHistoryUpdate {
            id: format!("local:{update_id}"),
            app_kind: DOCUMENTS_APP_KIND.to_owned(),
            local_id: local_id.to_owned(),
            update_data: encode_base64(&delta_bytes),
            created_at: now_iso.to_owned(),
            state: HistoryUpdateState::QueuedLocal {
                update_id,
                partial: Some(PartialVersionRange {
                    start_version_vector: meta.partial_start_version_vector,
                    end_version_vector: meta.partial_end_version_vector.clone(),
                }),
                rekey_count: 0,
            },
        }],
    )?;

    let doc_row = get_document(store.db_mut(), DOCUMENTS_APP_KIND, local_id)?
        .ok_or_else(|| CliError::Runtime(format!("missing synced row for {document_id}")))?;
    let (auth_path_refs, dep_vec) = collect_member_auth_paths(projection)?;
    let current_dek = unwrap_doc_current_dek(document_id, projection, keys)?;
    let frontier = build_member_push_frontier(
        document_id,
        projection,
        &doc_row,
        meta.partial_end_version_vector,
    )?;
    let signer_device_id = format!("signing-key:{}", derived.signing_fingerprint);
    let outcome = push_queued_document_updates(
        store.db_mut(),
        client,
        &crypto,
        rng,
        &DocumentPushRequest {
            app_kind: DOCUMENTS_APP_KIND,
            local_id,
            organization_id: owner_org_id,
            frontier: &frontier,
            current_dek,
            authorizing_container_path_refs: &auth_path_refs,
            dependency_manifest_hashes: &dep_vec,
            writer_user_id: member_user_id,
            writer_device_id: &signer_device_id,
            writer_public_key: &derived.keys.signing_public_key,
            writer_secret_key: derived.keys.signing_secret_key.clone(),
            content_key_bundle: None,
            rekey_only_pass_count: 0,
            now_iso,
        },
    )?;
    match outcome {
        DocumentPushOutcome::Synced { settled_count, .. } if settled_count >= 1 => Ok(true),
        other => Err(CliError::Runtime(format!(
            "member failed to push update to {document_id}: {other:?}"
        ))),
    }
}

fn extract_content_key_epoch(ckb: &Value) -> Result<u32, CliError> {
    ckb.get("contentKeyEpoch")
        .or_else(|| ckb.pointer("/signedBundle/contentKeyEpoch"))
        .or_else(|| ckb.pointer("/signedBundle/keyEpoch"))
        .and_then(Value::as_u64)
        .filter(|&v| v >= 1)
        .and_then(|v| u32::try_from(v).ok())
        .ok_or_else(|| {
            SyncError::Protocol("contentKeyBundle missing valid contentKeyEpoch".to_owned()).into()
        })
}

fn unwrap_doc_current_dek(
    document_id: &str,
    projection: &Value,
    keys: &SyncKeyContext,
) -> Result<Zeroizing<[u8; 32]>, CliError> {
    let keks_flat = keys.flat_container_keks();
    let ckb = projection.get("contentKeyBundle").ok_or_else(|| {
        SyncError::Protocol("document projection missing contentKeyBundle".to_owned())
    })?;
    let key_epoch = extract_content_key_epoch(ckb)?;
    let commitment = ckb
        .get("contentKeyCommitment")
        .or_else(|| ckb.pointer("/signedBundle/contentKeyCommitment"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            SyncError::Protocol("contentKeyBundle missing contentKeyCommitment".to_owned())
        })?;
    let targets_arr = ckb.get("targets").and_then(Value::as_array);
    unwrap_document_dek_from_targets(document_id, key_epoch, commitment, targets_arr, &keks_flat)?
        .ok_or_else(|| {
            SyncError::Crypto("missing unwrapped current document DEK".to_owned()).into()
        })
}

fn unwrap_single_member_projection(
    results: Vec<DecodedDocumentProjectionItem>,
    document_id: &str,
) -> Result<Value, CliError> {
    match results.into_iter().next() {
        Some(DecodedDocumentProjectionItem::Projection { projection, .. }) => Ok(projection),
        Some(DecodedDocumentProjectionItem::Failure { failure, .. }) => {
            Err(CliError::Runtime(format!(
                "member failed to load document projection {document_id} (HTTP {}): {}",
                failure.status, failure.error
            )))
        }
        None => Err(CliError::Runtime(format!(
            "document projection query omitted {document_id}"
        ))),
    }
}

fn collect_member_auth_paths(projection: &Value) -> Result<(Value, Vec<String>), CliError> {
    let auth_paths = projection
        .get("authorizingContainerPaths")
        .and_then(Value::as_array)
        .filter(|a| !a.is_empty())
        .ok_or_else(|| {
            SyncError::Protocol("document projection missing authorizingContainerPaths".to_owned())
        })?;
    let mut path_ref_lists = Vec::with_capacity(auth_paths.len());
    let mut dep_hashes = BTreeSet::new();
    for path_proj in auth_paths {
        let (refs, hashes) = extract_path_refs_and_hashes(path_proj)?;
        path_ref_lists.push(Value::Array(refs));
        for h in hashes {
            let _ = dep_hashes.insert(h);
        }
    }
    Ok((
        Value::Array(path_ref_lists),
        dep_hashes.into_iter().collect(),
    ))
}

fn build_member_push_frontier(
    document_id: &str,
    projection: &Value,
    doc_row: &tearleads_client::repos::documents::DocumentRecord,
    end_vv: String,
) -> Result<DocumentPullFrontier, CliError> {
    let target_hash = projection
        .pointer("/contentKeyBundle/targetHash")
        .or_else(|| projection.pointer("/contentKeyBundle/signedBundle/targetHash"))
        .or_else(|| projection.pointer("/documentKekTargets/documentKeyTargetHash"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| SyncError::Protocol("missing documentKeyTargetHash".to_owned()))?;
    let ckb = projection.get("contentKeyBundle").ok_or_else(|| {
        SyncError::Protocol("document projection missing contentKeyBundle".to_owned())
    })?;
    let key_epoch = extract_content_key_epoch(ckb)?;
    let link_manifest_hash = doc_row
        .access_state_hash
        .clone()
        .or_else(|| {
            projection
                .pointer("/documentManifest/manifestHash")
                .and_then(Value::as_str)
                .map(str::to_owned)
        })
        .ok_or_else(|| {
            SyncError::Protocol("synced document missing access_state_hash".to_owned())
        })?;
    Ok(DocumentPullFrontier {
        document_id: document_id.to_owned(),
        content_key_epoch: key_epoch,
        expected_link_set_manifest_hash: link_manifest_hash,
        expected_target_hash: target_hash.to_owned(),
        local_version_vector: Some(end_vv),
        max_page_updates: None,
        min_lsn: None,
        processed_through_update_id: None,
        pull_cursor: None,
    })
}

/// Pulls remote updates for collaborative docs in unmoved seeded folders via the
/// owner's open session so persistent-store reruns see existing member additions
/// (and remote moves) without signing in each member again.
#[allow(clippy::too_many_arguments)]
pub(crate) fn refresh_owner_collaborative_docs<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    store: &mut NativeAccountStore,
    owner_client: &mut SyncHttpClient<'_, H, K>,
    owner_keys: &mut SyncKeyContext,
    own_peer_id: PeerID,
    owner_org_id: &str,
    targets: &BTreeMap<String, (String, String)>,
    now_iso: &str,
    tracer: &Tracer,
) -> Result<(), CliError> {
    if targets.is_empty() {
        return Ok(());
    }
    let doc_ids: Vec<String> = targets.keys().cloned().collect();
    let batch =
        query_document_writer_projections(owner_client, &doc_ids, &mut owner_keys.held_citations)?;
    let crypto = PureRustBulkCrypto;
    for (idx, item) in batch.results.into_iter().enumerate() {
        match item {
            DecodedDocumentProjectionItem::Projection {
                document_id,
                projection,
            } => {
                let Some((folder_id, local_id)) = targets.get(&document_id) else {
                    continue;
                };
                let _ = sync_single_document_projection(
                    owner_keys,
                    store,
                    owner_client,
                    crypto,
                    &SyncSingleDocInput {
                        app_kind: DOCUMENTS_APP_KIND,
                        local_id,
                        document_id: &document_id,
                        organization_id: owner_org_id,
                        primary_container_id: folder_id,
                        own_peer_id,
                        projection: &projection,
                        include_blobs: false,
                        now_iso,
                        doc_index: idx + 1,
                    },
                    tracer,
                )?;
            }
            DecodedDocumentProjectionItem::Failure { failure, .. }
                if failure.status == 404 || failure.status == 410 => {}
            DecodedDocumentProjectionItem::Failure {
                document_id,
                failure,
            } => {
                return Err(CliError::Runtime(format!(
                    "failed to refresh seeded document {document_id} (HTTP {}): {}",
                    failure.status, failure.error
                )));
            }
        }
    }
    Ok(())
}
