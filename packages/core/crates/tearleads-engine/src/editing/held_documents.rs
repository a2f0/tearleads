//! Brings documents that wait for a system folder home once the device has it.

use tearleads_client::ports::{RngPort, StoragePort};
use tearleads_client::repos::container_roles::{
    find_container_role_claim, is_container_identity_proven,
};
use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::refuted_container_roles::list_documents_held_for_role;

use super::container_mutations::{
    EnsureSystemContainerInput, EnsureSystemContainerResult, find_or_create_system_container,
};
use super::document_relink::{RelinkDocumentInput, relink_document};
use super::error::EditingError;
use super::session_types::DOCUMENTS_APP_KIND;

/// Idempotently finds, creates, or promotes a system container for
/// `(organization_id, parent_id, system_slot)`, preferring remote-backed folders
/// over local-only copies (`#3946`), and moves there what was held because
/// another folder only claimed the role.
///
/// # Errors
/// Returns [`EditingError`] on invalid slot/parent/org or SQLite error.
pub fn ensure_system_container<S: StoragePort + ?Sized, R: RngPort + ?Sized>(
    storage: &mut S,
    rng: &mut R,
    input: &EnsureSystemContainerInput<'_>,
) -> Result<EnsureSystemContainerResult, EditingError> {
    let mut result = find_or_create_system_container(storage, rng, input)?;
    let is_proven_owner = match get_container(storage, &result.container.id)? {
        Some(ref record) => {
            record.server_created_at.is_none()
                || (find_container_role_claim(storage, &record.id)?.is_none()
                    && is_container_identity_proven(storage, record)?)
        }
        None => false,
    };
    result.released_documents = is_proven_owner
        && release_held_documents(
            storage,
            rng,
            &SystemFolder {
                container_id: &result.container.id,
                organization_id: input.organization_id,
                system_slot: input.system_slot.trim(),
            },
            input.now_iso,
        )?;
    Ok(result)
}

/// The folder that really has a role.
#[derive(Debug, Clone, Copy)]
pub struct SystemFolder<'a> {
    /// The folder.
    pub container_id: &'a str,
    /// Organization that owns it.
    pub organization_id: &'a str,
    /// Its role.
    pub system_slot: &'a str,
}

/// Moves the unsent documents that wait for `folder`'s role into it. Returns
/// whether any can be sent now. One that cannot move stays held and visible,
/// and does not keep the folder from being used.
///
/// # Errors
/// Returns [`EditingError`] on SQLite error.
pub fn release_held_documents<S: StoragePort + ?Sized, R: RngPort + ?Sized>(
    storage: &mut S,
    rng: &mut R,
    folder: &SystemFolder<'_>,
    now_iso: &str,
) -> Result<bool, EditingError> {
    let mut is_any_released = false;
    for (local_id, waits_in) in list_documents_held_for_role(
        storage,
        DOCUMENTS_APP_KIND,
        folder.organization_id,
        folder.system_slot,
    )? {
        if waits_in == folder.container_id {
            continue;
        }
        let moved = relink_document(
            storage,
            rng,
            &RelinkDocumentInput {
                local_id: Some(&local_id),
                document_id: None,
                target_container_id: Some(folder.container_id),
                source_container_id: Some(&waits_in),
                add_container_ids: &[],
                remove_container_ids: &[],
                replace_linked_containers: false,
                now_iso,
            },
        );
        is_any_released |= moved.is_ok();
    }
    Ok(is_any_released)
}
