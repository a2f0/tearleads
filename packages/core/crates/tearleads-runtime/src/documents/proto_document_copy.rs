//! `CopyDocument`: a new document with the content of another one, for "Save a
//! copy to…". It belongs to the account that copies, and only this device has it
//! until the sync sends it.

use tearleads_client::repos::attachments::{
    AttachmentBlobProjectionRecord, list_attachment_blob_projections,
};
use tearleads_client::repos::containers::get_container;
use tearleads_core::canonical::StringMap;
use tearleads_engine::blobs::BlobStorePort;
use tearleads_engine::crdt::document_shape::{DocumentAttachment, RawFieldValue};
use tearleads_engine::editing::{EditingError, can_write_effective_access_level};
use tearleads_engine::sync::attachments::{intact_file_length, local_file_key};
use tearleads_engine::sync::document_write::random_uuid_v4;
use tearleads_proto::engine::v1::{CopyDocumentRequest, CopyDocumentResponse};
use zeroize::Zeroizing;

use crate::cmd_errors::{repo_err, rng_err};
use crate::documents::commands_documents::{
    SaveDocumentCoreInput, read_document_core, save_document_core,
};
use crate::documents::commands_sessions_parse::map_editing_error;
use crate::documents::proto_documents_mutations::finish_save;
use crate::host_bridge::{EngineHostCallbacks, HostRng, HostStoragePort, format_epoch_ms_iso};
use crate::proto_dispatch::{
    EngineDispatchCtx, EngineProtoError, require_non_empty, validate_opt_non_empty,
};

type CmdError = (&'static str, String);

pub(super) fn handle_copy_document<H: EngineHostCallbacks>(
    ctx: &mut EngineDispatchCtx<'_, H>,
    request: &CopyDocumentRequest,
) -> Result<CopyDocumentResponse, EngineProtoError> {
    let source_local_id = require_non_empty(&request.source_local_id, "sourceLocalId")?;
    let container_id = require_non_empty(&request.container_id, "containerId")?;
    let runtime_seed = require_non_empty(&request.runtime_peer_seed, "runtimePeerSeed")?;
    let user_id = validate_opt_non_empty(request.user_id.as_deref(), "userId")?;
    copy_document(ctx, source_local_id, container_id, runtime_seed, user_id)
        .map_err(EngineProtoError::from_cmd_err)
}

fn copy_document<H: EngineHostCallbacks>(
    ctx: &mut EngineDispatchCtx<'_, H>,
    source_local_id: &str,
    container_id: &str,
    runtime_seed: &str,
    user_id: Option<&str>,
) -> Result<CopyDocumentResponse, CmdError> {
    ensure_writable_folder(ctx.host, container_id)?;
    let source = read_document_core(ctx.host, source_local_id)?;
    let local_id = random_uuid_v4(&mut HostRng::new(ctx.host)).map_err(rng_err)?;
    let files = copy_files(ctx, source_local_id, &local_id, source.attachments)?;
    let text = Zeroizing::new(source.text);
    let fields =
        StringMap::from_pairs(
            source
                .fields
                .into_iter()
                .filter_map(|(key, value)| match value {
                    RawFieldValue::String(value) => Some((key, Some(value))),
                    _ => None,
                }),
        );
    let rows: Vec<(String, StringMap<String>)> = source
        .rows
        .into_iter()
        .map(|row| (row.id, row.fields))
        .collect();
    let (update_id, summary) = save_document_core(
        ctx.host,
        ctx.state,
        &SaveDocumentCoreInput {
            local_id: &local_id,
            runtime_seed,
            user_id,
            document_id: None,
            container_id: Some(container_id),
            organization_id: None,
            document_kind: &source.document_kind,
            icon: None,
            effective_access_level: None,
            text: Some(&text),
            fields: Some(&fields),
            rows: &rows,
            attachments: &files.attachments,
            attachments_meta: &files.rows,
            encryption: None,
        },
    )?;
    Ok(CopyDocumentResponse {
        saved: Some(finish_save(ctx, &local_id, update_id, summary)),
        skipped_attachment_names: files.skipped_names,
    })
}

/// The copy is the user's own, so it needs a folder that they may write to.
fn ensure_writable_folder<H: EngineHostCallbacks>(
    host: &H,
    container_id: &str,
) -> Result<(), CmdError> {
    let folder = get_container(&mut HostStoragePort::new(host), container_id).map_err(repo_err)?;
    let refusal = match folder {
        Some(folder) if can_write_effective_access_level(&folder.effective_access_level) => {
            return Ok(());
        }
        Some(_) => EditingError::ReadOnlyAccess(container_id.to_owned()),
        None => EditingError::ContainerNotFound(container_id.to_owned()),
    };
    Err(map_editing_error(&refusal))
}

#[derive(Default)]
struct CopiedFiles {
    attachments: Vec<DocumentAttachment>,
    /// Without a blob ID, so each file is uploaded for the copy.
    rows: Vec<AttachmentBlobProjectionRecord>,
    /// The files that this device does not have, or only damaged. The copy goes
    /// without them, because it could never send them.
    skipped_names: Vec<String>,
}

/// The attachments of the copy. They name the same local files as the source's.
fn copy_files<H: EngineHostCallbacks>(
    ctx: &EngineDispatchCtx<'_, H>,
    source_local_id: &str,
    local_id: &str,
    entries: Vec<DocumentAttachment>,
) -> Result<CopiedFiles, CmdError> {
    let mut files = CopiedFiles::default();
    if entries.is_empty() {
        return Ok(files);
    }
    let held =
        list_attachment_blob_projections(&mut HostStoragePort::new(ctx.host), source_local_id)
            .map_err(repo_err)?;
    let mut blobs = ctx
        .state
        .blob_encryption
        .as_ref()
        .map(|encryption| encryption.open_store(ctx.host))
        .transpose()?;
    let now_iso = format_epoch_ms_iso(ctx.host.now_ms());
    for entry in entries {
        let Some((storage_key, byte_length)) = blobs
            .as_mut()
            .and_then(|blobs| find_file(blobs, &held, &entry))
        else {
            files.skipped_names.push(entry.name);
            continue;
        };
        let slot_id = random_uuid_v4(&mut HostRng::new(ctx.host)).map_err(rng_err)?;
        files.rows.push(AttachmentBlobProjectionRecord {
            local_id: local_id.to_owned(),
            slot_id: slot_id.clone(),
            blob_id: None,
            storage_key,
            mime_type: entry.mime_type.clone(),
            byte_length: i64::try_from(byte_length).unwrap_or(i64::MAX),
            content_sha256: entry.content_sha256.clone(),
            updated_at: now_iso.clone(),
            detached_at: None,
        });
        files.attachments.push(DocumentAttachment {
            slot_id,
            byte_length,
            ..entry
        });
    }
    Ok(files)
}

/// The key and the length of the file that `entry` names. The row of its slot can
/// name another file, and then the right one may still be there from before.
fn find_file<B: BlobStorePort + ?Sized>(
    blobs: &mut B,
    held: &[AttachmentBlobProjectionRecord],
    entry: &DocumentAttachment,
) -> Option<(String, u64)> {
    let of_slot = held
        .iter()
        .find(|row| row.slot_id == entry.slot_id)
        .map(|row| row.storage_key.clone());
    let keys = of_slot
        .into_iter()
        .chain([local_file_key(&entry.content_sha256)]);
    for key in keys {
        if let Some(byte_length) = intact_file_length(blobs, &key, &entry.content_sha256) {
            return Some((key, byte_length));
        }
    }
    None
}

#[cfg(test)]
#[path = "tests_proto_document_copy.rs"]
mod tests;
