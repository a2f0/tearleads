//! Monotonic `access_manifest_checkpoints` enforcement and durable
//! `security_incidents` persistence for verified projections and sync lanes.

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::RepoError;
use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, get_access_manifest_checkpoint,
};
use tearleads_client::repos::container_attribution::VerifiedAccessObjectKind;
use tearleads_client::repos::incidents::{SecurityIncidentWrite, append_security_incident};
use tearleads_client::repos::refused_roots::ROOT_REFUSED;
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::{KeyingRefusalKind, KeyingVerificationCode};

use crate::backup::IncidentRecordingOutcome;
use crate::sync::crawl::containers::container_roles as roles;
pub use crate::sync::documents::document_link_set::submit::record_link_set_rewind_for_document;
use crate::sync::documents::document_stale_heal_support::req_field;
use crate::sync::mutations::projection_signers::Signatures;
use crate::sync::mutations::{ContainerMutationAuthor, GroupPrincipalPolicyRef};
use crate::sync::projections::{deletion, deletion_parse};
use crate::sync::provenance::access_records as provenance;
use crate::sync::steps::policy::step_projection::ProjectionTarget;
use crate::sync::steps::repair::step_repair_parse::ContainerProjectionRef;
use crate::sync::transport::remote_reset::run_sync_savepoint;
use crate::sync::trust::root_founders::{Founders, refused_root};
use crate::sync::trust::served_organization::{
    ServedProjectionRef, hold_to_known_organization, hold_to_known_organization_for,
    incident_subject, settle_false_records,
};
use crate::sync::{SyncError, WriterKeyMap};
use lineage::advance_checked_checkpoint;
pub(in crate::sync) use lineage::map_checkpoint_err;

#[path = "checkpoint_lineage.rs"]
pub(in crate::sync) mod lineage;

pub(in crate::sync) fn collect_manifest_links(
    bundles: &[Value],
    out: &mut StringMap<(Option<String>, i64)>,
) {
    for bundle in bundles {
        let Some(mh) = bundle.get("manifestHash").and_then(Value::as_str) else {
            continue;
        };
        let Some(state) = bundle.get("state") else {
            continue;
        };
        let Some(epoch) = state.get("epoch").and_then(Value::as_i64) else {
            continue;
        };
        let prev = state
            .get("previousManifestHash")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let _ = out.insert(mh.to_owned(), (prev, epoch));
    }
}

pub(in crate::sync) fn collect_container_projection_links(
    projection: &Value,
    out: &mut StringMap<(Option<String>, i64)>,
) {
    if let Some(path) = projection.get("path").and_then(Value::as_array) {
        collect_manifest_links(path, out);
    }
    if let Some(keks) = projection.get("containerKeks").and_then(Value::as_array) {
        for level in keks {
            if let Some(hist) = level
                .get("containerManifestHistory")
                .and_then(Value::as_array)
            {
                collect_manifest_links(hist, out);
            }
        }
    }
}

/// The paths of every folder that a document's keys are wrapped to: those that
/// this user can open, and those that only their public states are served of.
pub(in crate::sync) fn linked_folder_paths(document: &Value) -> impl Iterator<Item = &Value> {
    ["authorizingContainerPaths", "linkedContainerPublicPaths"]
        .into_iter()
        .filter_map(|list| document.get(list)?.as_array())
        .flatten()
}

/// The verified leaf `containerId` of a linked-folder path entry.
pub(in crate::sync) fn linked_folder_leaf_id(folder: &Value) -> Option<&str> {
    folder
        .get("path")
        .and_then(Value::as_array)?
        .last()?
        .pointer("/state/containerId")?
        .as_str()
}

/// `is_newest` says whether the server has just given these states as its newest ones.
pub(in crate::sync) fn advance_container_path_checkpoints<S: StoragePort + ?Sized>(
    storage: &mut S,
    path: &[Value],
    links: &StringMap<(Option<String>, i64)>,
    only_folders: Option<&Signatures>,
    is_newest: bool,
    now_iso: &str,
) -> Result<(), SyncError> {
    for bundle in path {
        let mh = req_field(bundle, "manifestHash", "container path bundle")?;
        if only_folders.is_some_and(|sigs| !sigs.contains_folder(mh)) {
            continue;
        }
        let state = bundle
            .get("state")
            .ok_or_else(|| SyncError::protocol("container path bundle missing state"))?;
        let cid = req_field(state, "containerId", "container path bundle.state")?;
        let org_id = req_field(state, "organizationId", "container path bundle.state")?;
        let epoch = state.get("epoch").and_then(Value::as_i64).ok_or_else(|| {
            SyncError::protocol("container path bundle.state missing integer epoch")
        })?;
        advance_checked_checkpoint(
            storage,
            &AccessManifestCheckpoint {
                object_kind: "container".to_owned(),
                organization_id: org_id.to_owned(),
                object_id: cid.to_owned(),
                epoch,
                manifest_hash: mh.to_owned(),
                updated_at: now_iso.to_owned(),
            },
            links,
            is_newest,
        )?;
        roles::parse_signed_container_state(state).map_or(Ok(()), |s| {
            roles::confirm_signed_container(storage, &s, now_iso)
        })?;
        let ev = provenance::extract_access_event_from_bundle(
            bundle,
            VerifiedAccessObjectKind::Container,
        );
        provenance::record_verified_access_event(storage, ev)?;
    }
    Ok(())
}

pub(in crate::sync) fn advance_document_manifest_checkpoint<S: StoragePort + ?Sized>(
    storage: &mut S,
    doc_projection: &Value,
    only_folders: Option<&Signatures>,
    is_newest: bool,
    now_iso: &str,
) -> Result<(), SyncError> {
    let manifest = doc_projection
        .get("documentManifest")
        .ok_or_else(|| SyncError::protocol("document projection missing documentManifest"))?;
    let mh = req_field(manifest, "manifestHash", "documentManifest")?;
    let state = manifest
        .get("state")
        .ok_or_else(|| SyncError::protocol("documentManifest missing state"))?;
    let doc_id = req_field(state, "documentId", "documentManifest.state")?;
    let org_id = req_field(state, "organizationId", "documentManifest.state")?;
    let epoch = state
        .get("epoch")
        .and_then(Value::as_i64)
        .ok_or_else(|| SyncError::protocol("documentManifest.state missing integer epoch"))?;
    let mut doc_links = StringMap::new();
    collect_manifest_links(std::slice::from_ref(manifest), &mut doc_links);
    if let Some(hist) = doc_projection
        .get("documentManifestHistory")
        .and_then(Value::as_array)
    {
        collect_manifest_links(hist, &mut doc_links);
    }
    let mut ctr_links = StringMap::new();
    if let Some(hist) = doc_projection
        .get("documentContainerManifestHistory")
        .and_then(Value::as_array)
    {
        collect_manifest_links(hist, &mut ctr_links);
    }
    for folder in linked_folder_paths(doc_projection) {
        collect_container_projection_links(folder, &mut ctr_links);
    }
    let served = ServedProjectionRef::from_wire(doc_projection);
    run_sync_savepoint(storage, "proj_doc_cp", |tx| {
        let false_records = hold_to_known_organization_for(tx, served, only_folders)?;
        let checkpoint = AccessManifestCheckpoint {
            object_kind: "document".to_owned(),
            organization_id: org_id.to_owned(),
            object_id: doc_id.to_owned(),
            epoch,
            manifest_hash: mh.to_owned(),
            updated_at: now_iso.to_owned(),
        };
        advance_checked_checkpoint(tx, &checkpoint, &doc_links, is_newest)?;
        for folder in linked_folder_paths(doc_projection) {
            if let Some(path) = folder.get("path").and_then(Value::as_array) {
                advance_container_path_checkpoints(
                    tx,
                    path,
                    &ctr_links,
                    only_folders,
                    is_newest,
                    now_iso,
                )?;
            }
        }
        let events = provenance::extract_document_projection_events(doc_projection, only_folders);
        provenance::record_verified_document_events(tx, &events)?;
        settle_false_records(tx, false_records, now_iso)
    })
}

/// Verifies a container the server sent and refuses it if it names a group of
/// another organization, or if this device knows any container on its path in
/// another organization, or its root is new here and not by the founder of its
/// organization, or if this device has already verified a newer state or another
/// history of it.
///
/// Signatures alone do not show that: an older state is signed too, and still
/// lists members who have left. Call this before any of the container's keys is
/// opened, wrapped or rotated.
///
/// # Errors
/// Returns [`SyncError::RecipientBehind`] if nothing tells who founded the organization of a new
/// root (a sync pass over the folder finds out), or another [`SyncError`] on failure.
pub fn accept_container_projection<S: StoragePort + ?Sized>(
    storage: &mut S,
    projection: &Value,
    author: &ContainerMutationAuthor,
    signer_public_keys: &WriterKeyMap,
    group_policies: &StringMap<GroupPrincipalPolicyRef>,
    now_iso: &str,
) -> Result<crate::sync::runner::executor_types::SignedAccessSideEffects, SyncError> {
    crate::sync::trust::vouched_users::accept_signed_container(
        storage,
        &Founders::known_to(author, false),
        ContainerProjectionRef::from_wire(projection),
        signer_public_keys,
        group_policies,
        now_iso,
    )?;
    roles::confirm_signed_projection_access(
        storage,
        roles::VerifiedAccessProjectionRef::from_verified(projection),
        &author.signer_user_id,
        group_policies,
        None,
        now_iso,
    )
}

/// Whether a verified projection is still no older than what this device has
/// verified since. A cached one can fall behind without the server being at
/// fault.
pub(crate) fn container_projection_is_current<S: StoragePort + ?Sized>(
    storage: &mut S,
    projection: &Value,
) -> Result<bool, SyncError> {
    Ok(overtaken_level(storage, projection)?.is_none())
}

/// The folder on the path of `projection` that this device has verified a later state of.
pub(in crate::sync) fn overtaken_level<S: StoragePort + ?Sized>(
    storage: &mut S,
    projection: &Value,
) -> Result<Option<String>, SyncError> {
    let path = projection.get("path").and_then(Value::as_array);
    for bundle in path.into_iter().flatten() {
        if !manifest_is_current(storage, "container", "containerId", bundle)? {
            let id = bundle.pointer("/state/containerId").and_then(Value::as_str);
            return Ok(Some(id.unwrap_or_default().to_owned()));
        }
    }
    Ok(None)
}

/// [`container_projection_is_current`] for a document and every container that
/// its keys are wrapped to.
pub(in crate::sync) fn document_projection_is_current<S: StoragePort + ?Sized>(
    storage: &mut S,
    projection: &Value,
) -> Result<bool, SyncError> {
    if !document_manifest_is_current(storage, projection)? {
        return Ok(false);
    }
    for folder in linked_folder_paths(projection) {
        if !container_projection_is_current(storage, folder)? {
            return Ok(false);
        }
    }
    Ok(true)
}

/// [`container_projection_is_current`] for a document alone. A folder that has
/// changed since does not say that the document has.
pub(in crate::sync) fn document_manifest_is_current<S: StoragePort + ?Sized>(
    storage: &mut S,
    projection: &Value,
) -> Result<bool, SyncError> {
    match projection.get("documentManifest") {
        Some(manifest) => manifest_is_current(storage, "document", "documentId", manifest),
        None => Ok(true),
    }
}

fn manifest_is_current<S: StoragePort + ?Sized>(
    storage: &mut S,
    object_kind: &str,
    id_field: &str,
    bundle: &Value,
) -> Result<bool, SyncError> {
    let Some(state) = bundle.get("state") else {
        return Ok(true);
    };
    let checkpoint = get_access_manifest_checkpoint(
        storage,
        object_kind,
        req_field(state, "organizationId", "manifest state")?,
        req_field(state, id_field, "manifest state")?,
    )?;
    Ok(checkpoint.map(|c| c.epoch) <= state.get("epoch").and_then(Value::as_i64))
}

/// Compares the projections that the server sent along with the one it was asked
/// for, and leaves out those it refuses. Asking for one of them by itself then
/// refuses it again and records why.
#[cfg(test)]
pub(in crate::sync) fn accept_extra_projections<S: StoragePort + ?Sized>(
    storage: &mut S,
    extras: Vec<(String, Value)>,
    now_iso: &str,
) -> Result<Vec<(String, Value)>, SyncError> {
    let mut accepted = Vec::with_capacity(extras.len());
    for (id, projection) in extras {
        match accept_extra_projection(storage, &projection, None, now_iso) {
            Ok(()) => accepted.push((id, projection)),
            Err(SyncError::Keying(_)) => {}
            Err(err) => return Err(err),
        }
    }
    Ok(accepted)
}

/// Accepts one of them.
///
/// # Errors
/// Returns [`SyncError`] if this device has verified a newer state or another history.
pub(in crate::sync) fn accept_extra_projection<S: StoragePort + ?Sized>(
    storage: &mut S,
    projection: &Value,
    only_folders: Option<&Signatures>,
    now_iso: &str,
) -> Result<(), SyncError> {
    if projection.get("documentManifest").is_some() {
        advance_document_manifest_checkpoint(storage, projection, only_folders, true, now_iso)
    } else {
        enforce_container_projection_checkpoint(storage, projection, only_folders, true, now_iso)
    }
}

/// Enforces monotonic `access_manifest_checkpoints` for a single cryptographically
/// verified container writer projection.
pub(in crate::sync) fn enforce_container_projection_checkpoint<S: StoragePort + ?Sized>(
    storage: &mut S,
    projection: &Value,
    only_folders: Option<&Signatures>,
    is_newest: bool,
    now_iso: &str,
) -> Result<(), SyncError> {
    if let Some(path) = projection.get("path").and_then(Value::as_array) {
        let mut links = StringMap::new();
        collect_container_projection_links(projection, &mut links);
        let served = ServedProjectionRef::from_wire(projection);
        run_sync_savepoint(storage, "proj_ctr_cp", |tx| {
            let false_records = hold_to_known_organization(tx, served)?;
            advance_container_path_checkpoints(tx, path, &links, only_folders, is_newest, now_iso)?;
            provenance::record_verified_signature_folders(tx, only_folders)?;
            settle_false_records(tx, false_records, now_iso)
        })?;
    }
    Ok(())
}

/// Enforces monotonic `access_manifest_checkpoints` for a cryptographically
/// verified projection before it is cached or used by a writer/reader.
pub(in crate::sync) fn enforce_and_advance_projection_checkpoints<S: StoragePort + ?Sized>(
    storage: &mut S,
    target: &ProjectionTarget,
    projection: &Value,
    only_folders: Option<&Signatures>,
    now_iso: &str,
) -> Result<(), SyncError> {
    match target {
        ProjectionTarget::Container(_) | ProjectionTarget::ContainerBatch { .. } => {
            enforce_container_projection_checkpoint(
                storage,
                projection,
                only_folders,
                true,
                now_iso,
            )?;
        }
        ProjectionTarget::DeletedContainer(folder) => {
            let parsed = deletion_parse::VerifiedFolderDeletionRef::from_verified(projection);
            deletion::compare_deletion(storage, folder, parsed, only_folders)?;
        }
        ProjectionTarget::Document(_)
        | ProjectionTarget::DocumentBatch { .. }
        | ProjectionTarget::ContainerMetadata { .. } => {
            advance_document_manifest_checkpoint(storage, projection, only_folders, true, now_iso)?;
        }
    }
    Ok(())
}

/// Returns the canonical `snake_case` `KeyingVerificationCode` if `err` is a security
/// incident: a keying refusal, a failed transparency incident write, or a false group policy.
#[must_use]
pub fn keying_incident_code(err: &SyncError) -> Option<&'static str> {
    let refusal = match err {
        SyncError::Keying(r) => Some(r),
        SyncError::TransparencySecurityViolation(v)
            if matches!(
                v.incident.incident_recording,
                IncidentRecordingOutcome::Failed(_)
            ) =>
        {
            Some(&v.refusal)
        }
        SyncError::Repo(RepoError::FalseGroupPolicy(_)) => {
            return Some(KeyingVerificationCode::Unauthorized.as_str());
        }
        _ => None,
    }?;
    Some(match refusal.kind {
        KeyingRefusalKind::Verification(code) => code.as_str(),
        _ => "invalid_shape",
    })
}

/// Best-effort durable persistence of a `security_incidents` row if `err` has a
/// [`keying_incident_code`], returning its [`IncidentRecordingOutcome`].
#[allow(clippy::too_many_arguments)]
pub fn record_keying_security_incident<S: StoragePort + ?Sized>(
    storage: &mut S,
    trust_domain: Option<&str>,
    operation: &str,
    object_kind: &str,
    object_id: Option<&str>,
    organization_id: Option<&str>,
    err: &SyncError,
    now_iso: &str,
) -> IncidentRecordingOutcome {
    let Some(code) = keying_incident_code(err) else {
        return IncidentRecordingOutcome::NotRetained;
    };
    let (op, kind, obj_id, org_id, evidence_hashes) =
        if let SyncError::TransparencySecurityViolation(v) = err {
            (
                operation,
                "unknown",
                Some(v.incident.log_id.as_str()),
                organization_id.or(v.incident.organization_id.as_deref()),
                v.incident.evidence_hashes.clone(),
            )
        } else {
            // Whatever is below a refused root adds to its one incident.
            let (op, kind, obj_id, org_id) = match refused_root(err) {
                Some((org, root)) => (ROOT_REFUSED, "container", Some(root), Some(org)),
                None => incident_subject(err, (operation, object_kind, object_id, organization_id)),
            };
            (op, kind, obj_id, org_id, StringMap::new())
        };
    let write = SecurityIncidentWrite {
        trust_domain: trust_domain.map(str::to_owned),
        code: code.to_owned(),
        operation: op.to_owned(),
        object_kind: kind.to_owned(),
        object_id: obj_id.map(str::to_owned),
        organization_id: org_id.map(str::to_owned),
        evidence_hashes,
        detected_at: now_iso.to_owned(),
        last_detected_at: now_iso.to_owned(),
        occurrence_count: 1,
    };
    match append_security_incident(storage, &write) {
        Ok(Some(rec)) => IncidentRecordingOutcome::Recorded {
            incident_id: rec.id,
        },
        Ok(None) => IncidentRecordingOutcome::NotRetained,
        Err(err) => IncidentRecordingOutcome::Failed(err.to_string()),
    }
}
#[cfg(test)]
#[path = "linked_folder_state_tests.rs"]
mod linked_folder_state_tests;
