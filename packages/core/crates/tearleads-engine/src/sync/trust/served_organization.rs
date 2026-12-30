//! Holds what the server serves to the organization that this device first knew
//! it in.
//!
//! Whoever runs the server can make an organization, sign a folder with the id
//! of someone else's there, and give this user access to it. Every signature and
//! every access level of that folder is valid. Only what this device holds shows
//! that the folder belongs elsewhere, so the organization in the answer proves
//! nothing.

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, delete_access_manifest_checkpoint,
    list_access_manifest_checkpoints_of_object,
};
use tearleads_client::repos::container_organization::{
    SignedContainerPlace, get_listed_container_organization, list_document_organizations,
    return_container_to_signed_place,
};
use tearleads_client::repos::containers::{
    get_container_tombstone, is_container_binding_superseded,
};
use tearleads_client::repos::incidents::{SecurityIncidentWrite, append_security_incident};
use tearleads_client::repos::{RepoError, run_in_savepoint};
use tearleads_core::canonical::{StringSet, sort_stable};
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};

use crate::sync::SyncError;
use crate::sync::crawl::containers_types::iso_timestamp_is_strictly_newer;
use crate::sync::deletions::purge_standing::{DELETION_REFUSED, is_refused_deletion};
use crate::sync::documents::document_stale_heal_support::req_field;
use crate::sync::mutations::projection_signers::Signatures;
use crate::sync::steps::policy::step_projection_checkpoints::linked_folder_paths;
use crate::sync::trust::vouched_users::refused_devices;

/// The operation of an incident about a false organization that this device once
/// accepted. Edits may have gone there.
pub(in crate::sync) const FALSE_ORGANIZATION_ACCEPTED: &str = "organization.accepted";

/// The operation of an incident about a folder that this device has in two
/// organizations. Only clearing the local data makes the folder usable again.
pub(in crate::sync) const ORGANIZATION_UNDECIDED: &str = "organization.undecided";

/// The operation of an incident about a group whose stored policy is false. The app
/// tells the user that this device had accepted it.
const FALSE_GROUP_ACCEPTED: &str = "group.accepted";

const UNDECIDED: &str =
    "this device has this folder in two organizations and cannot tell which is true";

/// A record of this device that puts an object into an organization it does not
/// belong to. An honest device has none.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub(in crate::sync) enum FalseRecord {
    Checkpoint {
        object_kind: String,
        organization_id: String,
        object_id: String,
        manifest_hash: String,
    },
    /// The row of a folder that was listed elsewhere, and where it really is.
    Listing {
        organization_id: String,
        folder_id: String,
        place: SignedContainerPlace,
    },
}

/// Refuses a projection whose document or path container is already known in another
/// organization, without mutating storage.
///
/// # Errors
/// Returns [`SyncError::Keying`] (`ObjectMismatch`) for another organization, or
/// [`SyncError`] if the projection has no identity or storage fails.
pub fn check_known_organization<S: StoragePort + ?Sized>(
    storage: &mut S,
    projection: &Value,
) -> Result<(), SyncError> {
    hold_to_known_organization(storage, projection).map(drop)
}

/// Refuses a verified projection whose document, or a folder on one of its paths,
/// this device knows in another organization. Nothing known is a first sight and
/// passes.
///
/// Returns the records that this shows to be false, for [`settle_false_records`].
///
/// # Errors
/// Returns [`SyncError::Keying`] (`ObjectMismatch`) for another organization, or
/// [`SyncError`] if the projection has no identity or storage fails.
pub(in crate::sync) fn hold_to_known_organization<S: StoragePort + ?Sized>(
    storage: &mut S,
    projection: &Value,
) -> Result<Vec<FalseRecord>, SyncError> {
    hold_to_known_organization_for(storage, projection, None)
}

/// Like [`hold_to_known_organization`], but when `signatures` is supplied, any
/// unreferenced folder on `linked_folder_paths` is still refused on
/// cross-organization conflict without mutating local false records.
pub(in crate::sync) fn hold_to_known_organization_for<S: StoragePort + ?Sized>(
    storage: &mut S,
    projection: &Value,
    signatures: Option<&Signatures>,
) -> Result<Vec<FalseRecord>, SyncError> {
    let mut false_records = Vec::new();
    let mut held = StringSet::new();
    if let Some(manifest) = projection.get("documentManifest") {
        let (_, id, organization_id) = served_identity(manifest, "documentId")?;
        false_records.extend(hold_document(storage, id, organization_id)?);
        let mut outdated_held = StringSet::new();
        for folder in linked_folder_paths(projection) {
            hold_path_filtered(
                storage,
                folder,
                signatures,
                &mut held,
                &mut false_records,
                &mut outdated_held,
            )?;
        }
    } else {
        hold_path(storage, projection, &mut held, &mut false_records)?;
    }
    sort_stable(&mut false_records);
    false_records.dedup();
    Ok(false_records)
}

/// Records each false record as an incident, which is how the user learns of it,
/// and sets it right. This belongs into the savepoint that moves the checkpoint of
/// the true object, because [`organization_of_folder`] compares its time and a
/// projection that is refused must set nothing right.
///
/// # Errors
/// Returns [`SyncError`] if storage fails.
pub(in crate::sync) fn settle_false_records<S: StoragePort + ?Sized>(
    storage: &mut S,
    false_records: Vec<FalseRecord>,
    now_iso: &str,
) -> Result<(), SyncError> {
    for record in false_records {
        run_in_savepoint(storage, "settle_false_organization", |tx| {
            let (object_kind, organization_id, object_id, evidence_hashes) = match record {
                FalseRecord::Checkpoint {
                    object_kind,
                    organization_id,
                    object_id,
                    manifest_hash,
                } => {
                    delete_access_manifest_checkpoint(
                        tx,
                        &object_kind,
                        &organization_id,
                        &object_id,
                    )?;
                    let evidence = tearleads_core::canonical::StringMap::from([(
                        "manifestHash".to_owned(),
                        manifest_hash,
                    )]);
                    (object_kind, organization_id, object_id, evidence)
                }
                FalseRecord::Listing {
                    organization_id,
                    folder_id,
                    place,
                } => {
                    return_container_to_signed_place(tx, &folder_id, &place)?;
                    let kind = "container".to_owned();
                    (
                        kind,
                        organization_id,
                        folder_id,
                        tearleads_core::canonical::StringMap::new(),
                    )
                }
            };
            append_security_incident(
                tx,
                &SecurityIncidentWrite {
                    trust_domain: None,
                    code: KeyingVerificationCode::ObjectMismatch.as_str().to_owned(),
                    operation: FALSE_ORGANIZATION_ACCEPTED.to_owned(),
                    object_kind,
                    object_id: Some(object_id),
                    organization_id: Some(organization_id),
                    evidence_hashes,
                    detected_at: now_iso.to_owned(),
                    last_detected_at: now_iso.to_owned(),
                    occurrence_count: 1,
                },
            )
            .map(drop)
        })?;
    }
    Ok(())
}

/// The operation, the kind and ID of the object, and the organization of an incident.
type IncidentSubject<'a> = (&'a str, &'a str, Option<&'a str>, Option<&'a str>);

/// What to record the refusal `err` under, if it happened to `subject`. The user has
/// to do something else about [`ORGANIZATION_UNDECIDED`] than about other refusals.
/// A false group has one incident, whatever was being done with it, and so have the devices
/// of a user that are not the ones that a folder names.
pub(in crate::sync) fn incident_subject<'a>(
    err: &'a SyncError,
    subject: IncidentSubject<'a>,
) -> IncidentSubject<'a> {
    let (_, kind, id, organization) = subject;
    match err {
        SyncError::Keying(refusal) if refusal.message.ends_with(UNDECIDED) => {
            (ORGANIZATION_UNDECIDED, kind, id, organization)
        }
        SyncError::Keying(refusal) if is_refused_deletion(&refusal.message) => {
            (DELETION_REFUSED, kind, id, organization)
        }
        SyncError::Repo(RepoError::FalseGroupPolicy(false_group)) => (
            FALSE_GROUP_ACCEPTED,
            "principal",
            Some(false_group.group_id.as_str()),
            Some(false_group.organization_id.as_str()),
        ),
        _ => refused_devices(err).map_or(subject, |user_id| {
            ("container.recipient.verify", "user", Some(user_id), None)
        }),
    }
}

fn served_identity<'p>(
    bundle: &'p Value,
    id_field: &str,
) -> Result<(&'p Value, &'p str, &'p str), SyncError> {
    let state = bundle
        .get("state")
        .ok_or_else(|| SyncError::protocol("served manifest missing state"))?;
    Ok((
        state,
        req_field(state, id_field, "served manifest state")?,
        req_field(state, "organizationId", "served manifest state")?,
    ))
}

fn hold_path<S: StoragePort + ?Sized>(
    storage: &mut S,
    container: &Value,
    held: &mut StringSet,
    false_records: &mut Vec<FalseRecord>,
) -> Result<(), SyncError> {
    let path = container.get("path").and_then(Value::as_array);
    for bundle in path.into_iter().flatten() {
        let (state, id, organization_id) = served_identity(bundle, "containerId")?;
        if held.insert_str(id) {
            false_records.extend(hold_container(storage, state, id, organization_id)?);
        }
    }
    Ok(())
}

fn hold_path_filtered<S: StoragePort + ?Sized>(
    storage: &mut S,
    container: &Value,
    signatures: Option<&Signatures>,
    held: &mut StringSet,
    false_records: &mut Vec<FalseRecord>,
    outdated_held: &mut StringSet,
) -> Result<(), SyncError> {
    let path = container.get("path").and_then(Value::as_array);
    for bundle in path.into_iter().flatten() {
        let (state, id, organization_id) = served_identity(bundle, "containerId")?;
        let mh = bundle.get("manifestHash").and_then(Value::as_str);
        let is_referenced =
            signatures.is_none_or(|sigs| mh.is_some_and(|hash| sigs.contains_folder(hash)));
        if is_referenced {
            if held.insert_str(id) {
                false_records.extend(hold_container(storage, state, id, organization_id)?);
            }
        } else if !held.contains(id) && outdated_held.insert_str(id) {
            let _ = hold_container(storage, state, id, organization_id)?;
        }
    }
    Ok(())
}

fn hold_container<S: StoragePort + ?Sized>(
    storage: &mut S,
    state: &Value,
    id: &str,
    served: &str,
) -> Result<Vec<FalseRecord>, SyncError> {
    // Its states from before it left are still validly signed, and match its checkpoint.
    if is_container_binding_superseded(storage, id, served)? {
        return Err(served_elsewhere("folder"));
    }
    let checkpoints = list_access_manifest_checkpoints_of_object(storage, "container", id)?;
    let (known, listed) = organization_of_folder(storage, id, checkpoints.first())?;
    if known.is_some_and(|known| known != served) {
        return Err(served_elsewhere("folder"));
    }
    let mut false_records = others_than(checkpoints, served);
    if let Some(listed) = listed.filter(|listed| listed != served) {
        let field = |name| state.get(name).and_then(Value::as_str).map(str::to_owned);
        false_records.push(FalseRecord::Listing {
            organization_id: listed,
            folder_id: id.to_owned(),
            place: SignedContainerPlace {
                organization_id: served.to_owned(),
                parent_id: field("parentContainerId"),
                metadata_document_id: field("metadataDocumentId"),
                system_slot: field("systemSlot"),
            },
        });
    }
    Ok(false_records)
}

/// The organization that this device knew a folder in first, and the one it is
/// listed in now or was when its row was removed.
///
/// The row and the first checkpoint both tell the organization. If they differ,
/// this device was once deceived and has to find out which of the two came later.
/// A checkpoint's time moves with every epoch, so it only shows the latest moment
/// at which the checkpoint can have been made:
/// - A row made after it is a later listing, and false.
/// - A row made before it came first, if the checkpoint is still at its first epoch
///   and the folder was not removed in between.
/// - Else nothing here tells, and this refuses both.
///
/// # Errors
/// Returns [`SyncError::Keying`] if nothing tells, or [`SyncError`] if storage fails.
fn organization_of_folder<S: StoragePort + ?Sized>(
    storage: &mut S,
    id: &str,
    first: Option<&AccessManifestCheckpoint>,
) -> Result<(Option<String>, Option<String>), SyncError> {
    let pinned = first.map(|first| first.organization_id.clone());
    let Some(row) = get_listed_container_organization(storage, id)? else {
        return Ok((pinned, None));
    };
    let listed = Some(row.organization_id);
    let Some(first) = first.filter(|_| pinned != listed) else {
        return Ok((listed.clone(), listed));
    };
    if iso_timestamp_is_strictly_newer(&row.listed_at, &first.updated_at) {
        return Ok((pinned, listed));
    }
    let row_came_first = first.epoch == 1
        && iso_timestamp_is_strictly_newer(&first.updated_at, &row.listed_at)
        && get_container_tombstone(storage, id)?.is_none();
    if !row_came_first {
        return Err(refusal(UNDECIDED));
    }
    Ok((listed.clone(), listed))
}

/// A document's first checkpoint tells its organization. What this device noted of
/// the document and its folders tells it only before there is one: the server's
/// listing has a part in that.
fn hold_document<S: StoragePort + ?Sized>(
    storage: &mut S,
    id: &str,
    served: &str,
) -> Result<Vec<FalseRecord>, SyncError> {
    let checkpoints = list_access_manifest_checkpoints_of_object(storage, "document", id)?;
    let known = match checkpoints.first() {
        Some(first) => vec![first.organization_id.clone()],
        None => list_document_organizations(storage, id)?,
    };
    if known.iter().any(|known| known != served) {
        return Err(served_elsewhere("document"));
    }
    Ok(others_than(checkpoints, served))
}

fn others_than(
    checkpoints: Vec<AccessManifestCheckpoint>,
    organization_id: &str,
) -> Vec<FalseRecord> {
    checkpoints
        .into_iter()
        .filter(|checkpoint| checkpoint.organization_id != organization_id)
        .map(|checkpoint| FalseRecord::Checkpoint {
            object_kind: checkpoint.object_kind,
            organization_id: checkpoint.organization_id,
            object_id: checkpoint.object_id,
            manifest_hash: checkpoint.manifest_hash,
        })
        .collect()
}

fn served_elsewhere(object: &str) -> SyncError {
    refusal(&format!(
        "the server sent this {object} under another organization than the one it belongs to"
    ))
}

fn refusal(message: &str) -> SyncError {
    SyncError::Keying(KeyingRefusal::verification(
        KeyingVerificationCode::ObjectMismatch,
        message.to_owned(),
    ))
}
