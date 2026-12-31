//! Document mutation, record construction, and attachment-projection parsing
//! helpers for `tearleads-engine-wasm`.

use tearleads_core::canonical::StringMap;

use loro::LoroDoc;
use tearleads_client::ports::BulkCryptoPort as _;
use tearleads_client::repos::attachments::AttachmentBlobProjectionRecord;
use tearleads_client::repos::documents::{
    DocumentRecord, DocumentSyncFailure, replace_document_container_links, upsert_document,
};
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, PartialVersionRange, append_history_updates,
};
use tearleads_client::repos::run_in_savepoint;
use tearleads_engine::blobs::{BlobStorePort as _, PureRustBulkCrypto};
use tearleads_engine::crdt::document_shape::{
    DocumentAttachment, DocumentRowAttribution, add_document_attachments, set_document_text,
    upsert_document_row, write_structured_fields,
};
use tearleads_engine::materializer::{
    DocumentMaterializationInput, DocumentMaterializationSummary, materialize_document_projections,
};
use tearleads_engine::sync::hex_lower;
use zeroize::Zeroize as _;

use crate::backup::commands_backup::HostEncryptedBlobStore;
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::session_state::WasmEngineState;

pub(crate) fn build_queued_history_update(
    local_id: &str,
    update_id: &str,
    update_b64: String,
    start_vv_b64: Option<String>,
    end_vv_b64: String,
    now_iso: String,
) -> DocumentHistoryUpdate {
    DocumentHistoryUpdate {
        id: format!("local:{update_id}"),
        app_kind: "documents".to_owned(),
        local_id: local_id.to_owned(),
        update_data: update_b64,
        created_at: now_iso,
        state: HistoryUpdateState::QueuedLocal {
            update_id: update_id.to_owned(),
            partial: Some(PartialVersionRange {
                start_version_vector: start_vv_b64.unwrap_or_default(),
                end_version_vector: end_vv_b64,
            }),
            rekey_count: 0,
        },
    }
}

pub(crate) fn build_doc_record_core(
    local_id: &str,
    document_id: Option<String>,
    effective_access_level: Option<&str>,
    existing: Option<&DocumentRecord>,
    new_row_salt: Option<String>,
    end_vv: &str,
    now_iso: &str,
) -> DocumentRecord {
    if let Some(prev) = existing {
        let mut next = prev.clone();
        if next.document_id.is_none() {
            next.document_id = document_id;
        }
        if next.pending_base_version.is_some() {
            next.pending_base_version = Some(end_vv.to_owned());
        }
        end_vv.clone_into(&mut next.snapshot_end_version);
        now_iso.clone_into(&mut next.updated_at);
        return next;
    }
    DocumentRecord {
        app_kind: "documents".to_owned(),
        local_id: local_id.to_owned(),
        document_id,
        access_epoch: 1,
        access_state_hash: None,
        effective_access_level: effective_access_level.unwrap_or("admin").to_owned(),
        last_commit_lsn: None,
        pending_base_version: None,
        pull_continuation: None,
        peer_salt: new_row_salt,
        committed_version: None,
        recovery_generation: 0,
        recovery_document_id: None,
        snapshot_end_version: end_vv.to_owned(),
        restored_from_backup: false,
        sync_failure: DocumentSyncFailure::None,
        updated_at: now_iso.to_owned(),
    }
}

pub(crate) struct SaveDocumentMutations<'a> {
    pub(crate) text: Option<&'a str>,
    pub(crate) fields: Option<&'a tearleads_core::canonical::StringMap<Option<String>>>,
    pub(crate) rows: &'a [(String, StringMap<String>)],
    pub(crate) attachments: &'a [DocumentAttachment],
    pub(crate) user_id: &'a str,
}

pub(crate) fn apply_document_mutations_core(
    doc: &LoroDoc,
    mutations: &SaveDocumentMutations<'_>,
    now_iso: &str,
) -> Result<(), (&'static str, String)> {
    if let Some(text) = mutations.text {
        set_document_text(doc, text).map_err(crate::cmd_errors::crdt_err)?;
    }
    if let Some(fields) = mutations.fields
        && !fields.is_empty()
    {
        write_structured_fields(doc, fields).map_err(crate::cmd_errors::crdt_err)?;
    }
    if !mutations.rows.is_empty() {
        let attr = DocumentRowAttribution {
            user_id: mutations.user_id.to_owned(),
            at: now_iso.to_owned(),
        };
        for (row_id, cells) in mutations.rows {
            upsert_document_row(doc, row_id, cells, &attr).map_err(crate::cmd_errors::crdt_err)?;
        }
    }
    if !mutations.attachments.is_empty() {
        add_document_attachments(doc, mutations.attachments)
            .map_err(crate::cmd_errors::crdt_err)?;
    }
    Ok(())
}

fn verify_attachment_blobs_in_store<H: EngineHostCallbacks>(
    blobs: &mut HostEncryptedBlobStore<'_, H>,
    projections: &[AttachmentBlobProjectionRecord],
) -> Result<(), (&'static str, String)> {
    for att in projections {
        let Some(mut plain) = blobs
            .read_blob(&att.storage_key)
            .map_err(crate::cmd_errors::blob_err)?
        else {
            return Err((
                "not_found",
                format!(
                    "attachment blob '{}' must be stored via writeBlob before linking",
                    att.storage_key
                ),
            ));
        };
        let actual_len = i64::try_from(plain.len()).unwrap_or(i64::MAX);
        let actual_sha = hex_lower(&PureRustBulkCrypto.sha256(&plain));
        plain.zeroize();
        if actual_len != att.byte_length {
            return Err((
                "integrity_error",
                format!(
                    "attachment '{}' byteLength {} does not match stored blob length {}",
                    att.storage_key, att.byte_length, actual_len
                ),
            ));
        }
        if actual_sha != att.content_sha256 {
            return Err((
                "integrity_error",
                format!(
                    "attachment '{}' contentSha256 does not match stored blob digest",
                    att.storage_key
                ),
            ));
        }
    }
    Ok(())
}

/// Verifies every locally-stored attachment projection (`storageKey` present)
/// using either the installed session blob key or an explicit raw override.
pub(crate) fn verify_attachment_blobs_raw<H: EngineHostCallbacks>(
    host: &H,
    state: &WasmEngineState,
    encryption: Option<(&[u8], &str)>,
    projections: &[AttachmentBlobProjectionRecord],
) -> Result<(), (&'static str, String)> {
    if projections.is_empty() {
        return Ok(());
    }
    let mut blobs = state
        .resolve_blob_encryption_raw(encryption)?
        .open_store(host)?;
    verify_attachment_blobs_in_store(&mut blobs, projections)
}

pub(crate) struct PersistSavedDocumentInput<'a> {
    pub(crate) doc: &'a LoroDoc,
    pub(crate) doc_record: &'a DocumentRecord,
    pub(crate) history_update: &'a DocumentHistoryUpdate,
    pub(crate) attachments_meta: &'a [AttachmentBlobProjectionRecord],
    pub(crate) effective_primary: Option<&'a str>,
    pub(crate) container_id: Option<&'a str>,
    pub(crate) existing_links: &'a [String],
    pub(crate) organization_id: Option<&'a str>,
    pub(crate) icon: Option<&'a str>,
    pub(crate) now_iso: &'a str,
}

pub(crate) fn persist_saved_document<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    input: &PersistSavedDocumentInput<'_>,
) -> Result<DocumentMaterializationSummary, (&'static str, String)> {
    let local_id = input.doc_record.local_id.as_str();
    run_in_savepoint(storage, "engine_wasm_save_doc", |tx| {
        let _ = upsert_document(tx, input.doc_record)?;
        if let Some(cid) = input.container_id {
            let mut links = input.existing_links.to_vec();
            if !links.iter().any(|existing_cid| existing_cid == cid) {
                links.push(cid.to_owned());
            }
            let link_refs: Vec<&str> = links.iter().map(String::as_str).collect();
            replace_document_container_links(tx, local_id, &link_refs, input.now_iso)?;
        }
        let mat = materialize_document_projections(
            tx,
            input.doc,
            &DocumentMaterializationInput {
                local_id,
                document_id: input.doc_record.document_id.as_deref(),
                container_id: input.effective_primary,
                organization_id: input.organization_id,
                icon: input.icon,
                updated_at: input.now_iso,
            },
        )?;
        append_history_updates(tx, std::slice::from_ref(input.history_update))?;
        tearleads_engine::editing::persist_attachment_projections_in_tx(
            tx,
            input.doc,
            local_id,
            input.attachments_meta,
            input.now_iso,
        )?;
        Ok(mat)
    })
    .map_err(crate::cmd_errors::repo_err)
}

pub(crate) struct ReadDocumentCoreOutput {
    pub(crate) document_kind: String,
    pub(crate) text: String,
    pub(crate) fields: Vec<(
        String,
        tearleads_engine::crdt::document_shape::RawFieldValue,
    )>,
    pub(crate) rows: Vec<tearleads_engine::crdt::document_shape::DocumentRow>,
    pub(crate) attachments: Vec<DocumentAttachment>,
    pub(crate) version_vector: String,
}

pub(crate) fn read_document_core<H: EngineHostCallbacks>(
    host: &H,
    local_id: &str,
) -> Result<ReadDocumentCoreOutput, (&'static str, String)> {
    let mut storage = HostStoragePort::new(host);
    let Some(existing) =
        tearleads_client::repos::documents::get_document(&mut storage, "documents", local_id)
            .map_err(crate::cmd_errors::repo_err)?
    else {
        return Err(("not_found", format!("document '{local_id}' not found")));
    };
    if matches!(
        existing.sync_failure,
        DocumentSyncFailure::RemotelyPurged { .. }
    ) {
        return Err((
            "document_remotely_purged",
            format!("cannot read terminally purged document '{local_id}'"),
        ));
    }
    let rec = tearleads_engine::sync::tail_settlement::reconstruct_document_from_storage(
        &mut storage,
        "documents",
        local_id,
        1,
    )
    .map_err(crate::cmd_errors::crdt_err)?;
    let doc = &rec.doc;
    Ok(ReadDocumentCoreOutput {
        document_kind: tearleads_engine::crdt::document_shape::read_document_kind(doc),
        text: tearleads_engine::crdt::document_shape::read_document_text(doc),
        fields: tearleads_engine::crdt::document_shape::read_raw_structured_fields(doc)
            .into_sorted_vec(),
        rows: tearleads_engine::crdt::document_shape::list_document_rows(doc),
        attachments: tearleads_engine::crdt::document_shape::list_document_attachments(doc),
        version_vector: tearleads_engine::crdt::encode_version_vector(doc),
    })
}
