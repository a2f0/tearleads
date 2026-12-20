//! Writer-projection query construction, batch response decoding, and staged
//! policy batch filtering for [`super::step_projection::FetchVerifiedProjectionStep`].

use std::borrow::Cow;

use serde_json::{Map, Value};
use tearleads_client::ports::StoragePort;

use super::SyncError;
use super::executor_principal_signers::collect_projection_group_refs;
use super::executor_principals::StagedGroupPolicyWarmup;
use super::executor_trust::{extract_container_projection_item, extract_document_projection_item};
use super::group_owners::check_group_owners;
use super::mutations::projection_verify::{
    verify_container_writer_projection, verify_document_writer_projection,
};
use super::projections_citations::{
    DecodedContainerProjectionItem, DecodedDocumentProjectionItem, ProjectionBatchFailure,
    UsedHeldCitations,
};
use super::projections_wire::{
    HeldProjectionCitations, decode_container_writer_projections_batch,
    decode_document_writer_projections_batch,
};
use super::served_organization::hold_to_known_organization;
use super::step_projection::ProjectionTarget;

#[inline(never)]
pub(super) fn build_projection_query_body(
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
        ProjectionTarget::Container(cid) => {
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
    let citations = held.to_request_json();
    let has_citations = citations.is_some();
    if let Some(c) = citations {
        body.insert("knownCitations".to_owned(), c);
    }
    Ok((endpoint, body, has_citations))
}

pub(super) type DecodedProjectionQuery = (Value, Vec<(String, Value)>, UsedHeldCitations);

fn batch_failure_to_sync_error(failure: ProjectionBatchFailure) -> SyncError {
    SyncError::HttpStatus {
        status: failure.status,
        code: failure.code,
        message: failure.error,
        retry_after_ms: None,
        body: None,
    }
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

fn signed_metadata_document_id(container_proj: &Value) -> Option<&str> {
    let leaf = container_proj.get("path")?.as_array()?.last()?;
    leaf.pointer("/state/metadataDocumentId")?.as_str()
}

impl ProjectionTarget {
    /// What `projection` holds as an answer to this query. The answer to a name
    /// query is only the folder if its signed head names another document than
    /// the one asked for. Once verified, the folder corrects what a listing said
    /// about it. The query stays as it is, since a retry asks for the name again.
    pub(super) fn answered_by(&self, projection: &Value) -> Cow<'_, Self> {
        match self {
            Self::ContainerMetadata { container_id, .. }
                if projection.get("documentManifest").is_none() =>
            {
                Cow::Owned(Self::Container(container_id.clone()))
            }
            _ => Cow::Borrowed(self),
        }
    }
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
    for (ecid, _) in extra_containers {
        ids.push(ecid.clone());
    }
    let batch = decode_container_writer_projections_batch(resp, &ids, held)?;
    let mut primary_meta = None;
    let mut extras = Vec::with_capacity(1 + extra_containers.len() * 2);
    for item in batch.results {
        match item {
            DecodedContainerProjectionItem::Failure {
                container_id: cid,
                failure,
            } if cid == container_id => return Err(batch_failure_to_sync_error(failure)),
            DecodedContainerProjectionItem::Failure { .. } => {}
            DecodedContainerProjectionItem::Projection {
                container_id: cid,
                projection: mut container_proj,
                metadata_document,
                metadata_document_failure,
            } => {
                let is_primary = cid == container_id;
                // Only a document has this field, and what reads the answer tells
                // the two apart by it.
                if let Some(fields) = container_proj.as_object_mut() {
                    let _ = fields.remove("documentManifest");
                }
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
pub(super) fn decode_projection_query_result(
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
        match check_group_owners(storage, staged, &extra) {
            Ok(()) => kept.push((id, extra)),
            Err(SyncError::Keying(_)) => {}
            Err(err) => return Err(err),
        }
    }
    let left_out = kept.len() < served;
    Ok((kept, left_out))
}

#[inline(never)]
pub(super) fn verify_and_filter_staged_batch<S: StoragePort + ?Sized>(
    storage: &mut S,
    target: &ProjectionTarget,
    projection: &Value,
    extras: Vec<(String, Value)>,
    staged: &mut StagedGroupPolicyWarmup,
    signers: &super::WriterKeyMap,
    groups: &tearleads_core::canonical::StringMap<
        super::mutations::author::GroupPrincipalPolicyRef,
    >,
) -> Result<Vec<(String, Value)>, SyncError> {
    let mut merged_groups = groups.clone();
    merged_groups.extend(staged.policies.clone());
    let mut verified_extras = Vec::new();
    check_group_owners(storage, staged, projection)?;
    let (extras, mut any_extra_rejected) = with_own_groups(storage, staged, extras)?;
    let mut hold = |projection: &Value| hold_to_known_organization(storage, projection).map(drop);
    match target {
        ProjectionTarget::Document(_) => {
            verify_document_writer_projection(projection, signers, &merged_groups)?;
        }
        ProjectionTarget::DocumentBatch { .. } => {
            verify_document_writer_projection(projection, signers, &merged_groups)?;
            for (eid, eproj) in extras {
                if verify_document_writer_projection(&eproj, signers, &merged_groups)
                    .and_then(|()| hold(&eproj))
                    .is_ok()
                {
                    verified_extras.push((eid, eproj));
                } else {
                    any_extra_rejected = true;
                }
            }
        }
        ProjectionTarget::Container(_) => {
            verify_container_writer_projection(projection, &[], signers, &merged_groups)?;
        }
        ProjectionTarget::ContainerBatch { .. } => {
            verify_container_writer_projection(projection, &[], signers, &merged_groups)?;
            for (eid, eproj) in extras {
                if verify_container_writer_projection(&eproj, &[], signers, &merged_groups)
                    .and_then(|()| hold(&eproj))
                    .is_ok()
                {
                    verified_extras.push((eid, eproj));
                } else {
                    any_extra_rejected = true;
                }
            }
        }
        ProjectionTarget::ContainerMetadata { .. } => {
            verify_document_writer_projection(projection, signers, &merged_groups)?;
            for (eid, eproj) in extras {
                let ok = if eproj.get("documentManifest").is_some() {
                    verify_document_writer_projection(&eproj, signers, &merged_groups).is_ok()
                } else {
                    verify_container_writer_projection(&eproj, &[], signers, &merged_groups).is_ok()
                };
                if ok && hold(&eproj).is_ok() {
                    verified_extras.push((eid, eproj));
                } else {
                    any_extra_rejected = true;
                }
            }
        }
    }
    hold(projection)?;
    if any_extra_rejected {
        let mut refs = Vec::new();
        collect_projection_group_refs(projection, &mut refs);
        for (_, eproj) in &verified_extras {
            collect_projection_group_refs(eproj, &mut refs);
        }
        // An organization's policy counts only if a group of an accepted projection
        // needed it. Otherwise the server could serve a made-up one for the rest.
        let organizations = tearleads_core::canonical::collect_btree_set(
            refs.iter()
                .filter(|r| staged.authority_parents.contains_key(&r.head.principal_id))
                .map(|r| r.organization_id.clone()),
        );
        // An accepted projection names only groups of its own organization, so the
        // ID is enough here.
        let mut allowed = tearleads_core::canonical::collect_btree_set(
            refs.into_iter().map(|r| r.head.principal_id),
        );
        let parents: Vec<String> = allowed
            .iter()
            .filter_map(|pid| staged.authority_parents.get(pid).cloned())
            .collect();
        allowed.extend(parents);
        staged.checkpoints.retain(|cp| {
            let kept = if cp.principal_type == "organization" {
                &organizations
            } else {
                &allowed
            };
            kept.contains(&cp.principal_id)
        });
        let mut kept_policies = tearleads_core::canonical::StringMap::new();
        for (pid, pol) in std::mem::take(&mut staged.policies) {
            if allowed.contains(&pid) {
                let _ = kept_policies.insert(pid, pol);
            }
        }
        staged.policies = kept_policies;
    }
    Ok(verified_extras)
}
