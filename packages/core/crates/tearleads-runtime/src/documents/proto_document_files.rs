//! `CheckDocumentFiles`: which files of a document this device has.

use tearleads_engine::blobs::BlobStorePort;
use tearleads_engine::sync::attachments::{local_file_key, seed_file_key};
use tearleads_proto::engine::v1::{
    CheckDocumentFilesRequest, CheckDocumentFilesResponse, CheckedDocumentFile, DocumentFileState,
};

use crate::cmd_errors::repo_err;
use crate::documents::commands_sessions::{RecordedFile, recorded_files};
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::proto_dispatch::{EngineDispatchCtx, EngineProtoError, require_non_empty};

pub(super) fn handle_check_document_files<H: EngineHostCallbacks>(
    ctx: &EngineDispatchCtx<'_, H>,
    request: &CheckDocumentFilesRequest,
) -> Result<CheckDocumentFilesResponse, EngineProtoError> {
    let local_id = require_non_empty(&request.local_id, "localId")?;
    let recorded = recorded_files(&mut HostStoragePort::new(ctx.host), local_id)
        .map_err(|err| EngineProtoError::from_cmd_err(repo_err(err)))?;
    let mut blobs = ctx
        .state
        .resolve_blob_encryption_raw(None)
        .and_then(|encryption| encryption.open_store(ctx.host))
        .map_err(EngineProtoError::from_cmd_err)?;
    let mut files = Vec::with_capacity(request.files.len());
    for file in &request.files {
        let slot_id = require_non_empty(&file.slot_id, "slotId")?;
        let content_sha256 = require_non_empty(&file.content_sha256, "contentSha256")?;
        let (state, storage_key) = check_file(&mut blobs, recorded.get(slot_id), content_sha256);
        files.push(CheckedDocumentFile {
            slot_id: slot_id.to_owned(),
            state: state.into(),
            storage_key,
        });
    }
    Ok(CheckDocumentFilesResponse { files })
}

/// Looks for the file under its recorded key. Without a record of this content, it can
/// still be here for another document, or from before.
fn check_file<B: BlobStorePort + ?Sized>(
    blobs: &mut B,
    recorded: Option<&RecordedFile>,
    content_sha256: &str,
) -> (DocumentFileState, Option<String>) {
    let own = recorded.filter(|file| file.content_sha256 == content_sha256);
    let keys = match own {
        Some(file) => vec![file.storage_key.clone()],
        None => vec![
            local_file_key(content_sha256),
            seed_file_key(content_sha256),
        ],
    };
    let mut is_unreadable = false;
    for key in keys {
        match blobs.open_byte_source(&key) {
            Ok(Some(_)) => return (DocumentFileState::Held, Some(key)),
            Ok(None) => {}
            Err(_) => is_unreadable = true,
        }
    }
    let state = if is_unreadable {
        DocumentFileState::Unreadable
    } else if recorded.is_some_and(|file| is_gone(blobs, &file.storage_key)) {
        // Also if the slot had an older file: the sync fetches a file by itself only for
        // a slot without a record.
        DocumentFileState::Lost
    } else {
        DocumentFileState::NotYetHere
    };
    (state, None)
}

fn is_gone<B: BlobStorePort + ?Sized>(blobs: &mut B, storage_key: &str) -> bool {
    matches!(blobs.open_byte_source(storage_key), Ok(None))
}

#[cfg(test)]
#[path = "tests_proto_document_files.rs"]
mod tests;
