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
use tearleads_client::repos::container_access::confirm_container_signed_access;
use tearleads_client::repos::container_roles::{
    SignedContainerIdentity, confirm_container_identity, find_container_role_claim,
    is_container_identity_proven, save_container_role_claim,
};
use tearleads_client::repos::containers::ContainerRecord;
use tearleads_client::repos::listed_places::{
    SignedDirectAccess, compare_listed_access, compare_listed_place, find_listed_access,
    find_listed_place,
};
use tearleads_client::repos::org_ops::read_org_sync_pause_state;
use tearleads_client::repos::refuted_container_roles::is_slot_seeking_signed_owner;
use tearleads_client::repos::typed_places::save_signed_place;
use tearleads_client::repos::{RepoError, run_in_savepoint};
use tearleads_core::canonical::StringMap;

use crate::editing::CONTAINER_METADATA_APP_KIND;
use crate::sync::SyncError;
use crate::sync::container_path_access::container_path_effective_levels;
use crate::sync::containers_wire::ContainerSummaryWire;
use crate::sync::executor_types::SignedAccessSideEffects;
use crate::sync::mutations::author::GroupPrincipalPolicyRef;
use crate::sync::refused_moves;
use crate::sync::refuted_roles::withdraw_work_for_lost_role;
use crate::sync::signed_places::encode_readers_json;
use crate::sync::step_projection::ProjectionTarget;

/// A listed folder as far as this device may believe it.
pub(in crate::sync) struct ListedContainer<'a> {
    /// The listing, with the place, role, access level and name document that the device holds.
    pub(in crate::sync) item: Cow<'a, ContainerSummaryWire>,
    /// The listing gives the folder a role that no signed head confirms yet.
    is_role_unproven: bool,
    /// The newest signed head that was read here names another parent than the listing.
    pub(in crate::sync) is_elsewhere: bool,
    /// The newest verified signed path grants another access level than the listing.
    pub(in crate::sync) is_access_unproven: bool,
}

impl ListedContainer<'_> {
    /// Whether only a signed head can tell if the listing is right.
    pub(in crate::sync) fn is_unproven(&self) -> bool {
        self.is_role_unproven || self.is_elsewhere || self.is_access_unproven
    }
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
    // The head can have come with something in the folder, so this holds for a folder
    // that is new here as well.
    let signed = compare_listed_place(tx, &listed.id, item.parent_id.as_deref())?;
    let is_elsewhere = signed.is_some();
    if let Some(parent_id) = signed {
        item.to_mut().parent_id = parent_id;
    }
    let signed_access = compare_listed_access(tx, &listed.id, &item.effective_access_level)?;
    let is_access_unproven = signed_access.is_some();
    if let Some(level) = signed_access {
        level.clone_into(&mut item.to_mut().effective_access_level);
    }
    Ok(ListedContainer {
        item,
        is_role_unproven,
        is_elsewhere,
        is_access_unproven,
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

/// The signed container path of `container_id` in a verified document projection,
/// if its leaf names `document_id` as the folder's name.
fn signed_path_naming<'a>(
    projection: &'a Value,
    container_id: &str,
    document_id: &str,
) -> Option<(&'a [Value], &'a Value)> {
    let paths = projection.get("authorizingContainerPaths")?.as_array()?;
    paths.iter().find_map(|entry| {
        let path = entry.get("path")?.as_array()?;
        let state = path.last()?.get("state")?;
        let is = |field: &str, id: &str| state.get(field).and_then(Value::as_str) == Some(id);
        (is("containerId", container_id) && is("metadataDocumentId", document_id))
            .then_some((path.as_slice(), state))
    })
}

/// The signed head of `container_id` in a verified document projection, if that
/// head names `document_id` as the folder's name.
fn signed_head_naming<'a>(
    projection: &'a Value,
    container_id: &str,
    document_id: &str,
) -> Option<&'a Value> {
    signed_path_naming(projection, container_id, document_id).map(|(_, state)| state)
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

/// Fails if `projection` is not the name of the folder `local_id`. To be asked of every
/// copy of a name, as the server can answer differently each time. Other documents pass.
pub(in crate::sync) fn require_signed_name(
    app_kind: &str,
    local_id: &str,
    document_id: &str,
    projection: &Value,
) -> Result<(), SyncError> {
    if app_kind != CONTAINER_METADATA_APP_KIND
        || is_signed_name_of(projection, local_id, document_id)
    {
        return Ok(());
    }
    Err(SyncError::protocol(
        "the folder's signed head names another metadata document",
    ))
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
                    RepoError::RollbackDetected(_)
                        | RepoError::EquivocationDetected(_)
                        | RepoError::OwnershipMismatch(_)
                )
        ) || matches!(
            refusal,
            SyncError::HttpStatus(http) if matches!(http.status, 403 | 404)
        );
        let alone = match self {
            _ if !is_of_answer => return false,
            Self::Document(_) | Self::Container(_) | Self::DeletedContainer(_) => return false,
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
/// that does not confirm the listed place or access level can be older than the listing.
#[allow(clippy::too_many_arguments)]
pub(in crate::sync) fn accept_held_name<S: StoragePort + ?Sized>(
    storage: &mut S,
    held: Option<Value>,
    container_id: &str,
    document_id: &str,
    caller_user_id: &str,
    group_policies: &StringMap<GroupPrincipalPolicyRef>,
    now_iso: &str,
) -> Result<(Option<Value>, SignedAccessSideEffects), SyncError> {
    let Some(projection) = held else {
        return Ok((None, SignedAccessSideEffects::default()));
    };
    let Some((path, state)) = signed_path_naming(&projection, container_id, document_id) else {
        return Ok((None, SignedAccessSideEffects::default()));
    };
    confirm_signed_container(storage, state, now_iso)?;
    let side_effects = if !caller_user_id.is_empty()
        && path
            .iter()
            .all(|bundle| bundle.get("manifestHash").and_then(Value::as_str).is_some())
    {
        confirm_signed_container_path_access(
            storage,
            path,
            caller_user_id,
            group_policies,
            now_iso,
        )?
    } else {
        SignedAccessSideEffects::default()
    };
    let is_outdated = find_listed_place(storage, container_id)?.is_some()
        || find_listed_access(storage, container_id)?.is_some();
    Ok(((!is_outdated).then_some(projection), side_effects))
}

/// Computes and persists the caller's verified `effective_access_level` along
/// every accessible node of a verified signed container `path`, waking any
/// parked refused folder moves whose verified access was restored.
pub(in crate::sync) fn confirm_signed_container_path_access<S: StoragePort + ?Sized>(
    storage: &mut S,
    path: &[Value],
    caller_user_id: &str,
    group_policies: &StringMap<GroupPrincipalPolicyRef>,
    now_iso: &str,
) -> Result<SignedAccessSideEffects, SyncError> {
    let levels = container_path_effective_levels(path, caller_user_id, group_policies)?;
    if levels.is_empty() {
        return Ok(SignedAccessSideEffects::default());
    }
    let refs: Vec<(&str, &str, SignedDirectAccess)> = levels
        .iter()
        .map(|entry| (entry.container_id.as_str(), entry.effective, entry.direct))
        .collect();
    let effects = run_in_savepoint(storage, "confirm_signed_path_access", |tx| {
        let paused_org_ids = read_org_sync_pause_state(tx)?.paused;
        let waiting = refused_moves::list_moves_without_access(tx, &paused_org_ids)?;
        let access =
            confirm_container_signed_access(tx, &refs, &paused_org_ids, "signed-access", now_iso)?;
        let woken_folder_moves = !access.updated_container_ids.is_empty()
            && refused_moves::wake_for_restored_access(tx, &waiting, &paused_org_ids, now_iso)?;
        Ok(SignedAccessSideEffects {
            access_changed: access.any_changed(),
            woken_folder_moves,
            roster_profile_admin_promoted_ids: access.roster_profile_admin_promoted_ids,
        })
    })?;
    Ok(effects)
}

/// Persists verified caller access levels for all readable signed container
/// paths in a verified container or document writer projection.
pub(in crate::sync) fn confirm_signed_projection_access<S: StoragePort + ?Sized>(
    storage: &mut S,
    projection: &Value,
    caller_user_id: &str,
    group_policies: &StringMap<GroupPrincipalPolicyRef>,
    now_iso: &str,
) -> Result<SignedAccessSideEffects, SyncError> {
    let mut effects = SignedAccessSideEffects::default();
    if caller_user_id.is_empty() {
        return Ok(effects);
    }
    if projection.get("documentManifest").is_some() {
        if let Some(paths) = projection
            .get("authorizingContainerPaths")
            .and_then(Value::as_array)
        {
            for entry in paths {
                if let Some(path) = entry.get("path").and_then(Value::as_array) {
                    effects.merge(confirm_signed_container_path_access(
                        storage,
                        path,
                        caller_user_id,
                        group_policies,
                        now_iso,
                    )?);
                }
            }
        }
    } else if let Some(path) = projection.get("path").and_then(Value::as_array) {
        effects.merge(confirm_signed_container_path_access(
            storage,
            path,
            caller_user_id,
            group_policies,
            now_iso,
        )?);
    }
    Ok(effects)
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
