//! Single-document pull, edit, and delta push helpers for collaborative
//! member additions during `tearleads seed --roster`.

use std::collections::BTreeMap;

use loro::PeerID;
use tearleads_client::ports::{ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::documents::{
    DocumentSyncFailure, get_document, list_document_container_links,
};
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, PartialVersionRange, append_history_updates,
    list_queued_history_updates,
};
use tearleads_core::canonical::{StringMap, StringSet};
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::crdt::document_shape::{
    DocumentRowAttribution, list_document_rows, read_raw_structured_fields,
};
use tearleads_engine::crdt::{
    encode_base64, encode_version_vector, export_updates_since, get_import_blob_metadata,
};
use tearleads_engine::seed::deterministic::{derive_stable_document_id, seed_local_id};
use tearleads_engine::seed::document_builder::{
    FileAdditionApplyOptions, apply_file_addition_to_doc_with_options, apply_note_addition_to_doc,
    deterministic_addition_row_id,
};
use tearleads_engine::seed::documents::{
    ContinuityFolderCalendar, ContinuityFolderFile, pending_file_addition_with_row_ids,
    resolve_file_addition_for_account,
};
use tearleads_engine::seed::spec::SeedFileAddition;
use tearleads_engine::sync::DocumentSyncPassOutcome;
use tearleads_engine::sync::document_write::random_uuid_v4;
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_engine::sync::tail_settlement::reconstruct_document_from_storage;
use tearleads_host::account_store::NativeAccountStore;

use crate::cmd_seed_additions::{AdditionsCollector, OwnerAdditionsSession, PendingMemberTask};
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

/// Authenticated member session ports for pulling and pushing one collaborative task.
pub(crate) struct MemberSyncSession<
    'a,
    'b,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
> {
    pub(crate) session: &'a mut CliSyncSession,
    pub(crate) store: &'a mut NativeAccountStore,
    pub(crate) client: &'a mut SyncHttpClient<'b, H, K>,
    pub(crate) rng: &'a mut R,
}

pub(crate) fn apply_one_member_task<
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
>(
    member: &mut MemberSyncSession<'_, '_, H, K, R>,
    member_user_id: &str,
    derived: &DerivedIdentity,
    task: &PendingMemberTask,
    now_iso: &str,
) -> Result<bool, CliError> {
    let crypto = PureRustBulkCrypto;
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
        member.session.pull_single_document(
            &mut crate::online_sync_lanes::CliSyncPorts::new(
                member.store.db_mut(),
                member.client,
                &crypto,
                member.rng,
            ),
            local_id,
            document_id,
            now_iso,
        )?,
        DocumentSyncPassOutcome::TerminallyPurged
    ) {
        return Ok(false);
    }

    let peer_id = member.session.executor.peer_id_for_document(
        member.store.db_mut(),
        DOCUMENTS_APP_KIND,
        local_id,
    )?;
    let recon = reconstruct_document_from_storage(
        member.store.db_mut(),
        DOCUMENTS_APP_KIND,
        local_id,
        peer_id,
    )?;
    let before_vv = encode_version_vector(&recon.doc);
    let changed = match task {
        PendingMemberTask::Note { text, .. } => apply_note_addition_to_doc(&recon.doc, text)?,
        PendingMemberTask::File {
            addition,
            later,
            row_ids,
            relative_row_keys,
            addition_idx,
            ..
        } => apply_file_addition_to_doc_with_options(
            &recon.doc,
            addition,
            later,
            &FileAdditionApplyOptions {
                row_ids,
                relative_row_keys,
                local_id: owner_local_id,
                addition_index: *addition_idx,
                signing_private_key: &derived.keys.signing_secret_key,
            },
            &DocumentRowAttribution {
                user_id: member_user_id.to_owned(),
                at: now_iso.to_owned(),
            },
        )?,
    };
    if !changed {
        return Ok(false);
    }
    queue_and_push_member_delta(
        member,
        local_id,
        document_id,
        &recon.doc,
        &before_vv,
        now_iso,
    )?;
    Ok(true)
}

/// Stores `delta_bytes` as a local update that is still to be sent.
pub(crate) fn queue_local_delta<R: RngPort + ?Sized>(
    store: &mut NativeAccountStore,
    rng: &mut R,
    local_id: &str,
    delta_bytes: &[u8],
    now_iso: &str,
) -> Result<(), CliError> {
    let meta =
        get_import_blob_metadata(delta_bytes).map_err(|e| CliError::Runtime(e.to_string()))?;
    let update_id = random_uuid_v4(rng)?;
    append_history_updates(
        store.db_mut(),
        &[DocumentHistoryUpdate {
            id: format!("local:{update_id}"),
            app_kind: DOCUMENTS_APP_KIND.to_owned(),
            local_id: local_id.to_owned(),
            update_data: encode_base64(delta_bytes),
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
    Ok(())
}

fn queue_and_push_member_delta<H: HttpPort + ?Sized, K: ClockPort + ?Sized, R: RngPort + ?Sized>(
    member: &mut MemberSyncSession<'_, '_, H, K, R>,
    local_id: &str,
    document_id: &str,
    doc: &loro::LoroDoc,
    before_vv: &str,
    now_iso: &str,
) -> Result<(), CliError> {
    let crypto = PureRustBulkCrypto;
    let delta_bytes =
        export_updates_since(doc, Some(before_vv)).map_err(|e| CliError::Runtime(e.to_string()))?;
    queue_local_delta(member.store, member.rng, local_id, &delta_bytes, now_iso)?;
    let _ = member.session.sync_single_document(
        &mut crate::online_sync_lanes::CliSyncPorts::new(
            member.store.db_mut(),
            member.client,
            &crypto,
            member.rng,
        ),
        local_id,
        document_id,
        now_iso,
    )?;
    let remaining =
        list_queued_history_updates(member.store.db_mut(), DOCUMENTS_APP_KIND, local_id)?;
    if !remaining.is_empty() {
        let reason = why_unsent(member.store, local_id)?;
        return Err(CliError::Runtime(format!(
            "member failed to settle update to {document_id} ({} queued remaining: {reason})",
            remaining.len()
        )));
    }
    Ok(())
}

/// Pulls remote updates for collaborative docs in unmoved seeded folders via the
/// owner's open session so persistent-store reruns see existing member additions
/// (and remote moves) without signing in each member again.
pub(crate) fn refresh_owner_collaborative_docs<
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
>(
    owner: &mut OwnerAdditionsSession<'_, '_, H, K, R>,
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
    let mut ports = crate::online_sync_doc_lanes::CliStorePorts::new(
        owner.store,
        owner.client,
        &crypto,
        owner.rng,
    );
    let run = crate::online_sync_doc_lanes::DocumentBatchRun {
        options: DocumentBatchSyncOptions {
            attachments: crate::online_sync_lanes::BatchAttachmentMode::None,
            ignore_missing: true,
            pull_only: true,
        },
        now_iso,
        deadline: None,
        tracer,
    };
    let _ = owner.sync.sync_documents_batch(&mut ports, &pairs, &run)?;
    Ok(())
}

pub(crate) fn collect_folder_file_additions<S: StoragePort + ?Sized>(
    owner_db: &mut S,
    folder_id: &str,
    files: &[ContinuityFolderFile],
    collector: &mut AdditionsCollector<'_>,
) -> Result<(), CliError> {
    for file in files {
        if file.additions.is_empty() {
            continue;
        }
        let Some(seeded) =
            load_seeded_document(owner_db, folder_id, &file.document.key, collector)?
        else {
            continue;
        };
        let fields: StringMap<String> = read_raw_structured_fields(&seeded.doc)
            .into_iter()
            .filter_map(|(k, v)| match v {
                tearleads_client::projectors::RawFieldValue::String(s) => Some((k, s)),
                _ => None,
            })
            .collect();
        let mut resolved = Vec::with_capacity(file.additions.len());
        for add in &file.additions {
            resolved.push(resolve_file_addition_for_account(
                &file.document.kind,
                add,
                &seeded.document_id,
                collector.reference_date,
                collector.resolve_assignee,
            )?);
        }
        let relative_row_keys: Vec<String> = if file.document.kind == "todo_list" {
            vec!["dueDate".to_owned()]
        } else {
            Vec::new()
        };
        collect_document_additions(&seeded, &fields, &resolved, &relative_row_keys, collector)?;
    }
    Ok(())
}

pub(crate) fn collect_folder_calendar_additions<S: StoragePort + ?Sized>(
    owner_db: &mut S,
    folder_id: &str,
    calendars: &[ContinuityFolderCalendar],
    collector: &mut AdditionsCollector<'_>,
) -> Result<(), CliError> {
    for cal in calendars {
        if cal.additions.is_empty() {
            continue;
        }
        let Some(seeded) = load_seeded_document(owner_db, folder_id, &cal.document.key, collector)?
        else {
            continue;
        };
        let fields = StringMap::new();
        let relative_row_keys = cal
            .document
            .relative_dates
            .as_ref()
            .map_or_else(Vec::new, |r| r.row_keys.clone());
        let additions: Vec<ResolvedAddition> = cal
            .additions
            .iter()
            .map(|add| (add.clone(), Vec::new()))
            .collect();
        collect_document_additions(&seeded, &fields, &additions, &relative_row_keys, collector)?;
    }
    Ok(())
}

/// An addition with the explicit ids of its rows. A calendar addition has none.
type ResolvedAddition = (SeedFileAddition, Vec<Option<String>>);

/// Queues a task for every addition that `seeded` does not hold yet.
fn collect_document_additions(
    seeded: &SeededDocument,
    fields: &StringMap<String>,
    additions: &[ResolvedAddition],
    relative_row_keys: &[String],
    collector: &mut AdditionsCollector<'_>,
) -> Result<(), CliError> {
    let doc_rows = list_document_rows(&seeded.doc);
    let existing_row_ids: StringSet = doc_rows.iter().map(|r| r.id.clone()).collect();
    let rows: Vec<StringMap<String>> = doc_rows.into_iter().map(|r| r.fields).collect();
    let resolved: Vec<SeedFileAddition> = additions.iter().map(|(add, _)| add.clone()).collect();
    for (idx, (add, row_ids)) in additions.iter().enumerate() {
        let later = resolved.get(idx + 1..).unwrap_or(&[]);
        let expected_row_ids: Vec<String> = add
            .rows
            .as_deref()
            .unwrap_or(&[])
            .iter()
            .enumerate()
            .map(|(r_idx, _)| {
                deterministic_addition_row_id(
                    &seeded.local_id,
                    idx,
                    r_idx,
                    row_ids.get(r_idx).and_then(Option::as_deref),
                    relative_row_keys,
                    collector.owner_signing_sk,
                )
            })
            .collect::<Result<Vec<_>, _>>()?;
        if pending_file_addition_with_row_ids(
            fields,
            &rows,
            &existing_row_ids,
            &expected_row_ids,
            add,
            later,
            relative_row_keys,
        )
        .is_some()
        {
            collector.out.push(
                &add.author,
                PendingMemberTask::File {
                    local_id: seeded.local_id.clone(),
                    document_id: seeded.document_id.clone(),
                    addition: add.clone(),
                    later: later.to_vec(),
                    row_ids: row_ids.clone(),
                    relative_row_keys: relative_row_keys.to_vec(),
                    addition_idx: idx,
                },
            );
        }
    }
    Ok(())
}

/// A seeded document that the owner still has in its folder.
pub(crate) struct SeededDocument {
    pub(crate) local_id: String,
    pub(crate) document_id: String,
    pub(crate) doc: loro::LoroDoc,
}

/// Loads the document seeded under `key`, or `None` if it is gone or was moved.
pub(crate) fn load_seeded_document<S: StoragePort + ?Sized>(
    owner_db: &mut S,
    folder_id: &str,
    key: &str,
    collector: &mut AdditionsCollector<'_>,
) -> Result<Option<SeededDocument>, CliError> {
    let local_id = seed_local_id(
        collector.owner_signing_sk,
        collector.owner_root_id,
        collector.dataset_sha256,
        key,
    )?;
    let document_id = derive_stable_document_id(&local_id);
    let doc = load_owner_doc_in_folder(
        owner_db,
        collector.own_peer_id,
        &local_id,
        &document_id,
        folder_id,
        collector.moved_docs,
    )?;
    Ok(doc.map(|doc| SeededDocument {
        local_id,
        document_id,
        doc,
    }))
}

fn load_owner_doc_in_folder<S: StoragePort + ?Sized>(
    owner_db: &mut S,
    own_peer_id: PeerID,
    local_id: &str,
    doc_id: &str,
    folder_id: &str,
    moved_docs: &mut usize,
) -> Result<Option<loro::LoroDoc>, CliError> {
    let Some(doc_row) = get_document(owner_db, DOCUMENTS_APP_KIND, local_id)? else {
        return Ok(None);
    };
    if matches!(
        doc_row.sync_failure,
        DocumentSyncFailure::RemotelyPurged { .. }
    ) {
        return Ok(None);
    }
    let links = list_document_container_links(owner_db, doc_id)?;
    if !links.iter().any(|id| id == folder_id) {
        *moved_docs += 1;
        return Ok(None);
    }
    let recon =
        reconstruct_document_from_storage(owner_db, DOCUMENTS_APP_KIND, local_id, own_peer_id)?;
    Ok(Some(recon.doc))
}
