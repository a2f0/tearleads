//! A folder's role (`systemSlot`) and the document that holds its name come
//! only from its signed head. A listing is unsigned: it may name any shared
//! folder Trash or Contacts, and the app would then put private notes there.
//! The same holds for the parent of a folder once its head was read here: a
//! listing could show a folder that others read among the user's private ones.
//!
//! What a listing says about an unproven folder is kept as a claim
//! (`container_role_claims`). The folder's name is read through its signed head
//! anyway, so an honest listing costs no extra request to prove.

use std::borrow::Cow;

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::container_roles::{
    SignedContainerIdentity, confirm_container_identity, find_container_role_claim,
    is_container_identity_proven, save_container_role_claim,
};
use tearleads_client::repos::containers::{
    ContainerRecord, has_unsynced_container_structural_intent,
};
use tearleads_client::repos::refuted_container_roles::is_slot_seeking_signed_owner;
use tearleads_client::repos::typed_places::{find_signed_parent, save_signed_place};
use tearleads_client::repos::{RepoError, run_in_savepoint};

use crate::sync::SyncError;
use crate::sync::containers_wire::ContainerSummaryWire;
use crate::sync::listing_reads::{find_listed_elsewhere, owes_place_read};
use crate::sync::refuted_roles::withdraw_work_for_lost_role;
use crate::sync::signed_places::encode_readers_json;
use crate::sync::step_projection::ProjectionTarget;

/// What a listing says about the place of a folder.
#[derive(Clone, Copy)]
pub(in crate::sync) enum ListedPlace<'a> {
    /// No signed head that was read here names another parent.
    Accepted,
    /// The newest one names another parent than this listed one. Empty for a root.
    Elsewhere(&'a str),
    /// As `Accepted`, but an earlier listing showed the folder elsewhere.
    TakenBack,
}

/// A listed folder as far as this device may believe it.
pub(in crate::sync) struct ListedContainer<'a> {
    /// The listing, with the place, role and name document that the device holds.
    pub(in crate::sync) item: Cow<'a, ContainerSummaryWire>,
    /// The listing gives the folder a role that no signed head confirms yet.
    is_role_unproven: bool,
    pub(in crate::sync) place: ListedPlace<'a>,
}

impl ListedContainer<'_> {
    /// Whether only a signed head can tell if the listing is right.
    pub(in crate::sync) fn is_unproven(&self) -> bool {
        self.is_role_unproven || !matches!(self.place, ListedPlace::Accepted)
    }
}

/// Leaves a folder in its signed place if the listing shows it in another one, also if the
/// folder itself is new here: the head can have come with something in it. While the user's
/// own move or create is unsent, the listed place counts as the one that it starts from, but
/// it has to be read as well.
fn hold_to_signed_place<'a, S: StoragePort + ?Sized>(
    tx: &mut S,
    item: &mut Cow<'a, ContainerSummaryWire>,
    listed: &'a ContainerSummaryWire,
) -> Result<ListedPlace<'a>, RepoError> {
    let Some(signed) = find_signed_parent(tx, &listed.id)? else {
        return Ok(ListedPlace::Accepted);
    };
    if signed != item.parent_id {
        if !has_unsynced_container_structural_intent(tx, &listed.id)? {
            item.to_mut().parent_id = signed;
        }
        let parent_id = listed.parent_id.as_deref().unwrap_or_default();
        return Ok(ListedPlace::Elsewhere(parent_id));
    }
    let elsewhere = find_listed_elsewhere(tx, &listed.id, &item.metadata_document_id)?;
    Ok(if elsewhere.is_some() {
        ListedPlace::TakenBack
    } else {
        ListedPlace::Accepted
    })
}

/// Replaces what a listing may not decide with what the device holds, and
/// stores the role it claims for a folder whose signed head was never read.
pub(in crate::sync) fn accept_listed_container<'a, S: StoragePort + ?Sized>(
    tx: &mut S,
    listed: &'a ContainerSummaryWire,
    held: Option<&ContainerRecord>,
    has_unsynced_create: bool,
) -> Result<ListedContainer<'a>, RepoError> {
    let (mut item, is_role_unproven) =
        accept_listed_identity(tx, listed, held, has_unsynced_create)?;
    let place = hold_to_signed_place(tx, &mut item, listed)?;
    Ok(ListedContainer {
        item,
        is_role_unproven,
        place,
    })
}

/// The role and the name document of a listed folder. Returns whether the role is unproven.
fn accept_listed_identity<'a, S: StoragePort + ?Sized>(
    tx: &mut S,
    listed: &'a ContainerSummaryWire,
    held: Option<&ContainerRecord>,
    has_unsynced_create: bool,
) -> Result<(Cow<'a, ContainerSummaryWire>, bool), RepoError> {
    let mut item = Cow::Borrowed(listed);
    // The id of a system folder can be predicted, so a listed folder with that
    // id may be someone else's. A queued create settles that by itself, and
    // nothing is sent to the folder before.
    let is_local_copy =
        |held: &ContainerRecord| held.server_created_at.is_none() && !has_unsynced_create;
    if let Some(slot) = held
        .filter(|held| is_local_copy(held))
        .and_then(|held| held.system_slot.as_deref())
    {
        let claim = listed.system_slot.as_deref().unwrap_or(slot);
        save_container_role_claim(tx, &listed.id, Some(claim))?;
        item.to_mut().system_slot = None;
        return Ok((item, true));
    }
    let Some(held) = held else {
        let claim = listed.system_slot.as_deref();
        if claim.is_some() {
            save_container_role_claim(tx, &listed.id, claim)?;
            item.to_mut().system_slot = None;
        }
        return Ok((item, claim.is_some()));
    };
    let has_listed_name =
        held.metadata_document_id.as_deref() == Some(listed.metadata_document_id.as_str());
    let has_listed_role = held.system_slot == listed.system_slot;
    let is_proven =
        !(has_listed_name && has_listed_role) && is_container_identity_proven(tx, held)?;
    if is_proven
        && !has_listed_name
        && let Some(ref document_id) = held.metadata_document_id
    {
        item.to_mut().metadata_document_id.clone_from(document_id);
    }
    // A system folder never moves, so a listing cannot take it elsewhere.
    let is_elsewhere =
        held.parent_id != listed.parent_id || held.organization_id != listed.organization_id;
    if is_elsewhere && held.system_slot.is_some() && held.server_created_at.is_some() {
        let item = item.to_mut();
        item.parent_id.clone_from(&held.parent_id);
        item.organization_id.clone_from(&held.organization_id);
    }
    if !has_listed_role {
        item.to_mut().system_slot.clone_from(&held.system_slot);
    }
    // A signed head gives a role only where it puts the folder, so a listing
    // that shows it elsewhere is a reason to read that head again. The same
    // holds when another folder in this organization just lost the listed role
    // and no folder holds it yet (for an install upgraded with swapped roles).
    let is_seeking = match listed.system_slot.as_deref() {
        Some(slot) if held.system_slot.is_none() => {
            is_slot_seeking_signed_owner(tx, &held.organization_id, &held.id, slot)?
        }
        _ => false,
    };
    let is_open = !is_proven
        || is_elsewhere
        || is_seeking
        || find_container_role_claim(tx, &listed.id)?.is_some();
    let claim = listed
        .system_slot
        .as_deref()
        .filter(|_| held.system_slot.is_none() && is_open);
    // Also takes back the claim of an earlier listing.
    if held.system_slot.is_none() {
        save_container_role_claim(tx, &listed.id, claim)?;
    }
    Ok((item, claim.is_some()))
}

/// Whether a listed role says nothing that this device has yet to look into.
pub(in crate::sync) fn is_listed_role_known<S: StoragePort + ?Sized>(
    storage: &mut S,
    held: &ContainerRecord,
    listed_slot: Option<&str>,
) -> Result<bool, RepoError> {
    let is_seeking = match listed_slot {
        Some(slot) if held.system_slot.is_none() => {
            is_slot_seeking_signed_owner(storage, &held.organization_id, &held.id, slot)?
        }
        _ => false,
    };
    Ok(listed_slot.is_none()
        || held.system_slot.is_some()
        || (!is_seeking && is_container_identity_proven(storage, held)?)
        || find_container_role_claim(storage, &held.id)?.as_deref() == listed_slot)
}

/// The signed head of `container_id` in a verified document projection, if that
/// head names `document_id` as the folder's name.
fn signed_head_naming<'a>(
    projection: &'a Value,
    container_id: &str,
    document_id: &str,
) -> Option<&'a Value> {
    let paths = projection.get("authorizingContainerPaths")?.as_array()?;
    paths.iter().find_map(|entry| {
        let state = entry.get("path")?.as_array()?.last()?.get("state")?;
        let is = |field: &str, id: &str| state.get(field).and_then(Value::as_str) == Some(id);
        (is("containerId", container_id) && is("metadataDocumentId", document_id)).then_some(state)
    })
}

/// Whether a verified projection holds the name of `container_id`. A listing can
/// give a folder the name document of another one, which verifies as well.
pub(in crate::sync) fn is_signed_name_of(
    projection: &Value,
    container_id: &str,
    document_id: &str,
) -> bool {
    projection.get("documentManifest").is_some()
        && signed_head_naming(projection, container_id, document_id).is_some()
}

/// Whether a verified answer to a name query holds the folder itself, because its
/// signed head names another document than the one asked for.
pub(in crate::sync) fn names_another_document(
    projection: &Value,
    container_id: &str,
    document_id: &str,
) -> bool {
    let leaf = || projection.get("path")?.as_array()?.last()?.get("state");
    leaf().is_some_and(|state| {
        let text = |field: &str| state.get(field).and_then(Value::as_str);
        text("containerId") == Some(container_id)
            && text("metadataDocumentId").is_some_and(|signed| signed != document_id)
    })
}

/// The document that a folder's signed head names as the folder's name.
pub(in crate::sync) fn signed_metadata_document_id(container_proj: &Value) -> Option<&str> {
    let leaf = container_proj.get("path")?.as_array()?.last()?;
    leaf.pointer("/state/metadataDocumentId")?.as_str()
}

impl ProjectionTarget {
    /// What `projection` holds as an answer to this query. The answer to a name
    /// query is only the folder if its signed head names another document than
    /// the one asked for. Once verified, the folder corrects what a listing said
    /// about it. The query stays as it is, since a retry asks for the name again.
    pub(in crate::sync) fn answered_by(&self, projection: &Value) -> Cow<'_, Self> {
        match self {
            Self::ContainerMetadata { container_id, .. }
                if projection.get("documentManifest").is_none() =>
            {
                Cow::Owned(Self::Container(container_id.clone()))
            }
            _ => Cow::Borrowed(self),
        }
    }

    /// Leaves only what was asked for first, if `refusal` is about the answer and may be the
    /// fault of something that came along. Returns whether anything did.
    ///
    /// Whatever is left out is asked for by itself later, and that shows what is wrong with it.
    pub(in crate::sync) fn drop_extras(&mut self, refusal: &SyncError) -> bool {
        let is_of_answer = matches!(
            refusal,
            SyncError::Keying(_)
                | SyncError::Crypto(_)
                | SyncError::Protocol(_)
                | SyncError::Core(_)
                | SyncError::Repo(
                    RepoError::RollbackDetected { .. }
                        | RepoError::EquivocationDetected { .. }
                        | RepoError::OwnershipMismatch { .. }
                )
                | SyncError::HttpStatus {
                    status: 403 | 404,
                    ..
                }
        );
        let alone = match self {
            _ if !is_of_answer => return false,
            Self::Document(_) | Self::Container(_) => return false,
            Self::DocumentBatch { primary_id, .. } => Self::Document(std::mem::take(primary_id)),
            Self::ContainerBatch { primary_id, .. } => Self::Container(std::mem::take(primary_id)),
            Self::ContainerMetadata {
                extra_containers, ..
            } => return !std::mem::take(extra_containers).is_empty(),
        };
        *self = alone;
        true
    }
}

/// Keeps a projection that was read earlier only if it holds the name of
/// `container_id`. Its signed head then also settles what a listing claimed. A copy
/// that does not confirm the listed place can be older than the listing.
pub(in crate::sync) fn accept_held_name<S: StoragePort + ?Sized>(
    storage: &mut S,
    held: Option<Value>,
    container_id: &str,
    document_id: &str,
    now_iso: &str,
) -> Result<Option<Value>, RepoError> {
    let Some(projection) = held else {
        return Ok(None);
    };
    let Some(state) = signed_head_naming(&projection, container_id, document_id) else {
        return Ok(None);
    };
    confirm_signed_container(storage, state, now_iso)?;
    let is_outdated = owes_place_read(storage, container_id, document_id)?;
    Ok((!is_outdated).then_some(projection))
}

/// Takes a folder's place, role and name document from the state of a verified bundle.
/// If that takes a role away, so is the unsent work that relied on it.
pub(in crate::sync) fn confirm_signed_container<S: StoragePort + ?Sized>(
    storage: &mut S,
    state: &Value,
    now_iso: &str,
) -> Result<(), RepoError> {
    let text = |field: &str| state.get(field).and_then(Value::as_str);
    let (Some(container_id), Some(organization_id), Some(metadata_document_id)) = (
        text("containerId"),
        text("organizationId"),
        text("metadataDocumentId"),
    ) else {
        return Ok(());
    };
    let readers = encode_readers_json(state);
    run_in_savepoint(storage, "confirm_signed_container", |tx| {
        let lost_role = confirm_container_identity(
            tx,
            &SignedContainerIdentity {
                container_id,
                organization_id,
                parent_id: text("parentContainerId"),
                metadata_document_id,
                system_slot: text("systemSlot"),
            },
        )?;
        save_signed_place(tx, container_id, text("parentContainerId"), &readers)?;
        match lost_role {
            Some(slot) => withdraw_work_for_lost_role(tx, container_id, &slot, now_iso),
            None => Ok(()),
        }
    })
}

#[cfg(test)]
#[path = "container_role_answer_tests.rs"]
mod container_role_answer_tests;
#[cfg(test)]
#[path = "container_role_place_tests.rs"]
mod container_role_place_tests;
#[cfg(test)]
#[path = "container_role_rename_tests.rs"]
mod container_role_rename_tests;
#[cfg(test)]
#[path = "container_roles_tests.rs"]
mod container_roles_tests;
