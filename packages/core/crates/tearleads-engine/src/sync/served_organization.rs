//! Holds what the server serves to the organization that this device first knew
//! it in.
//!
//! Whoever runs the server can make an organization, sign a folder with the id
//! of someone else's there, and give this user access to it. Every signature and
//! every access level of that folder is valid. Only what this device holds shows
//! that the folder belongs elsewhere, so the organization in the answer proves
//! nothing.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::Value;
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, delete_access_manifest_checkpoint,
    list_access_manifest_checkpoints_of_object,
};
use tearleads_client::repos::containers::{
    SignedContainerPlace, get_container, get_container_tombstone, return_container_to_signed_place,
};
use tearleads_client::repos::incidents::{SecurityIncidentWrite, append_security_incident};
use tearleads_client::repos::run_in_savepoint;
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};

use super::SyncError;
use super::document_stale_heal_support::req_field;
use super::remote_reset_scope::col_text;

/// The operation of an incident about a false organization that this device once
/// accepted. Edits may have gone there.
pub(super) const FALSE_ORGANIZATION_ACCEPTED: &str = "organization.accepted";

/// The operation of an incident about a folder that this device has in two
/// organizations. Only clearing the local data makes the folder usable again.
pub(super) const ORGANIZATION_UNDECIDED: &str = "organization.undecided";

const UNDECIDED: &str =
    "this device has this folder in two organizations and cannot tell which is true";

/// A record of this device that puts an object into an organization it does not
/// belong to. An honest device has none.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub(super) enum FalseRecord {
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

/// Refuses a verified projection whose document, or a folder on one of its paths,
/// this device knows in another organization. Nothing known is a first sight and
/// passes.
///
/// Returns the records that this shows to be false, for [`settle_false_records`].
///
/// # Errors
/// Returns [`SyncError::Keying`] (`ObjectMismatch`) for another organization, or
/// [`SyncError`] if the projection has no identity or storage fails.
pub(super) fn hold_to_known_organization<S: StoragePort + ?Sized>(
    storage: &mut S,
    projection: &Value,
) -> Result<BTreeSet<FalseRecord>, SyncError> {
    let mut false_records = BTreeSet::new();
    let mut held = BTreeSet::new();
    if let Some(manifest) = projection.get("documentManifest") {
        let (_, id, organization_id) = served_identity(manifest, "documentId")?;
        false_records.extend(hold_document(storage, id, organization_id)?);
        let paths = projection.get("authorizingContainerPaths");
        for container in paths.and_then(Value::as_array).into_iter().flatten() {
            hold_path(storage, container, &mut held, &mut false_records)?;
        }
    } else {
        hold_path(storage, projection, &mut held, &mut false_records)?;
    }
    Ok(false_records)
}

/// Records each false record as an incident, which is how the user learns of it,
/// and sets it right. This comes before the checkpoint of the true object moves,
/// because [`organization_of_folder`] compares its time.
///
/// # Errors
/// Returns [`SyncError`] if storage fails.
pub(super) fn settle_false_records<S: StoragePort + ?Sized>(
    storage: &mut S,
    false_records: BTreeSet<FalseRecord>,
    trust_domain: Option<&str>,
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
                    let evidence = BTreeMap::from([("manifestHash".to_owned(), manifest_hash)]);
                    (object_kind, organization_id, object_id, evidence)
                }
                FalseRecord::Listing {
                    organization_id,
                    folder_id,
                    place,
                } => {
                    return_container_to_signed_place(tx, &folder_id, &place)?;
                    let kind = "container".to_owned();
                    (kind, organization_id, folder_id, BTreeMap::new())
                }
            };
            append_security_incident(
                tx,
                &SecurityIncidentWrite {
                    trust_domain: trust_domain.map(str::to_owned),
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

/// [`hold_to_known_organization`] for a projection that is accepted by itself,
/// where nothing else waits to be stored with it.
///
/// # Errors
/// As [`hold_to_known_organization`].
pub(super) fn accept_known_organization<S: StoragePort + ?Sized>(
    storage: &mut S,
    projection: &Value,
    now_iso: &str,
) -> Result<(), SyncError> {
    let false_records = hold_to_known_organization(storage, projection)?;
    settle_false_records(storage, false_records, None, now_iso)
}

/// The operation to record the refusal `err` of `operation` under. The user has to
/// do something else about [`ORGANIZATION_UNDECIDED`] than about other refusals.
pub(super) fn incident_operation<'o>(err: &SyncError, operation: &'o str) -> &'o str {
    match err {
        SyncError::Keying(refusal) if refusal.message == UNDECIDED => ORGANIZATION_UNDECIDED,
        _ => operation,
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

fn hold_path<'p, S: StoragePort + ?Sized>(
    storage: &mut S,
    container: &'p Value,
    held: &mut BTreeSet<&'p str>,
    false_records: &mut BTreeSet<FalseRecord>,
) -> Result<(), SyncError> {
    let path = container.get("path").and_then(Value::as_array);
    for bundle in path.into_iter().flatten() {
        let (state, id, organization_id) = served_identity(bundle, "containerId")?;
        if held.insert(id) {
            false_records.extend(hold_container(storage, state, id, organization_id)?);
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

/// The organization that this device knew a folder in first, and the one its row
/// has now.
///
/// The row and the first checkpoint both tell the organization. If they differ,
/// this device was once deceived and has to find out which of the two came later.
/// A checkpoint's time moves with every epoch, so it only shows the latest moment
/// at which the checkpoint can have been made:
/// - A row made after it is a later listing, and false.
/// - Otherwise the row came first, unless the folder was removed in between. Then
///   nothing here tells, and this refuses both.
///
/// # Errors
/// Returns [`SyncError::Keying`] if nothing tells, or [`SyncError`] if storage fails.
fn organization_of_folder<S: StoragePort + ?Sized>(
    storage: &mut S,
    id: &str,
    first: Option<&AccessManifestCheckpoint>,
) -> Result<(Option<String>, Option<String>), SyncError> {
    let pinned = first.map(|first| first.organization_id.clone());
    let Some(row) = get_container(storage, id)?.filter(|row| !row.organization_id.is_empty())
    else {
        return Ok((pinned, None));
    };
    let listed = Some(row.organization_id);
    let Some(first) = first.filter(|_| pinned != listed) else {
        return Ok((listed.clone(), listed));
    };
    if row.local_created_at > first.updated_at {
        return Ok((pinned, listed));
    }
    if get_container_tombstone(storage, id)?.is_some() {
        return Err(refusal(UNDECIDED));
    }
    Ok((listed.clone(), listed))
}

/// A document's first checkpoint tells its organization. The folders it is in
/// tell it only before there is one: the server's listing names those.
fn hold_document<S: StoragePort + ?Sized>(
    storage: &mut S,
    id: &str,
    served: &str,
) -> Result<Vec<FalseRecord>, SyncError> {
    let checkpoints = list_access_manifest_checkpoints_of_object(storage, "document", id)?;
    let known = match checkpoints.first() {
        Some(first) => vec![first.organization_id.clone()],
        None => organizations_of_folders(storage, id)?,
    };
    if known.iter().any(|known| known != served) {
        return Err(served_elsewhere("document"));
    }
    Ok(others_than(checkpoints, served))
}

/// The organizations of the folders that this device has the document in, or whose
/// name it holds.
fn organizations_of_folders<S: StoragePort + ?Sized>(
    storage: &mut S,
    document_id: &str,
) -> Result<Vec<String>, SyncError> {
    let found = storage.exec(&SqlQuery {
        sql: r#"SELECT organization_id FROM "containers"
                WHERE organization_id <> '' AND (
                  metadata_document_id = ?1
                  OR id IN (SELECT container_id FROM "document_container_projection"
                            WHERE document_id = ?1)
                  OR id IN (SELECT container_id FROM "document_projection"
                            WHERE document_id = ?1))"#
            .to_owned(),
        bindings: vec![SqlValue::Text(document_id.to_owned())],
    })?;
    Ok(found
        .rows
        .iter()
        .filter_map(|row| col_text(row, "organization_id"))
        .collect())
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
