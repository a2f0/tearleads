//! Writer-projection query construction, batch response decoding, and staged
//! policy batch filtering for [`crate::sync::steps::policy::step_projection::FetchVerifiedProjectionStep`].

use serde_json::{Map, Value};
use tearleads_client::ports::StoragePort;
use tearleads_core::canonical::StringMap;

use crate::sync::SyncError;
use crate::sync::crawl::containers::container_roles::signed_metadata_document_id;
use crate::sync::mutations::author::GroupPrincipalPolicyRef;
use crate::sync::mutations::projection_signers::Signatures;
use crate::sync::mutations::projection_verify::parse as pv;
use crate::sync::proj::projections_citations::{
    DecodedContainerProjectionItem, DecodedDocumentProjectionItem, ProjectionBatchFailure,
    UsedHeldCitations,
};
use crate::sync::proj::projections_wire::{
    HeldProjectionCitations, decode_container_writer_projections_batch,
    decode_document_writer_projections_batch,
};
use crate::sync::projections::INCLUDE_DELETION_PROOFS;
use crate::sync::projections::deletion::{DeletedFolder, extract_deletion};
use crate::sync::runner::executor::{container_projection_org_id, projection_org_id};
use crate::sync::runner::executor_principals::StagedGroupPolicyWarmup;
use crate::sync::runner::executor_trust::{
    extract_container_projection_item, extract_document_projection_item,
};
use crate::sync::steps::policy::step_projection::ProjectionTarget;
use crate::sync::steps::policy::step_projection_signers::retain_staged_for_group_refs;
use crate::sync::trust::group_owners::check_group_owners;
use crate::sync::trust::root_founders::check_organization;
use crate::sync::trust::served_organization::ServedProjectionRef as Served;

#[inline(never)]
pub(in crate::sync) fn build_projection_query_body(
    target: &ProjectionTarget,
    held: &HeldProjectionCitations,
) -> Result<(&'static str, Map<String, Value>, bool), SyncError> {
    let (endpoint, field, id_values): (&'static str, &'static str, Vec<Value>) = match target {
        ProjectionTarget::Document(did) => {
            if did.is_empty() {
                return Err(SyncError::protocol("documentIds contains empty ID"));
            }
            (
                "/documents/writer-projections/query",
                "documentIds",
                vec![Value::String(did.clone())],
            )
        }
        ProjectionTarget::DocumentBatch {
            primary_id,
            extra_ids,
        } => {
            if primary_id.is_empty() || extra_ids.iter().any(String::is_empty) {
                return Err(SyncError::protocol("documentIds contains empty ID"));
            }
            let mut ids = Vec::with_capacity(1 + extra_ids.len());
            ids.push(Value::String(primary_id.clone()));
            for eid in extra_ids {
                ids.push(Value::String(eid.clone()));
            }
            ("/documents/writer-projections/query", "documentIds", ids)
        }
        ProjectionTarget::Container(cid)
        | ProjectionTarget::DeletedContainer(DeletedFolder { id: cid, .. }) => {
            if cid.is_empty() {
                return Err(SyncError::protocol("containerIds contains empty ID"));
            }
            (
                "/containers/writer-projections/query",
                "containerIds",
                vec![Value::String(cid.clone())],
            )
        }
        ProjectionTarget::ContainerBatch {
            primary_id,
            extra_ids,
        } => {
            if primary_id.is_empty() || extra_ids.iter().any(String::is_empty) {
                return Err(SyncError::protocol("containerIds contains empty ID"));
            }
            let mut ids = Vec::with_capacity(1 + extra_ids.len());
            ids.push(Value::String(primary_id.clone()));
            for eid in extra_ids {
                ids.push(Value::String(eid.clone()));
            }
            ("/containers/writer-projections/query", "containerIds", ids)
        }
        ProjectionTarget::ContainerMetadata {
            container_id,
            extra_containers,
            ..
        } => {
            if container_id.is_empty()
                || extra_containers
                    .iter()
                    .any(|(cid, did)| cid.is_empty() || did.is_empty())
            {
                return Err(SyncError::protocol("containerIds contains empty ID"));
            }
            let mut ids = Vec::with_capacity(1 + extra_containers.len());
            ids.push(Value::String(container_id.clone()));
            for (ecid, _) in extra_containers {
                ids.push(Value::String(ecid.clone()));
            }
            ("/containers/writer-projections/query", "containerIds", ids)
        }
    };
    let mut body = Map::new();
    body.insert(field.to_owned(), Value::Array(id_values));
    if matches!(target, ProjectionTarget::ContainerMetadata { .. }) {
        body.insert("includeMetadataDocument".to_owned(), Value::Bool(true));
    }
    if matches!(target, ProjectionTarget::DeletedContainer(_)) {
        body.insert(INCLUDE_DELETION_PROOFS.to_owned(), Value::Bool(true));
    }
    let citations = held.to_request_json();
    let has_citations = citations.is_some();
    if let Some(c) = citations {
        body.insert("knownCitations".to_owned(), c);
    }
    Ok((endpoint, body, has_citations))
}

pub(in crate::sync) type DecodedProjectionQuery = (Value, Vec<(String, Value)>, UsedHeldCitations);

fn batch_failure_to_sync_error(failure: ProjectionBatchFailure) -> SyncError {
    SyncError::http_status(failure.status, failure.code, failure.error, None, None)
}

#[inline(never)]
fn decode_document_batch_result(
    primary_id: &str,
    extra_ids: &[String],
    resp: &Value,
    held: &HeldProjectionCitations,
) -> Result<DecodedProjectionQuery, SyncError> {
    let mut ids = Vec::with_capacity(1 + extra_ids.len());
    ids.push(primary_id.to_owned());
    ids.extend(extra_ids.iter().cloned());
    let batch = decode_document_writer_projections_batch(resp, &ids, held)?;
    let mut primary_opt = None;
    let mut extras = Vec::new();
    for item in batch.results {
        match item {
            DecodedDocumentProjectionItem::Projection {
                document_id,
                projection,
            } if document_id == primary_id => {
                primary_opt = Some(projection);
            }
            DecodedDocumentProjectionItem::Failure {
                document_id,
                failure,
            } if document_id == primary_id => return Err(batch_failure_to_sync_error(failure)),
            DecodedDocumentProjectionItem::Projection {
                document_id,
                projection,
            } => extras.push((document_id, projection)),
            DecodedDocumentProjectionItem::Failure { .. } => {}
        }
    }
    let primary = primary_opt.ok_or_else(|| {
        SyncError::Protocol(format!("document projection query omitted {primary_id}"))
    })?;
    Ok((primary, extras, batch.used_citations))
}

#[inline(never)]
fn decode_container_batch_result(
    primary_id: &str,
    extra_ids: &[String],
    resp: &Value,
    held: &HeldProjectionCitations,
) -> Result<DecodedProjectionQuery, SyncError> {
    let mut ids = Vec::with_capacity(1 + extra_ids.len());
    ids.push(primary_id.to_owned());
    ids.extend(extra_ids.iter().cloned());
    let batch = decode_container_writer_projections_batch(resp, &ids, held)?;
    let mut primary_opt = None;
    let mut extras = Vec::new();
    for item in batch.results {
        match item {
            DecodedContainerProjectionItem::Projection {
                container_id,
                projection,
                ..
            } if container_id == primary_id => {
                primary_opt = Some(projection);
            }
            DecodedContainerProjectionItem::Failure {
                container_id,
                failure,
                ..
            } if container_id == primary_id => return Err(batch_failure_to_sync_error(failure)),
            DecodedContainerProjectionItem::Projection {
                container_id,
                projection,
                ..
            } => extras.push((container_id, projection)),
            DecodedContainerProjectionItem::Failure { .. } => {}
        }
    }
    let primary = primary_opt.ok_or_else(|| {
        SyncError::Protocol(format!(
            "container projection batch missing primary container {primary_id}"
        ))
    })?;
    Ok((primary, extras, batch.used_citations))
}

fn attach_authorizing_container_path(
    metadata_document: Option<Value>,
    container_id: &str,
    expected_did: &str,
    container_proj: &Value,
) -> Result<Option<Value>, SyncError> {
    let Some(meta_val) = metadata_document else {
        return Ok(None);
    };
    let Value::Object(mut meta_obj) = meta_val else {
        return Err(SyncError::Protocol(format!(
            "container {container_id} metadataDocument must be an object"
        )));
    };
    if meta_obj.get("documentId").and_then(Value::as_str) != Some(expected_did) {
        return Err(SyncError::Crypto(format!(
            "container {container_id} metadataDocument documentId disagrees with expected {expected_did}"
        )));
    }
    if signed_metadata_document_id(container_proj) != Some(expected_did) {
        return Err(SyncError::Crypto(format!(
            "container {container_id} signed head names another metadata document than {expected_did}"
        )));
    }
    let mut auth_path = container_proj.clone();
    let policy_evidence = auth_path
        .as_object_mut()
        .and_then(|o| o.remove("policyEvidence"));
    meta_obj.insert(
        "authorizingContainerPaths".to_owned(),
        Value::Array(vec![auth_path]),
    );
    if let Some(pe) = policy_evidence {
        meta_obj.insert("policyEvidence".to_owned(), pe);
    }
    Ok(Some(Value::Object(meta_obj)))
}

#[inline(never)]
fn decode_container_metadata_result(
    container_id: &str,
    document_id: &str,
    extra_containers: &[(String, String)],
    resp: &Value,
    held: &HeldProjectionCitations,
) -> Result<DecodedProjectionQuery, SyncError> {
    let mut ids = Vec::with_capacity(1 + extra_containers.len());
    ids.push(container_id.to_owned());
    ids.extend(extra_containers.iter().map(|(ecid, _)| ecid.clone()));
    let batch = decode_container_writer_projections_batch(resp, &ids, held)?;
    let mut primary_meta = None;
    let mut extras = Vec::with_capacity(1 + extra_containers.len() * 2);
    for item in batch.results {
        match item {
            DecodedContainerProjectionItem::Failure {
                container_id: cid,
                failure,
                ..
            } if cid == container_id => return Err(batch_failure_to_sync_error(failure)),
            DecodedContainerProjectionItem::Failure { .. } => {}
            DecodedContainerProjectionItem::Projection {
                container_id: cid,
                projection: container_proj,
                metadata_document,
                metadata_document_failure,
            } => {
                let is_primary = cid == container_id;
                let expected_did = if is_primary {
                    document_id
                } else if let Some((_, edid)) =
                    extra_containers.iter().find(|(ecid, _)| ecid == &cid)
                {
                    edid.as_str()
                } else {
                    continue;
                };
                if is_primary
                    && signed_metadata_document_id(&container_proj)
                        .is_some_and(|signed| signed != expected_did)
                {
                    return Ok((container_proj, Vec::new(), batch.used_citations));
                }
                if let Some(fail) = metadata_document_failure {
                    if is_primary {
                        return Err(batch_failure_to_sync_error(fail));
                    }
                    extras.push((cid, container_proj));
                    continue;
                }
                let meta_res = attach_authorizing_container_path(
                    metadata_document,
                    &cid,
                    expected_did,
                    &container_proj,
                );
                extras.push((cid.clone(), container_proj));
                if is_primary {
                    let meta_val = meta_res?
                        .ok_or(SyncError::MetadataDocumentMissing { container_id: cid })?;
                    primary_meta = Some(meta_val);
                } else if let Ok(Some(meta_val)) = meta_res {
                    extras.push((expected_did.to_owned(), meta_val));
                }
            }
        }
    }
    let primary = primary_meta.ok_or_else(|| {
        SyncError::Protocol(format!(
            "container metadata projection query omitted {container_id}"
        ))
    })?;
    Ok((primary, extras, batch.used_citations))
}

#[inline(never)]
pub(in crate::sync) fn decode_projection_query_result(
    target: &ProjectionTarget,
    resp: &Value,
    held: &HeldProjectionCitations,
) -> Result<DecodedProjectionQuery, SyncError> {
    match target {
        ProjectionTarget::Document(did) => {
            let ids = [did.clone()];
            let batch = decode_document_writer_projections_batch(resp, &ids, held)?;
            let proj = extract_document_projection_item(batch.results, did)?;
            Ok((proj, Vec::new(), batch.used_citations))
        }
        ProjectionTarget::DocumentBatch {
            primary_id,
            extra_ids,
        } => decode_document_batch_result(primary_id, extra_ids, resp, held),
        ProjectionTarget::Container(cid) => {
            let ids = [cid.clone()];
            let batch = decode_container_writer_projections_batch(resp, &ids, held)?;
            let proj = extract_container_projection_item(batch.results, cid)?;
            Ok((proj, Vec::new(), batch.used_citations))
        }
        ProjectionTarget::DeletedContainer(DeletedFolder { id: cid, .. }) => {
            let ids = [cid.clone()];
            let batch = decode_container_writer_projections_batch(resp, &ids, held)?;
            let proof = extract_deletion(batch.results, cid)?;
            Ok((proof, Vec::new(), batch.used_citations))
        }
        ProjectionTarget::ContainerBatch {
            primary_id,
            extra_ids,
        } => decode_container_batch_result(primary_id, extra_ids, resp, held),
        ProjectionTarget::ContainerMetadata {
            container_id,
            document_id,
            extra_containers,
        } => decode_container_metadata_result(
            container_id,
            document_id,
            extra_containers,
            resp,
            held,
        ),
    }
}

/// The extras that name only groups of their own organization, and whether any
/// other was left out.
fn with_own_groups<S: StoragePort + ?Sized>(
    storage: &mut S,
    staged: &StagedGroupPolicyWarmup,
    extras: Vec<(String, Value)>,
) -> Result<(Vec<(String, Value)>, bool), SyncError> {
    let served = extras.len();
    let mut kept = Vec::with_capacity(served);
    for (id, extra) in extras {
        match check_group_owners(storage, staged, Served::from_wire(&extra)) {
            Ok(()) => kept.push((id, extra)),
            Err(SyncError::Keying(_)) => {}
            Err(err) => return Err(err),
        }
    }
    let left_out = kept.len() < served;
    Ok((kept, left_out))
}

/// Whether `projection` served for `target` (or as an extra) is a document.
pub(in crate::sync) fn is_served_document(
    target: &ProjectionTarget,
    is_extra: bool,
    projection: &Value,
) -> bool {
    match target {
        ProjectionTarget::Document(_) | ProjectionTarget::DocumentBatch { .. } => true,
        ProjectionTarget::Container(_)
        | ProjectionTarget::DeletedContainer(_)
        | ProjectionTarget::ContainerBatch { .. } => false,
        ProjectionTarget::ContainerMetadata { .. } => {
            !is_extra || projection.get("documentManifest").is_some()
        }
    }
}

pub(in crate::sync) fn projection_org_id_for<'a>(
    target: &ProjectionTarget,
    is_extra: bool,
    p: &'a Value,
) -> Option<&'a str> {
    let served = crate::sync::ServedProjectionRef::from_wire(p);
    if is_served_document(target, is_extra, p) {
        projection_org_id(served)
    } else {
        container_projection_org_id(served)
    }
}

pub(in crate::sync) struct VerifiedServedBatch {
    pub(in crate::sync) primary: Signatures,
    pub(in crate::sync) extras: Vec<(String, Value, Signatures)>,
}

#[cfg(test)]
pub(in crate::sync) fn verify_and_filter_staged_batch<S: StoragePort + ?Sized>(
    storage: &mut S,
    target: &ProjectionTarget,
    projection: &Value,
    extras: Vec<(String, Value)>,
    staged: &mut StagedGroupPolicyWarmup,
    signers: &crate::sync::WriterKeyMap,
    groups: &StringMap<GroupPrincipalPolicyRef>,
) -> Result<Vec<(String, Value)>, SyncError> {
    let mut merged = groups.clone();
    merged.extend(staged.policies.clone());
    let f = |_: Option<&str>| std::borrow::Cow::Borrowed(signers);
    let b = verify_and_filter_staged_batch_with_signatures(
        storage, target, projection, extras, staged, f, &merged,
    )?;
    Ok(b.extras.into_iter().map(|(id, p, _)| (id, p)).collect())
}

#[inline(never)]
pub(in crate::sync) fn verify_and_filter_staged_batch_with_signatures<
    'a,
    S: StoragePort + ?Sized,
>(
    storage: &mut S,
    target: &ProjectionTarget,
    projection: &Value,
    extras: Vec<(String, Value)>,
    staged: &mut StagedGroupPolicyWarmup,
    signers_for: impl Fn(Option<&str>) -> std::borrow::Cow<'a, crate::sync::WriterKeyMap>,
    groups: &StringMap<GroupPrincipalPolicyRef>,
) -> Result<VerifiedServedBatch, SyncError> {
    let mut verified_extras = Vec::new();
    check_group_owners(storage, staged, Served::from_wire(projection))?;
    let (extras, mut any_extra_rejected) = with_own_groups(storage, staged, extras)?;
    let verify = |extra, p: &Value| {
        let signers = signers_for(projection_org_id_for(target, extra, p));
        if is_served_document(target, extra, p) {
            Signatures::of_document(pv::DocumentProjectionWire::from_wire(p), &signers, groups)
        } else if matches!(target, ProjectionTarget::DeletedContainer(_)) {
            Signatures::of_deletion(pv::DeletionProjectionWire::from_wire(p), &signers, groups)
        } else {
            Signatures::of_container(pv::ContainerProjectionWire::from_wire(p), &signers, groups)
        }
    };
    let mut hold = |p: &Value| check_organization(storage, &staged.founders, Served::from_wire(p));
    let primary = verify(false, projection)?;
    for (eid, eproj) in extras {
        match verify(true, &eproj).and_then(|sigs| hold(&eproj).map(|()| sigs)) {
            Ok(sigs) => verified_extras.push((eid, eproj, sigs)),
            Err(err @ (SyncError::Repo(_) | SyncError::Port(_))) => return Err(err),
            Err(_) => any_extra_rejected = true,
        }
    }
    hold(projection)?;
    if any_extra_rejected {
        let (mut founder_orgs, f) = (Vec::new(), &staged.founders);
        for (_, p, _) in &verified_extras {
            founder_orgs.extend(f.relied_on(storage, Served::from_wire(p))?);
        }
        founder_orgs.extend(f.relied_on(storage, Served::from_wire(projection))?);
        let mut group_refs = Vec::new();
        for sigs in std::iter::once(&primary).chain(verified_extras.iter().map(|(_, _, s)| s)) {
            group_refs.extend(sigs.group_refs().map(|(o, p)| (o.to_owned(), p.to_owned())));
        }
        retain_staged_for_group_refs(&group_refs, &founder_orgs, staged);
    }
    Ok(VerifiedServedBatch {
        primary,
        extras: verified_extras,
    })
}
