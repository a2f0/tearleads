//! The files that an edit attaches. They come with the edit and are stored right
//! before it, in one step, so nothing can take a file away before a row names it.

use tearleads_client::repos::attachments::AttachmentBlobProjectionRecord;
use tearleads_core::hash::sha256_bytes;
use tearleads_engine::crdt::document_shape::DocumentAttachment;
use tearleads_engine::sync::attachments::{local_file_key, queue_file_before_storing};
use tearleads_engine::sync::hex_lower;
use tearleads_proto::engine::v1::DocumentAttachmentEditInput;

use crate::backup::commands_backup::write_blob_with_encryption;
use crate::containers::proto_containers_recovery::usize_to_u64;
use crate::documents::proto_documents_encode::{RawAttachmentInput, decode_attachment_input_parts};
use crate::host_bridge::{EngineHostCallbacks, HostBlobStore, HostStoragePort};
use crate::proto_dispatch::EngineProtoError;
use crate::session_state::InstalledBlobEncryption;

/// The files of one edit, with the row of each.
#[derive(Default)]
pub(super) struct EditFiles<'r> {
    pub(super) rows: Vec<AttachmentBlobProjectionRecord>,
    contents: Vec<&'r [u8]>,
}

impl<'r> EditFiles<'r> {
    /// Takes `file` in and returns the entry that the document gets for it. The name,
    /// the length, and the digest are those of the bytes.
    pub(super) fn take(
        &mut self,
        local_id: &str,
        file: &'r DocumentAttachmentEditInput,
        now_iso: &str,
    ) -> Result<DocumentAttachment, EngineProtoError> {
        let content_sha256 = hex_lower(&sha256_bytes(&file.data));
        let (entry, row) = decode_attachment_input_parts(
            local_id,
            &RawAttachmentInput {
                slot_id: &file.slot_id,
                storage_key: Some(&local_file_key(&content_sha256)),
                blob_id: None,
                name: &file.name,
                mime_type: file.mime_type.as_deref(),
                byte_length: usize_to_u64(file.data.len()),
                content_sha256: &content_sha256,
            },
            now_iso,
        )?;
        self.rows.extend(row);
        self.contents.push(&file.data);
        Ok(entry)
    }

    /// Stores the files. One that is new here is queued for deletion first, in case
    /// that the document does not take the edit.
    pub(super) fn store<H: EngineHostCallbacks>(
        &self,
        host: &H,
        encryption: &InstalledBlobEncryption,
    ) -> Result<(), EngineProtoError> {
        for (row, bytes) in self.rows.iter().zip(&self.contents) {
            queue_file_before_storing(
                &mut HostStoragePort::new(host),
                &mut HostBlobStore::new(host),
                &row.storage_key,
            );
            write_blob_with_encryption(host, encryption, &row.storage_key, bytes)
                .map_err(EngineProtoError::from_cmd_err)?;
        }
        Ok(())
    }
}
