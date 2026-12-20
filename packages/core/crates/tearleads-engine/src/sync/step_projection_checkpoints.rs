//! Monotonic `access_manifest_checkpoints` enforcement and durable
//! `security_incidents` persistence for verified projections and sync lanes.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::Value;
use tearleads_client::ports::{SqlQuery, StoragePort};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, advance_access_manifest_checkpoint, get_access_manifest_checkpoint,
};
use tearleads_client::repos::incidents::{SecurityIncidentWrite, append_security_incident};
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::{KeyingRefusal, KeyingRefusalKind, KeyingVerificationCode};

use super::document_stale_heal_support::req_field;
use super::group_owners::check_stored_group_owners;
use super::mutations::{GroupPrincipalPolicyRef, verify_container_writer_projection};
use super::served_organization::{
    hold_to_known_organization, incident_operation, settle_false_records,
};
use super::step_projection::ProjectionTarget;
use super::{SyncError, WriterKeyMap};

const MAX_CHECKPOINT_LINEAGE_STEPS: usize = 2048;

fn map_checkpoint_err(err: RepoError) -> SyncError {
    match err {
        RepoError::RollbackDetected { .. } => SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::Rollback,
            "access manifest is older than the local checkpoint",
        )),
        RepoError::EquivocationDetected { .. } => SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::Equivocation,
            "access manifest conflicts with the local checkpoint",
        )),
        other => SyncError::Repo(other),
    }
}

fn collect_manifest_links(bundles: &[Value], out: &mut StringMap<(Option<String>, i64)>) {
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

fn collect_container_projection_links(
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

fn manifest_descends_from_checkpoint(
    head_hash: &str,
    existing: &AccessManifestCheckpoint,
    links: &StringMap<(Option<String>, i64)>,
) -> bool {
    let mut cursor = Some(head_hash);
    let mut seen: BTreeSet<&str> = BTreeSet::new();
    while let Some(mh) = cursor {
        if mh == existing.manifest_hash {
            return true;
        }
        if !seen.insert(mh) || seen.len() >= MAX_CHECKPOINT_LINEAGE_STEPS {
            return false;
        }
        let Some((prev, epoch)) = links.get(mh) else {
            return false;
        };
        if *epoch < existing.epoch {
            return false;
        }
        cursor = prev.as_deref();
    }
    false
}

fn advance_checked_checkpoint<S: StoragePort + ?Sized>(
    storage: &mut S,
    candidate: &AccessManifestCheckpoint,
    links: &StringMap<(Option<String>, i64)>,
) -> Result<(), SyncError> {
    if let Some(existing) = get_access_manifest_checkpoint(
        storage,
        &candidate.object_kind,
        &candidate.organization_id,
        &candidate.object_id,
    )
    .map_err(map_checkpoint_err)?
        && candidate.epoch > existing.epoch
        && !manifest_descends_from_checkpoint(&candidate.manifest_hash, &existing, links)
    {
        return Err(SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::Equivocation,
            "access manifest does not descend from the local checkpoint",
        )));
    }
    let _ = advance_access_manifest_checkpoint(storage, candidate).map_err(map_checkpoint_err)?;
    Ok(())
}

fn run_checkpoint_savepoint<S: StoragePort + ?Sized, F>(
    storage: &mut S,
    name: &str,
    work: F,
) -> Result<(), SyncError>
where
    F: FnOnce(&mut S) -> Result<(), SyncError>,
{
    let _ = storage.exec(&SqlQuery {
        sql: format!("SAVEPOINT {name}"),
        bindings: Vec::new(),
    })?;
    match work(storage) {
        Ok(()) => {
            let _ = storage.exec(&SqlQuery {
                sql: format!("RELEASE SAVEPOINT {name}"),
                bindings: Vec::new(),
            })?;
            Ok(())
        }
        Err(err) => {
            let _ = storage.exec(&SqlQuery {
                sql: format!("ROLLBACK TO SAVEPOINT {name}"),
                bindings: Vec::new(),
            });
            let _ = storage.exec(&SqlQuery {
                sql: format!("RELEASE SAVEPOINT {name}"),
                bindings: Vec::new(),
            });
            Err(err)
        }
    }
}

fn advance_container_path_checkpoints<S: StoragePort + ?Sized>(
    storage: &mut S,
    path: &[Value],
    links: &StringMap<(Option<String>, i64)>,
    now_iso: &str,
) -> Result<(), SyncError> {
    for bundle in path {
        let mh = req_field(bundle, "manifestHash", "container path bundle")?;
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
        )?;
    }
    Ok(())
}

pub(super) fn advance_document_manifest_checkpoint<S: StoragePort + ?Sized>(
    storage: &mut S,
    doc_projection: &Value,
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
    if let Some(auth_paths) = doc_projection
        .get("authorizingContainerPaths")
        .and_then(Value::as_array)
    {
        for entry in auth_paths {
            collect_container_projection_links(entry, &mut ctr_links);
        }
    }
    run_checkpoint_savepoint(storage, "proj_doc_cp", |tx| {
        let false_records = hold_to_known_organization(tx, doc_projection)?;
        advance_checked_checkpoint(
            tx,
            &AccessManifestCheckpoint {
                object_kind: "document".to_owned(),
                organization_id: org_id.to_owned(),
                object_id: doc_id.to_owned(),
                epoch,
                manifest_hash: mh.to_owned(),
                updated_at: now_iso.to_owned(),
            },
            &doc_links,
        )?;
        if let Some(auth_paths) = doc_projection
            .get("authorizingContainerPaths")
            .and_then(Value::as_array)
        {
            for entry in auth_paths {
                if let Some(path) = entry.get("path").and_then(Value::as_array) {
                    advance_container_path_checkpoints(tx, path, &ctr_links, now_iso)?;
                }
            }
        }
        settle_false_records(tx, false_records, now_iso)
    })
}

/// Verifies a container the server sent and refuses it if it names a group of
/// another organization, or if this device knows any container on its path in
/// another organization, or has already verified a newer state or another history
/// of it.
///
/// Signatures alone do not show that: an older state is signed too, and still
/// lists members who have left. Call this before any of the container's keys is
/// opened, wrapped or rotated.
///
/// # Errors
/// Returns [`SyncError`] if verification or the checkpoint comparison fails.
pub fn accept_container_projection<S: StoragePort + ?Sized>(
    storage: &mut S,
    projection: &Value,
    signer_public_keys: &WriterKeyMap,
    group_policies: &StringMap<GroupPrincipalPolicyRef>,
    now_iso: &str,
) -> Result<(), SyncError> {
    verify_container_writer_projection(projection, &[], signer_public_keys, group_policies)?;
    check_stored_group_owners(storage, projection, group_policies)?;
    enforce_container_projection_checkpoint(storage, projection, now_iso)
}

/// Whether a verified projection is still no older than what this device has
/// verified since. A cached one can fall behind without the server being at
/// fault.
pub(crate) fn container_projection_is_current<S: StoragePort + ?Sized>(
    storage: &mut S,
    projection: &Value,
) -> Result<bool, SyncError> {
    let path = projection.get("path").and_then(Value::as_array);
    for bundle in path.into_iter().flatten() {
        if !manifest_is_current(storage, "container", "containerId", bundle)? {
            return Ok(false);
        }
    }
    Ok(true)
}

/// [`container_projection_is_current`] for a document and every container that
/// its keys are wrapped to.
pub(super) fn document_projection_is_current<S: StoragePort + ?Sized>(
    storage: &mut S,
    projection: &Value,
) -> Result<bool, SyncError> {
    if let Some(manifest) = projection.get("documentManifest")
        && !manifest_is_current(storage, "document", "documentId", manifest)?
    {
        return Ok(false);
    }
    let paths = projection.get("authorizingContainerPaths");
    for container in paths.and_then(Value::as_array).into_iter().flatten() {
        if !container_projection_is_current(storage, container)? {
            return Ok(false);
        }
    }
    Ok(true)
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
pub(super) fn accept_extra_projections<S: StoragePort + ?Sized>(
    storage: &mut S,
    extras: Vec<(String, Value)>,
    now_iso: &str,
) -> Result<Vec<(String, Value)>, SyncError> {
    let mut accepted = Vec::with_capacity(extras.len());
    for (id, projection) in extras {
        let compared = if projection.get("documentManifest").is_some() {
            advance_document_manifest_checkpoint(storage, &projection, now_iso)
        } else {
            enforce_container_projection_checkpoint(storage, &projection, now_iso)
        };
        match compared {
            Ok(()) => accepted.push((id, projection)),
            Err(SyncError::Keying(_)) => {}
            Err(err) => return Err(err),
        }
    }
    Ok(accepted)
}

/// Enforces monotonic `access_manifest_checkpoints` for a single cryptographically
/// verified container writer projection.
fn enforce_container_projection_checkpoint<S: StoragePort + ?Sized>(
    storage: &mut S,
    projection: &Value,
    now_iso: &str,
) -> Result<(), SyncError> {
    if let Some(path) = projection.get("path").and_then(Value::as_array) {
        let mut links = StringMap::new();
        collect_container_projection_links(projection, &mut links);
        run_checkpoint_savepoint(storage, "proj_ctr_cp", |tx| {
            let false_records = hold_to_known_organization(tx, projection)?;
            advance_container_path_checkpoints(tx, path, &links, now_iso)?;
            settle_false_records(tx, false_records, now_iso)
        })?;
    }
    Ok(())
}

/// Enforces monotonic `access_manifest_checkpoints` for a cryptographically
/// verified projection before it is cached or used by a writer/reader.
pub(super) fn enforce_and_advance_projection_checkpoints<S: StoragePort + ?Sized>(
    storage: &mut S,
    target: &ProjectionTarget,
    projection: &Value,
    now_iso: &str,
) -> Result<(), SyncError> {
    match target {
        ProjectionTarget::Container(_) | ProjectionTarget::ContainerBatch { .. } => {
            enforce_container_projection_checkpoint(storage, projection, now_iso)?;
        }
        ProjectionTarget::Document(_)
        | ProjectionTarget::DocumentBatch { .. }
        | ProjectionTarget::ContainerMetadata { .. } => {
            advance_document_manifest_checkpoint(storage, projection, now_iso)?;
        }
    }
    Ok(())
}

/// Returns the canonical `snake_case` `KeyingVerificationCode` if `err` is a
/// keying verification refusal (`SyncError::Keying`).
#[must_use]
pub fn keying_incident_code(err: &SyncError) -> Option<&'static str> {
    match err {
        SyncError::Keying(refusal) => match refusal.kind {
            KeyingRefusalKind::Verification(code) => Some(code.as_str()),
            _ => Some("invalid_shape"),
        },
        SyncError::Repo(RepoError::FalseGroupPolicy { .. }) => {
            Some(KeyingVerificationCode::Unauthorized.as_str())
        }
        _ => None,
    }
}

/// Operation of an incident about a group whose stored policy is false. The app
/// tells the user that this device had accepted it.
const FALSE_GROUP_ACCEPTED: &str = "group.accepted";

/// Best-effort durable persistence of a `security_incidents` row whenever a
/// keying verification refusal (`SyncError::Keying`) occurs.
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
) {
    let Some(code) = keying_incident_code(err) else {
        return;
    };
    // One incident for the group, whatever was being done with it.
    let (operation, object_kind, object_id, organization_id) = match err {
        SyncError::Repo(RepoError::FalseGroupPolicy {
            organization_id,
            group_id,
        }) => (
            FALSE_GROUP_ACCEPTED,
            "principal",
            Some(group_id.as_str()),
            Some(organization_id.as_str()),
        ),
        _ => (operation, object_kind, object_id, organization_id),
    };
    let _ = append_security_incident(
        storage,
        &SecurityIncidentWrite {
            trust_domain: trust_domain.map(str::to_owned),
            code: code.to_owned(),
            operation: incident_operation(err, operation).to_owned(),
            object_kind: object_kind.to_owned(),
            object_id: object_id.map(str::to_owned),
            organization_id: organization_id.map(str::to_owned),
            evidence_hashes: BTreeMap::new(),
            detected_at: now_iso.to_owned(),
            last_detected_at: now_iso.to_owned(),
            occurrence_count: 1,
        },
    );
}

/// Records `err`, refused while verifying `target`, as a security incident.
pub(super) fn record_projection_incident<S: StoragePort + ?Sized>(
    storage: &mut S,
    target: &ProjectionTarget,
    api_origin: &str,
    err: &SyncError,
    now_iso: &str,
) {
    let (operation, object_kind, object_id) = match target {
        ProjectionTarget::Container(id)
        | ProjectionTarget::ContainerBatch { primary_id: id, .. }
        | ProjectionTarget::ContainerMetadata {
            container_id: id, ..
        } => ("container.destination.verify", "container", id),
        ProjectionTarget::Document(id) | ProjectionTarget::DocumentBatch { primary_id: id, .. } => {
            ("document.sync", "document", id)
        }
    };
    record_keying_security_incident(
        storage,
        Some(api_origin),
        operation,
        object_kind,
        Some(object_id),
        None,
        err,
        now_iso,
    );
}
