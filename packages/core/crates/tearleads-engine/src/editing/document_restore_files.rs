//! Restoring a file that was replaced since. The note's entry changes only if
//! this device holds the old file, and in one step with the file's upload.
//! Otherwise the note would name a file that nobody has.

use loro::LoroDoc;
use tearleads_client::repos::attachments::AttachmentBlobProjectionRecord;

use crate::blobs::BlobStorePort;
use crate::crdt::document_shape::{DocumentAttachment, list_document_attachments};
use crate::sync::attachments::intact_file_length;

use super::super::error::EditingError;
use super::super::session_ops::replace_attachment_no_commit;

/// Puts the entries of `targets` back whose slot names another file by now, and
/// returns those whose file this device holds.
pub(super) fn restore_replaced_entries<B: BlobStorePort + ?Sized>(
    doc: &LoroDoc,
    mut blobs: Option<&mut B>,
    targets: &[DocumentAttachment],
) -> Result<Vec<DocumentAttachment>, EditingError> {
    let live = list_document_attachments(doc);
    let mut restored = Vec::new();
    for target in targets {
        let replaced = live.iter().any(|entry| {
            entry.slot_id == target.slot_id && entry.content_sha256 != target.content_sha256
        });
        if !replaced {
            continue;
        }
        // The length is the file's, because the fields of an entry merge one by one.
        if let Some(byte_length) = held_length(blobs.as_deref_mut(), &target.content_sha256) {
            let entry = DocumentAttachment {
                byte_length,
                ..target.clone()
            };
            let _ = replace_attachment_no_commit(doc, &entry)?;
            restored.push(entry);
        }
    }
    Ok(restored)
}

/// The file's length if it is there and undamaged, under the key of the recovery.
fn held_length<B: BlobStorePort + ?Sized>(
    blobs: Option<&mut B>,
    content_sha256: &str,
) -> Option<u64> {
    intact_file_length(blobs?, &local_file_key(content_sha256), content_sha256)
}

fn local_file_key(content_sha256: &str) -> String {
    format!("blob-local-{content_sha256}")
}

/// The rows of the restored files. Without a blob id, they wait for an upload.
pub(super) fn restored_file_rows(
    local_id: &str,
    restored: &[DocumentAttachment],
    now_iso: &str,
) -> Vec<AttachmentBlobProjectionRecord> {
    restored
        .iter()
        .map(|entry| AttachmentBlobProjectionRecord {
            local_id: local_id.to_owned(),
            slot_id: entry.slot_id.clone(),
            blob_id: None,
            storage_key: local_file_key(&entry.content_sha256),
            mime_type: entry.mime_type.clone(),
            byte_length: i64::try_from(entry.byte_length).unwrap_or(i64::MAX),
            content_sha256: entry.content_sha256.clone(),
            updated_at: now_iso.to_owned(),
            detached_at: None,
        })
        .collect()
}

#[cfg(test)]
#[path = "document_restore_files_tests.rs"]
mod tests;
