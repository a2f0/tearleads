//! Atomic SQLite creation and initial loading helpers for
//! [`super::session::DocumentSession`].

use loro::LoroDoc;
use tearleads_client::ports::{RngPort, StoragePort};
use tearleads_client::repos::documents::{
    DocumentRecord, DocumentSyncFailure, get_document_projection, list_document_container_links,
    replace_document_container_links, upsert_document,
};
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, PartialVersionRange, SettledTailOrigin,
    append_history_updates, has_queued_history_updates,
};
use tearleads_client::repos::run_in_savepoint;
use zeroize::Zeroize as _;

use crate::crdt::document_shape::{
    initialize_document_kind, set_document_text, upsert_document_row, write_seed_tag,
    write_structured_fields,
};
use crate::crdt::{
    create_document_with_peer_id, empty_version_vector, encode_base64, encode_version_vector,
    export_updates_since, satisfies_version_vector,
};
use crate::materializer::{
    DocumentMaterializationInput, ProjectionSliceChanges, materialize_document_projections,
};
use crate::sync::document_write::random_uuid_v4;
use crate::sync::tail_settlement::reconstruct_document_from_storage;

use super::error::EditingError;
use super::session_types::{
    DOCUMENTS_APP_KIND, OpenDocumentSessionOptions, normalize_effective_access_level,
    read_stored_document_icon, write_stored_document_icon,
};

pub(super) struct CreatedSessionParts {
    pub loaded: LoadedSessionParts,
    pub queued_update_id: Option<String>,
    pub slice_changes: ProjectionSliceChanges,
}

pub(super) struct HistoryRowSpec<'a> {
    pub app_kind: &'a str,
    pub local_id: &'a str,
    pub start_vv: &'a str,
    pub end_vv: &'a str,
    pub defer_sync: bool,
    pub now_iso: &'a str,
}

pub(super) fn build_history_row<R: RngPort + ?Sized>(
    rng: &mut R,
    delta: &mut Vec<u8>,
    spec: &HistoryRowSpec<'_>,
) -> Result<(Option<DocumentHistoryUpdate>, Option<String>), EditingError> {
    if delta.is_empty() {
        return Ok((None, None));
    }
    let update_b64 = encode_base64(delta);
    delta.zeroize();
    let row_uuid = random_uuid_v4(rng)?;
    if spec.defer_sync {
        Ok((
            Some(DocumentHistoryUpdate {
                id: format!("local:{row_uuid}"),
                app_kind: spec.app_kind.to_owned(),
                local_id: spec.local_id.to_owned(),
                update_data: update_b64,
                created_at: spec.now_iso.to_owned(),
                state: HistoryUpdateState::SettledTail {
                    origin: SettledTailOrigin::Local,
                    rekey_count: 0,
                },
            }),
            None,
        ))
    } else {
        Ok((
            Some(DocumentHistoryUpdate {
                id: format!("local:{row_uuid}"),
                app_kind: spec.app_kind.to_owned(),
                local_id: spec.local_id.to_owned(),
                update_data: update_b64,
                created_at: spec.now_iso.to_owned(),
                state: HistoryUpdateState::QueuedLocal {
                    update_id: row_uuid.clone(),
                    partial: Some(PartialVersionRange {
                        start_version_vector: spec.start_vv.to_owned(),
                        end_version_vector: spec.end_vv.to_owned(),
                    }),
                    rekey_count: 0,
                },
            }),
            Some(row_uuid),
        ))
    }
}

fn build_initial_session_doc(
    options: &OpenDocumentSessionOptions,
) -> Result<LoroDoc, EditingError> {
    let doc = create_document_with_peer_id(options.peer_id)?;
    initialize_document_kind(&doc, &options.document_kind)?;
    if let Some(ref text) = options.initial_text
        && !text.is_empty()
    {
        set_document_text(&doc, text)?;
    }
    if !options.initial_fields.is_empty() {
        let patch = tearleads_core::canonical::StringMap::from_pairs(
            options
                .initial_fields
                .iter()
                .map(|(k, v)| (k.clone(), Some(v.clone()))),
        );
        write_structured_fields(&doc, &patch)?;
    }
    for (row_id, fields, attr) in &options.initial_rows {
        upsert_document_row(&doc, row_id, fields, attr)?;
    }
    if let Some(ref icon) = options.initial_icon {
        let _ = write_stored_document_icon(&doc, Some(icon))?;
    }
    if let Some(ref seed_tag) = options.initial_seed_tag {
        write_seed_tag(&doc, seed_tag)?;
    }
    Ok(doc)
}

fn build_initial_document_record(
    options: &OpenDocumentSessionOptions,
    pending_base_version: &str,
    end_vv: &str,
) -> DocumentRecord {
    DocumentRecord {
        app_kind: options.app_kind.clone(),
        local_id: options.local_id.clone(),
        document_id: options.document_id.clone(),
        access_epoch: 1,
        access_state_hash: None,
        effective_access_level: normalize_effective_access_level(&options.effective_access_level)
            .to_owned(),
        last_commit_lsn: None,
        pending_base_version: Some(pending_base_version.to_owned()),
        pull_continuation: None,
        peer_salt: options.peer_salt.clone(),
        committed_version: None,
        recovery_generation: 0,
        recovery_document_id: None,
        snapshot_end_version: end_vv.to_owned(),
        restored_from_backup: false,
        sync_failure: DocumentSyncFailure::None,
        updated_at: options.now_iso.clone(),
    }
}

fn maybe_embed_initial_peer_claim<R: RngPort + ?Sized>(
    doc: &LoroDoc,
    rng: &mut R,
    options: &OpenDocumentSessionOptions,
) -> Result<(), EditingError> {
    if let (Some(signer), Some(salt), Some(scope_doc_id)) = (
        options.peer_claim_signer.as_ref(),
        options.peer_salt.as_deref(),
        crate::sync::peer_claim::resolve_peer_claim_document_id(
            &options.app_kind,
            &options.local_id,
            options.document_id.as_deref(),
            None,
        ),
    ) && crate::sync::peer_claim::ensure_peer_claim_in_doc(
        doc,
        rng,
        options.peer_id,
        &scope_doc_id,
        salt,
        signer,
        &options.now_iso,
    )? {
        doc.commit();
    }
    Ok(())
}

pub(super) fn create_and_persist_session<S: StoragePort + ?Sized, R: RngPort + ?Sized>(
    storage: &mut S,
    rng: &mut R,
    options: &OpenDocumentSessionOptions,
) -> Result<CreatedSessionParts, EditingError> {
    let doc = build_initial_session_doc(options)?;
    let empty_vv = empty_version_vector();
    let initial_vv = encode_version_vector(&doc);
    let has_birth_ops = !satisfies_version_vector(Some(&empty_vv), &initial_vv).unwrap_or(false);
    if has_birth_ops {
        maybe_embed_initial_peer_claim(&doc, rng, options)?;
    }
    let end_vv = encode_version_vector(&doc);
    let (history_row, queued_update_id) = if has_birth_ops {
        let mut birth_bytes = export_updates_since(&doc, None)?;
        build_history_row(
            rng,
            &mut birth_bytes,
            &HistoryRowSpec {
                app_kind: &options.app_kind,
                local_id: &options.local_id,
                start_vv: &empty_vv,
                end_vv: &end_vv,
                defer_sync: options.defer_initial_update,
                now_iso: &options.now_iso,
            },
        )?
    } else {
        (None, None)
    };

    let pending_base_version = if options.defer_initial_update {
        empty_vv
    } else {
        end_vv.clone()
    };

    let record = build_initial_document_record(options, &pending_base_version, &end_vv);

    let is_documents_app = options.app_kind == DOCUMENTS_APP_KIND;
    let icon = read_stored_document_icon(&doc);
    let link_key = record.document_id.as_deref().unwrap_or(&options.local_id);
    let existing_links = if is_documents_app {
        list_document_container_links(storage, link_key)?
    } else {
        Vec::new()
    };
    let effective_container = options
        .container_id
        .as_deref()
        .or_else(|| existing_links.first().map(String::as_str));

    let slice_changes = run_in_savepoint(storage, "doc_session_create", |tx| {
        let _ = upsert_document(tx, &record)?;
        let slice_changes = if is_documents_app {
            if let Some(cid) = options.container_id.as_deref() {
                let mut links = existing_links.clone();
                if !links.iter().any(|item| item == cid) {
                    links.push(cid.to_owned());
                }
                let link_refs: Vec<&str> = links.iter().map(String::as_str).collect();
                replace_document_container_links(tx, link_key, &link_refs, &options.now_iso)?;
            }
            materialize_document_projections(
                tx,
                &doc,
                &DocumentMaterializationInput {
                    local_id: &options.local_id,
                    document_id: record.document_id.as_deref(),
                    container_id: effective_container,
                    organization_id: options.organization_id.as_deref(),
                    icon: icon.as_deref(),
                    updated_at: &options.now_iso,
                },
            )?
            .slice_changes
        } else {
            ProjectionSliceChanges::default()
        };
        if let Some(ref row) = history_row {
            append_history_updates(tx, std::slice::from_ref(row))?;
        }
        Ok(slice_changes)
    })?;

    Ok(CreatedSessionParts {
        loaded: LoadedSessionParts {
            doc,
            record,
            container_id: effective_container.map(str::to_owned),
            organization_id: options.organization_id.clone(),
            pending_base_version,
            last_durable_version: end_vv,
            has_queued_updates: queued_update_id.is_some(),
        },
        queued_update_id,
        slice_changes,
    })
}

pub(super) struct LoadedSessionParts {
    pub doc: LoroDoc,
    pub record: DocumentRecord,
    pub container_id: Option<String>,
    pub organization_id: Option<String>,
    pub pending_base_version: String,
    pub last_durable_version: String,
    pub has_queued_updates: bool,
}

pub(super) fn load_existing_session_parts<S: StoragePort + ?Sized>(
    storage: &mut S,
    options: &OpenDocumentSessionOptions,
    record: DocumentRecord,
) -> Result<LoadedSessionParts, EditingError> {
    let reconstructed = reconstruct_document_from_storage(
        storage,
        &options.app_kind,
        &options.local_id,
        options.peer_id,
    )?;
    let current_vv = encode_version_vector(&reconstructed.doc);
    let pending_base_version = record
        .pending_base_version
        .clone()
        .unwrap_or_else(|| current_vv.clone());
    let has_queued_updates =
        has_queued_history_updates(storage, &options.app_kind, &options.local_id)?;
    let projection = get_document_projection(storage, &options.local_id)?;
    // Existing documents preserve their stored placement; never let open options
    // rewrite container_id/organization_id without a link update and placement intent.
    let container_id = projection.as_ref().and_then(|p| p.container_id.clone());
    let organization_id = projection.as_ref().and_then(|p| p.organization_id.clone());
    Ok(LoadedSessionParts {
        doc: reconstructed.doc,
        record,
        container_id,
        organization_id,
        pending_base_version,
        last_durable_version: current_vv,
        has_queued_updates,
    })
}
