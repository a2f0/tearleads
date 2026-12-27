//! Local documents whose first edits are held back until a file is attached.
//!
//! The import that holds a document back also releases it. If it ends before
//! that, because the app closed for example, nothing else would: the document
//! is sent only once its updates are queued. So a hold has a longest duration.

use tearleads_client::ports::{RngPort, StoragePort};
use tearleads_client::repos::documents::get_document;
use tearleads_client::repos::history::has_queued_history_updates;

use crate::crdt::{empty_version_vector, encode_version_vector};
use crate::materializer::SearchIndexMode;
use crate::sync::tail_settlement::reconstruct_document_from_storage;

use super::error::EditingError;
use super::session_refresh::{DeltaPersistInput, persist_session_delta};

/// How long a document waits for its file. An import that takes longer loses
/// nothing: its document is sent first, and the file follows once attached.
pub const MAX_BIRTH_HOLD_MS: u64 = 2 * 60 * 1000;

/// Queues everything that the local document `local_id` holds back, as one
/// update. Returns `false` if it holds nothing back.
///
/// The document keeps its modification time, since its content does not change.
///
/// # Errors
/// Returns [`EditingError`] if its history cannot be read or the update saved.
pub fn release_held_birth<S: StoragePort + ?Sized, R: RngPort + ?Sized>(
    storage: &mut S,
    rng: &mut R,
    app_kind: &str,
    local_id: &str,
) -> Result<bool, EditingError> {
    let Some(record) = get_document(storage, app_kind, local_id)? else {
        return Ok(false);
    };
    let nothing_sent = empty_version_vector();
    if record.document_id.is_some()
        || record.pending_base_version.as_deref() != Some(nothing_sent.as_str())
        || has_queued_history_updates(storage, app_kind, local_id)?
    {
        return Ok(false);
    }
    // No edit is made here, so no operation ever carries this peer id.
    let doc = reconstruct_document_from_storage(storage, app_kind, local_id, 1)?.doc;
    let current_vv = encode_version_vector(&doc);
    let released = persist_session_delta(
        storage,
        rng,
        &DeltaPersistInput {
            doc: &doc,
            app_kind,
            local_id,
            container_id: None,
            organization_id: None,
            pending_base_version: &nothing_sent,
            last_durable_version: &current_vv,
            unsaved_local_edits: false,
            effective_defer: false,
            search_index_mode: SearchIndexMode::Immediate,
            attachment_projections: &[],
            now_iso: &record.updated_at,
        },
    )?;
    Ok(released.queued_update_id.is_some())
}
