//! Brings documents that wait for a system folder home once the device has it, and what is in
//! the copy that this device made before.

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
use super::local_copies::find_local_copy;
use super::session_types::DOCUMENTS_APP_KIND;

/// Idempotently finds, creates, or promotes a system container for
/// `(organization_id, parent_id, system_slot)`, preferring remote-backed folders
/// over local-only copies (`#3946`), and moves there what was held because
/// another folder only claimed the role. The copy that `input` names takes the role or
/// folds into the folder that has it, unless that folder's role is not proven yet.
///
/// # Errors
/// Returns [`EditingError`] on invalid slot/parent/org or SQLite error.
pub fn ensure_system_container<S: StoragePort + ?Sized>(
    storage: &mut S,
    rng: &mut dyn RngPort,
    input: &EnsureSystemContainerInput<'_>,
) -> Result<EnsureSystemContainerResult, EditingError> {
    ensure_system_container_with_signer(storage, rng, input, None)
}

/// Like [`ensure_system_container`], deriving HKDF peer IDs and embedding a
/// signed `PeerClaim` on metadata backfills when `claim_signer` is provided.
///
/// # Errors
/// As for [`ensure_system_container`].
pub fn ensure_system_container_with_signer<S: StoragePort + ?Sized>(
    storage: &mut S,
    rng: &mut dyn RngPort,
    input: &EnsureSystemContainerInput<'_>,
    claim_signer: Option<&crate::sync::peer_claim::PeerClaimSigner>,
) -> Result<EnsureSystemContainerResult, EditingError> {
    let copy = match input.local_copy_id {
        Some(id) => find_local_copy(storage, id, input.organization_id)?,
        None => None,
    };
    let mut result =
        find_or_create_system_container(storage, rng, input, copy.as_ref(), claim_signer)?;
    let Some(owner) = get_container(storage, &result.container.id)? else {
        return Ok(result);
    };
    if owner.server_created_at.is_some()
        && (find_container_role_claim(storage, &owner.id)?.is_some()
            || !is_container_identity_proven(storage, &owner)?)
    {
        return Ok(result);
    }
    result.documents_moved = release_held_documents(
        storage,
        rng,
        &SystemFolder {
            container_id: &owner.id,
            organization_id: input.organization_id,
            system_slot: input.system_slot.trim(),
        },
        input.now_iso,
    )?;
    if let Some(copy) = copy {
        result.documents_moved |= copy.fold_into(storage, &owner, input.now_iso)?;
    }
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
pub fn release_held_documents<S: StoragePort + ?Sized>(
    storage: &mut S,
    rng: &mut dyn RngPort,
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
