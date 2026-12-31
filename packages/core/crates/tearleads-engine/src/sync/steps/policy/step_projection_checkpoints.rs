//! Monotonic `access_manifest_checkpoints` enforcement and durable
//! `security_incidents` persistence for verified projections and sync lanes.

#[cfg(test)]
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

pub(in crate::sync) use super::parse::step_projection_parse::{
    ContainerPathSliceWire, collect_container_projection_links, collect_manifest_links,
    linked_folder_leaf_id, linked_folder_paths,
};
use super::parse::step_projection_parse::{
    ManifestLinkMap, ParsedManifestCurrencyRef, container_path_bundles,
    document_linked_container_paths, extract_container_checkpoint_parts,
    parse_container_path_checkpoint_entry, parse_container_path_currency_entry,
    parse_document_checkpoint_wire, parse_document_linked_containers,
    parse_document_manifest_currency, projection_has_document_manifest,
};
use super::step_projection::ProjectionTarget;
use crate::backup::IncidentRecordingOutcome;
use crate::sync::crawl::containers::container_roles as roles;
pub use crate::sync::documents::document_link_set::submit::record_link_set_rewind_for_document;
use crate::sync::mutations::projection_signers::Signatures;
use crate::sync::mutations::{ContainerMutationAuthor, GroupPrincipalPolicyRef};
use crate::sync::projections::{deletion, deletion_parse};
use crate::sync::provenance::access_records as provenance;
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

/// `is_newest` says whether the server has just given these states as its newest ones.
pub(in crate::sync) fn advance_container_path_checkpoints<S: StoragePort + ?Sized>(
    storage: &mut S,
    path: ContainerPathSliceWire<'_>,
    links: &ManifestLinkMap,
    only_folders: Option<&Signatures>,
    is_newest: bool,
    now_iso: &str,
) -> Result<(), SyncError> {
    for bundle in path.as_slice() {
        let Some(entry) = parse_container_path_checkpoint_entry(bundle, only_folders)? else {
            continue;
        };
        advance_checked_checkpoint(
            storage,
            &AccessManifestCheckpoint {
                object_kind: "container".to_owned(),
                organization_id: entry.organization_id.to_owned(),
                object_id: entry.object_id.to_owned(),
                epoch: entry.epoch,
                manifest_hash: entry.manifest_hash.to_owned(),
                updated_at: now_iso.to_owned(),
            },
            links,
            is_newest,
        )?;
        roles::parse_signed_container_state(entry.state).map_or(Ok(()), |s| {
            roles::confirm_signed_container(storage, &s, now_iso)
        })?;
        let ev = provenance::extract_access_event_from_bundle(
            entry.bundle,
            VerifiedAccessObjectKind::Container,
        );
        provenance::record_verified_access_event(storage, ev)?;
    }
    Ok(())
}

pub(in crate::sync) fn advance_document_manifest_checkpoint<S: StoragePort + ?Sized>(
    storage: &mut S,
    doc_projection: ServedProjectionRef<'_>,
    only_folders: Option<&Signatures>,
    is_newest: bool,
    now_iso: &str,
) -> Result<(), SyncError> {
    let parsed = parse_document_checkpoint_wire(doc_projection)?;
    run_sync_savepoint(storage, "proj_doc_cp", |tx| {
        let false_records = hold_to_known_organization_for(tx, doc_projection, only_folders)?;
        let checkpoint = AccessManifestCheckpoint {
            object_kind: "document".to_owned(),
            organization_id: parsed.doc_entry.organization_id.to_owned(),
            object_id: parsed.doc_entry.object_id.to_owned(),
            epoch: parsed.doc_entry.epoch,
            manifest_hash: parsed.doc_entry.manifest_hash.to_owned(),
            updated_at: now_iso.to_owned(),
        };
        advance_checked_checkpoint(tx, &checkpoint, &parsed.doc_links, is_newest)?;
        for path in document_linked_container_paths(doc_projection) {
            advance_container_path_checkpoints(
                tx,
                path,
                &parsed.ctr_links,
                only_folders,
                is_newest,
                now_iso,
            )?;
        }
        let events =
            provenance::extract_document_projection_events(doc_projection.as_value(), only_folders);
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
    projection: ServedProjectionRef<'_>,
    author: &ContainerMutationAuthor,
    signer_public_keys: &WriterKeyMap,
    group_policies: &StringMap<GroupPrincipalPolicyRef>,
    now_iso: &str,
) -> Result<crate::sync::runner::executor_types::SignedAccessSideEffects, SyncError> {
    let raw = projection.as_value();
    crate::sync::trust::vouched_users::accept_signed_container(
        storage,
        &Founders::known_to(author, false),
        ContainerProjectionRef::from_wire(raw),
        signer_public_keys,
        group_policies,
        now_iso,
    )?;
    roles::confirm_signed_projection_access(
        storage,
        roles::VerifiedAccessProjectionRef::from_verified(raw),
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
    projection: ServedProjectionRef<'_>,
) -> Result<bool, SyncError> {
    Ok(overtaken_level(storage, projection)?.is_none())
}

/// The folder on the path of `projection` that this device has verified a later state of.
pub(in crate::sync) fn overtaken_level<S: StoragePort + ?Sized>(
    storage: &mut S,
    projection: ServedProjectionRef<'_>,
) -> Result<Option<String>, SyncError> {
    for bundle in container_path_bundles(projection) {
        let Some(entry) = parse_container_path_currency_entry(bundle)? else {
            continue;
        };
        if !manifest_currency_is_current(storage, entry)? {
            return Ok(Some(entry.object_id.to_owned()));
        }
    }
    Ok(None)
}

/// [`container_projection_is_current`] for a document and every container that
/// its keys are wrapped to.
pub(in crate::sync) fn document_projection_is_current<S: StoragePort + ?Sized>(
    storage: &mut S,
    projection: ServedProjectionRef<'_>,
) -> Result<bool, SyncError> {
    if !document_manifest_is_current(storage, projection)? {
        return Ok(false);
    }
    for folder in parse_document_linked_containers(projection) {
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
    projection: ServedProjectionRef<'_>,
) -> Result<bool, SyncError> {
    match parse_document_manifest_currency(projection)? {
        Some(entry) => manifest_currency_is_current(storage, entry),
        None => Ok(true),
    }
}

fn manifest_currency_is_current<S: StoragePort + ?Sized>(
    storage: &mut S,
    entry: ParsedManifestCurrencyRef<'_>,
) -> Result<bool, SyncError> {
    let checkpoint = get_access_manifest_checkpoint(
        storage,
        entry.object_kind,
        entry.organization_id,
        entry.object_id,
    )?;
    Ok(checkpoint.map(|c| c.epoch) <= entry.epoch)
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
        match accept_extra_projection(
            storage,
            ServedProjectionRef::from_wire(&projection),
            None,
            now_iso,
        ) {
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
    projection: ServedProjectionRef<'_>,
    only_folders: Option<&Signatures>,
    now_iso: &str,
) -> Result<(), SyncError> {
    if projection_has_document_manifest(projection) {
        advance_document_manifest_checkpoint(storage, projection, only_folders, true, now_iso)
    } else {
        enforce_container_projection_checkpoint(storage, projection, only_folders, true, now_iso)
    }
}

/// Enforces monotonic `access_manifest_checkpoints` for a single cryptographically
/// verified container writer projection.
pub(in crate::sync) fn enforce_container_projection_checkpoint<S: StoragePort + ?Sized>(
    storage: &mut S,
    projection: ServedProjectionRef<'_>,
    only_folders: Option<&Signatures>,
    is_newest: bool,
    now_iso: &str,
) -> Result<(), SyncError> {
    if let Some((path, links)) = extract_container_checkpoint_parts(projection) {
        run_sync_savepoint(storage, "proj_ctr_cp", |tx| {
            let false_records = hold_to_known_organization(tx, projection)?;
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
    projection: ServedProjectionRef<'_>,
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
            let parsed =
                deletion_parse::VerifiedFolderDeletionRef::from_verified(projection.as_value());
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

/// Target metadata describing a refused keying or sync operation for
/// [`record_keying_security_incident`].
#[derive(Debug, Clone, Copy)]
pub struct KeyingIncidentSubject<'a> {
    /// API origin / trust domain, if applicable.
    pub trust_domain: Option<&'a str>,
    /// Operation name (for example `"container.destination.verify"`).
    pub operation: &'a str,
    /// Object kind (`"container"`, `"document"`, `"blob"`, `"principal"`, `"user"`, `"unknown"`).
    pub object_kind: &'a str,
    /// Object identifier, if known.
    pub object_id: Option<&'a str>,
    /// Owning organization identifier, if known.
    pub organization_id: Option<&'a str>,
}

impl<'a> KeyingIncidentSubject<'a> {
    /// Subject for a principal or auth operation without a specific object or organization ID.
    #[must_use]
    pub const fn principal(trust_domain: Option<&'a str>, operation: &'a str) -> Self {
        Self {
            trust_domain,
            operation,
            object_kind: "principal",
            object_id: None,
            organization_id: None,
        }
    }
}

/// Best-effort durable persistence of a principal/auth `security_incidents` row.
pub fn record_principal_security_incident<S: StoragePort + ?Sized>(
    storage: &mut S,
    trust_domain: Option<&str>,
    operation: &str,
    err: &SyncError,
    now_iso: &str,
) -> IncidentRecordingOutcome {
    let subject = KeyingIncidentSubject::principal(trust_domain, operation);
    record_keying_security_incident(storage, &subject, err, now_iso)
}

/// Best-effort durable persistence of a `security_incidents` row if `err` has a
/// [`keying_incident_code`], returning its [`IncidentRecordingOutcome`].
pub fn record_keying_security_incident<S: StoragePort + ?Sized>(
    storage: &mut S,
    subject: &KeyingIncidentSubject<'_>,
    err: &SyncError,
    now_iso: &str,
) -> IncidentRecordingOutcome {
    let Some(code) = keying_incident_code(err) else {
        return IncidentRecordingOutcome::NotRetained;
    };
    let (op, kind, obj_id, org_id, evidence_hashes) =
        if let SyncError::TransparencySecurityViolation(v) = err {
            (
                subject.operation,
                "unknown",
                Some(v.incident.log_id.as_str()),
                subject
                    .organization_id
                    .or(v.incident.organization_id.as_deref()),
                v.incident.evidence_hashes.clone(),
            )
        } else {
            // Whatever is below a refused root adds to its one incident.
            let (op, kind, obj_id, org_id) = match refused_root(err) {
                Some((org, root)) => (ROOT_REFUSED, "container", Some(root), Some(org)),
                None => incident_subject(
                    err,
                    (
                        subject.operation,
                        subject.object_kind,
                        subject.object_id,
                        subject.organization_id,
                    ),
                ),
            };
            (op, kind, obj_id, org_id, StringMap::new())
        };
    let write = SecurityIncidentWrite {
        trust_domain: subject.trust_domain.map(str::to_owned),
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
