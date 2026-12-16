//! Monotonic `access_manifest_checkpoints` enforcement and durable
//! `security_incidents` persistence for verified projections and sync lanes.

use std::collections::BTreeMap;

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::RepoError;
use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, advance_access_manifest_checkpoint,
};
use tearleads_client::repos::incidents::{SecurityIncidentWrite, append_security_incident};
use tearleads_core::keying::{KeyingRefusal, KeyingRefusalKind, KeyingVerificationCode};

use super::SyncError;
use super::document_stale_heal_support::req_field;
use super::step_projection::ProjectionTarget;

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

fn advance_container_path_checkpoints<S: StoragePort + ?Sized>(
    storage: &mut S,
    path: &[Value],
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
        let _ = advance_access_manifest_checkpoint(
            storage,
            &AccessManifestCheckpoint {
                object_kind: "container".to_owned(),
                organization_id: org_id.to_owned(),
                object_id: cid.to_owned(),
                epoch,
                manifest_hash: mh.to_owned(),
                updated_at: now_iso.to_owned(),
            },
        )
        .map_err(map_checkpoint_err)?;
    }
    Ok(())
}

fn advance_document_manifest_checkpoint<S: StoragePort + ?Sized>(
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
    let _ = advance_access_manifest_checkpoint(
        storage,
        &AccessManifestCheckpoint {
            object_kind: "document".to_owned(),
            organization_id: org_id.to_owned(),
            object_id: doc_id.to_owned(),
            epoch,
            manifest_hash: mh.to_owned(),
            updated_at: now_iso.to_owned(),
        },
    )
    .map_err(map_checkpoint_err)?;
    if let Some(auth_paths) = doc_projection
        .get("authorizingContainerPaths")
        .and_then(Value::as_array)
    {
        for entry in auth_paths {
            if let Some(path) = entry.get("path").and_then(Value::as_array) {
                advance_container_path_checkpoints(storage, path, now_iso)?;
            }
        }
    }
    Ok(())
}

/// Enforces monotonic `access_manifest_checkpoints` for a single cryptographically
/// verified container writer projection (e.g. during grant revocation).
///
/// # Errors
/// Returns [`SyncError::Keying`] on checkpoint rollback/equivocation or
/// [`SyncError::Port`] on SQLite failure.
pub fn enforce_container_projection_checkpoint<S: StoragePort + ?Sized>(
    storage: &mut S,
    projection: &Value,
    now_iso: &str,
) -> Result<(), SyncError> {
    if let Some(path) = projection.get("path").and_then(Value::as_array) {
        advance_container_path_checkpoints(storage, path, now_iso)?;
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
            if let Some(path) = projection.get("path").and_then(Value::as_array) {
                advance_container_path_checkpoints(storage, path, now_iso)?;
            }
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
        _ => None,
    }
}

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
    let _ = append_security_incident(
        storage,
        &SecurityIncidentWrite {
            trust_domain: trust_domain.map(str::to_owned),
            code: code.to_owned(),
            operation: operation.to_owned(),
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
