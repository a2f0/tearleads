//! Durable removed-attachment-slot sighting persistence
//! (`document_recorded_attachment_slots`) for
//! [`crate::sync::runner::executor::DefaultSyncLaneExecutor`].

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::document_runtime::{forget_attachment_slots, record_attachment_slots};
use tearleads_client::subsystems::documents::RemovedSlotSightingWrite;

use crate::sync::SyncError;

/// Persists durable sighting writes returned by removed-slot detach
/// reconciliation into `document_recorded_attachment_slots` so detach progress
/// survives restarts.
pub(in crate::sync) fn persist_detach_sighting_writes<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    document_id: &str,
    writes: &[(String, RemovedSlotSightingWrite)],
    now_iso: &str,
) -> Result<(), SyncError> {
    let mut to_record = Vec::new();
    let mut to_forget = Vec::new();
    for (slot_id, write) in writes {
        match write {
            RemovedSlotSightingWrite::Record => to_record.push(slot_id.clone()),
            RemovedSlotSightingWrite::Forget => to_forget.push(slot_id.clone()),
            RemovedSlotSightingWrite::Keep => {}
        }
    }
    if !to_record.is_empty() {
        let _ = record_attachment_slots(
            storage,
            app_kind,
            local_id,
            document_id,
            &to_record,
            now_iso,
        )?;
    }
    if !to_forget.is_empty() {
        let _ = forget_attachment_slots(storage, app_kind, local_id, &to_forget)?;
    }
    Ok(())
}
