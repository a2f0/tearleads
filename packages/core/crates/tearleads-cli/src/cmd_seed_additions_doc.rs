//! Single-document pull, edit, and delta push helpers for collaborative
//! member additions during `tearleads seed --roster`.

use std::collections::BTreeMap;

use tearleads_client::ports::{ClockPort, HttpPort, RngPort};
use tearleads_client::repos::documents::{DocumentSyncFailure, get_document};
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, PartialVersionRange, append_history_updates,
    list_queued_history_updates,
};
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::crdt::document_shape::DocumentRowAttribution;
use tearleads_engine::crdt::{
    encode_base64, encode_version_vector, export_updates_since, get_import_blob_metadata,
};
use tearleads_engine::seed::document_builder::{
    apply_file_addition_to_doc, apply_note_addition_to_doc,
};
use tearleads_engine::sync::DocumentSyncPassOutcome;
use tearleads_engine::sync::document_write::random_uuid_v4;
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_engine::sync::tail_settlement::reconstruct_document_from_storage;
use tearleads_host::account_store::NativeAccountStore;

use crate::cmd_seed_additions::PendingMemberTask;
use crate::error::CliError;
use crate::io_ctx::DerivedIdentity;
use crate::online_sync_keys::{CliSyncSession, DOCUMENTS_APP_KIND};
use crate::online_sync_lanes::DocumentBatchSyncOptions;
use crate::trace::Tracer;

/// The refusal that the store has recorded for a document with text left to send.
fn why_unsent(store: &mut NativeAccountStore, local_id: &str) -> Result<String, CliError> {
    let record = get_document(store.db_mut(), DOCUMENTS_APP_KIND, local_id)?;
    Ok(match record.map(|doc| doc.sync_failure) {
        Some(DocumentSyncFailure::Failed { code, message, .. }) => code.unwrap_or(message),
        Some(DocumentSyncFailure::RemotelyPurged { message, .. }) => message,
        Some(DocumentSyncFailure::None) | None => "no refusal recorded".to_owned(),
    })
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn apply_one_member_task<
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
>(
    session: &mut CliSyncSession,
    store: &mut NativeAccountStore,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: PureRustBulkCrypto,
    rng: &mut R,
    member_user_id: &str,
    derived: &DerivedIdentity,
    task: &PendingMemberTask,
    now_iso: &str,
) -> Result<bool, CliError> {
    let (owner_local_id, document_id) = match task {
        PendingMemberTask::Note {
            local_id,
            document_id,
            ..
        }
        | PendingMemberTask::File {
            local_id,
            document_id,
            ..
        } => (local_id.as_str(), document_id.as_str()),
    };
    // The owner created this document, so the member's store keeps it under the server's id,
    // as a listing does. The owner's local id only names the rows of an addition.
    let local_id = document_id;
    if matches!(
        session.pull_single_document(
            store.db_mut(),
            client,
            &crypto,
            rng,
            local_id,
            document_id,
            now_iso,
        )?,
        DocumentSyncPassOutcome::TerminallyPurged
    ) {
        return Ok(false);
    }

    let peer_id =
        session
            .executor
            .peer_id_for_document(store.db_mut(), DOCUMENTS_APP_KIND, local_id)?;
    let recon =
        reconstruct_document_from_storage(store.db_mut(), DOCUMENTS_APP_KIND, local_id, peer_id)?;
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
            owner_local_id,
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

    let delta_bytes = export_updates_since(&recon.doc, Some(&before_vv))
        .map_err(|e| CliError::Runtime(e.to_string()))?;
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
                    end_version_vector: meta.partial_end_version_vector,
                }),
                rekey_count: 0,
            },
        }],
    )?;

    let _ = session.sync_single_document(
        store.db_mut(),
        client,
        &crypto,
        rng,
        local_id,
        document_id,
        now_iso,
    )?;
    let remaining = list_queued_history_updates(store.db_mut(), DOCUMENTS_APP_KIND, local_id)?;
    if !remaining.is_empty() {
        let reason = why_unsent(store, local_id)?;
        return Err(CliError::Runtime(format!(
            "member failed to settle update to {document_id} ({} queued remaining: {reason})",
            remaining.len()
        )));
    }
    Ok(true)
}

/// Pulls remote updates for collaborative docs in unmoved seeded folders via the
/// owner's open session so persistent-store reruns see existing member additions
/// (and remote moves) without signing in each member again.
#[allow(clippy::too_many_arguments)]
pub(crate) fn refresh_owner_collaborative_docs<
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
>(
    store: &mut NativeAccountStore,
    owner_client: &mut SyncHttpClient<'_, H, K>,
    owner_rng: &mut R,
    owner_sync: &mut CliSyncSession,
    targets: &BTreeMap<String, (String, String)>,
    now_iso: &str,
    tracer: &Tracer,
) -> Result<(), CliError> {
    if targets.is_empty() {
        return Ok(());
    }
    let pairs: Vec<(String, String)> = targets
        .iter()
        .map(|(doc_id, (_, local_id))| (local_id.clone(), doc_id.clone()))
        .collect();
    let crypto = PureRustBulkCrypto;
    let _ = owner_sync.sync_documents_batch(
        store,
        owner_client,
        &crypto,
        owner_rng,
        &pairs,
        DocumentBatchSyncOptions {
            include_blobs: false,
            ignore_missing: true,
            pull_only: true,
        },
        now_iso,
        None,
        tracer,
    )?;
    Ok(())
}
