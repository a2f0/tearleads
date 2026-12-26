//! The copy of a system folder that this device made before it knew the account's folder.

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::containers::{ContainerRecord, get_container, upsert_container};
use tearleads_client::repos::intent_ops::get_local_intent;
use tearleads_client::repos::intents::LocalIntentLane;

use super::error::EditingError;
use super::session_types::can_write_effective_access_level;
use crate::sync::local_root_reconcile::{FoldTarget, fold_local_container};

/// A system folder that only this device has.
pub(super) struct LocalCopy {
    record: ContainerRecord,
    /// Its upload waits or is on its way, under the role it has now.
    is_queued: bool,
}

/// Reads the folder `id`, if it is such a copy and belongs to the organization or to none yet.
///
/// # Errors
/// Returns [`EditingError`] on SQLite error.
pub(super) fn find_local_copy<S: StoragePort + ?Sized>(
    storage: &mut S,
    id: &str,
    organization_id: &str,
) -> Result<Option<LocalCopy>, EditingError> {
    let found = get_container(storage, id)?.filter(|it| {
        it.server_created_at.is_none()
            && it.metadata_document_id.is_none()
            && it
                .system_slot
                .as_deref()
                .is_some_and(|slot| !slot.is_empty())
            && (it.organization_id.is_empty() || it.organization_id == organization_id)
    });
    let Some(record) = found else {
        return Ok(None);
    };
    let is_queued = get_local_intent(storage, LocalIntentLane::ContainerCreate, id)?.is_some();
    Ok(Some(LocalCopy { record, is_queued }))
}

impl LocalCopy {
    /// The copy as the folder for `system_slot` under `parent_id`, which has none. One whose
    /// upload is queued keeps the role it has: a second folder would be worse.
    ///
    /// # Errors
    /// Returns [`EditingError`] on SQLite error.
    pub(super) fn take_role<S: StoragePort + ?Sized>(
        &self,
        storage: &mut S,
        parent_id: &str,
        system_slot: &str,
        now_iso: &str,
    ) -> Result<Option<ContainerRecord>, EditingError> {
        if self.record.parent_id.as_deref() != Some(parent_id) {
            return Ok(None);
        }
        let mut record = self.record.clone();
        if !self.is_queued {
            record.system_slot = Some(system_slot.to_owned());
            now_iso.clone_into(&mut record.local_updated_at);
            upsert_container(storage, &record)?;
        }
        Ok(Some(record))
    }

    /// Moves what the copy holds into `owner`, the account's folder with a proven role, and
    /// removes the copy. Returns whether it did.
    ///
    /// # Errors
    /// Returns [`EditingError`] on SQLite error, and nothing has moved then.
    pub(super) fn fold_into<S: StoragePort + ?Sized>(
        &self,
        storage: &mut S,
        owner: &ContainerRecord,
        now_iso: &str,
    ) -> Result<bool, EditingError> {
        if self.is_queued
            || owner.server_created_at.is_none()
            || !can_write_effective_access_level(&owner.effective_access_level)
        {
            return Ok(false);
        }
        let into = FoldTarget {
            container_id: &owner.id,
            organization_id: &owner.organization_id,
            verified: None,
            root_proof: None,
            place: None,
        };
        fold_local_container(storage, &self.record.id, &into, now_iso)?;
        Ok(true)
    }
}

#[cfg(test)]
#[path = "local_copies_tests.rs"]
mod tests;
