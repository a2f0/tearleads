//! Writer-projection query construction, batch response decoding, and staged
//! policy batch filtering for [`crate::sync::steps::policy::step_projection::FetchVerifiedProjectionStep`].

use std::iter;

use serde_json::{Map, Value};
use tearleads_client::ports::StoragePort;
use tearleads_core::canonical::StringMap;

use crate::sync::SyncError;
use crate::sync::crawl::containers::container_roles::signed_metadata_document_id;
use crate::sync::mutations::author::GroupPrincipalPolicyRef;
use crate::sync::mutations::projection_signers::Signatures;
use crate::sync::mutations::projection_verify::parse as pv;
use crate::sync::proj::projections_citations::{
    DecodedContainerProjectionBatch, DecodedContainerProjectionItem, DecodedDocumentProjectionItem,
    ProjectionBatchFailure, UsedHeldCitations,
};
use crate::sync::proj::projections_wire::{
    HeldProjectionCitations, decode_container_writer_projections_batch,
    decode_document_writer_projections_batch,
};
use crate::sync::projections::INCLUDE_DELETION_PROOFS;
use crate::sync::projections::deletion::{DeletedFolder, extract_deletion};
use crate::sync::runner::executor::{container_projection_org_id, projection_org_id};
use crate::sync::runner::executor_principals::StagedGroupPolicyWarmup;
use crate::sync::steps::policy::parse::step_projection_parse::{
    ProjectionQueryResponseWire, attach_authorizing_container_path,
    projection_has_document_manifest,
};
use crate::sync::steps::policy::step_projection_signers::retain_staged_for_group_refs;
use crate::sync::trust::group_owners::check_group_owners;
use crate::sync::trust::root_founders::check_organization;
use crate::sync::trust::served_organization::ServedProjectionRef as Served;

/// What a
/// [`FetchVerifiedProjectionStep`](super::step_projection::FetchVerifiedProjectionStep) reads.
#[derive(Debug, Clone)]
pub(in crate::sync) enum ProjectionTarget {
    Documents {
        primary_id: String,
        extra_ids: Vec<String>,
    },
    Containers {
        primary_id: String,
        extra_ids: Vec<String>,
    },
    /// The proof that this folder was deleted.
    DeletedContainer(DeletedFolder),
    ContainerMetadata {
        container_id: String,
        document_id: String,
        extra_containers: Vec<(String, String)>,
    },
}

impl ProjectionTarget {
    pub(in crate::sync) const fn document(id: String) -> Self {
        Self::Documents {
            primary_id: id,
            extra_ids: Vec::new(),
        }
    }

    pub(in crate::sync) const fn container(id: String) -> Self {
        Self::Containers {
            primary_id: id,
            extra_ids: Vec::new(),
        }
    }

    /// The IDs to ask for, what the step is for first.
    pub(in crate::sync) fn queried_ids(&self) -> Vec<String> {
        match self {
            Self::Documents {
                primary_id,
                extra_ids,
            }
            | Self::Containers {
                primary_id,
                extra_ids,
            } => iter::once(primary_id).chain(extra_ids).cloned().collect(),
            Self::DeletedContainer(folder) => vec![folder.id.clone()],
            Self::ContainerMetadata {
                container_id,
                extra_containers,
                ..
            } => {
                let extra_ids = extra_containers.iter().map(|(id, _)| id);
                iter::once(container_id).chain(extra_ids).cloned().collect()
            }
        }
    }
}

#[inline(never)]
pub(in crate::sync) fn build_projection_query_body(
    target: &ProjectionTarget,
    held: &HeldProjectionCitations,
) -> Result<(&'static str, Map<String, Value>, bool), SyncError> {
    let (endpoint, field) = if matches!(target, ProjectionTarget::Documents { .. }) {
        ("/documents/writer-projections/query", "documentIds")
    } else {
        ("/containers/writer-projections/query", "containerIds")
    };
    let ids = target.queried_ids();
    let lacks_document = matches!(
        target,
        ProjectionTarget::ContainerMetadata { extra_containers, .. }
            if extra_containers.iter().any(|(_, document_id)| document_id.is_empty())
    );
    if lacks_document || ids.iter().any(String::is_empty) {
        return Err(SyncError::Protocol(format!("{field} contains empty ID")));
    }
    let mut body = Map::new();
    let ids = ids.into_iter().map(Value::String).collect();
    body.insert(field.to_owned(), Value::Array(ids));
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

/// The projection of `primary_id` and those that came along. An extra that the server
/// refuses is left out.
fn split_answers(
    answers: impl Iterator<Item = (String, Result<Value, ProjectionBatchFailure>)>,
    primary_id: &str,
) -> Result<(Value, Vec<(String, Value)>), SyncError> {
    let mut primary = None;
    let mut extras = Vec::new();
    for (id, answer) in answers {
        if id == primary_id {
            primary = Some(answer?);
        } else if let Ok(projection) = answer {
            extras.push((id, projection));
        }
    }
    let primary = primary
        .ok_or_else(|| SyncError::Protocol(format!("projection query omitted {primary_id}")))?;
    Ok((primary, extras))
}

#[inline(never)]
fn decode_container_metadata_result(
    container_id: &str,
    document_id: &str,
    extra_containers: &[(String, String)],
    batch: DecodedContainerProjectionBatch,
) -> Result<DecodedProjectionQuery, SyncError> {
    let mut primary_meta = None;
    let mut extras = Vec::with_capacity(1 + extra_containers.len() * 2);
    for item in batch.results {
        match item {
            DecodedContainerProjectionItem::Failure {
                container_id: cid,
                failure,
                ..
            } if cid == container_id => return Err(failure.into()),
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
                        return Err(fail.into());
                    }
                    extras.push((cid, container_proj));
                    continue;
                }
                let meta_res = attach_authorizing_container_path(
                    metadata_document,
                    &cid,
                    expected_did,
                    Served::from_wire(&container_proj),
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
    resp: ProjectionQueryResponseWire<'_>,
    held: &HeldProjectionCitations,
) -> Result<DecodedProjectionQuery, SyncError> {
    let ids = target.queried_ids();
    let containers = || decode_container_writer_projections_batch(resp.as_value(), &ids, held);
    match target {
        ProjectionTarget::Documents { primary_id, .. } => {
            let batch = decode_document_writer_projections_batch(resp.as_value(), &ids, held)?;
            let answers = batch
                .results
                .into_iter()
                .map(DecodedDocumentProjectionItem::into_answer);
            let (primary, extras) = split_answers(answers, primary_id)?;
            Ok((primary, extras, batch.used_citations))
        }
        ProjectionTarget::Containers { primary_id, .. } => {
            let batch = containers()?;
            let answers = batch
                .results
                .into_iter()
                .map(DecodedContainerProjectionItem::into_answer);
            let (primary, extras) = split_answers(answers, primary_id)?;
            Ok((primary, extras, batch.used_citations))
        }
        ProjectionTarget::DeletedContainer(folder) => {
            let batch = containers()?;
            let proof = extract_deletion(batch.results, &folder.id)?;
            Ok((proof, Vec::new(), batch.used_citations))
        }
        ProjectionTarget::ContainerMetadata {
            container_id,
            document_id,
            extra_containers,
        } => decode_container_metadata_result(
            container_id,
            document_id,
            extra_containers,
            containers()?,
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
    projection: Served<'_>,
) -> bool {
    match target {
        ProjectionTarget::Documents { .. } => true,
        ProjectionTarget::Containers { .. } | ProjectionTarget::DeletedContainer(_) => false,
        ProjectionTarget::ContainerMetadata { .. } => {
            !is_extra || projection_has_document_manifest(projection)
        }
    }
}

pub(in crate::sync) fn projection_org_id_for<'a>(
    target: &ProjectionTarget,
    is_extra: bool,
    p: Served<'a>,
) -> Option<&'a str> {
    if is_served_document(target, is_extra, p) {
        projection_org_id(p)
    } else {
        container_projection_org_id(p)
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
    projection: Served<'_>,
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
    projection: Served<'_>,
    extras: Vec<(String, Value)>,
    staged: &mut StagedGroupPolicyWarmup,
    signers_for: impl Fn(Option<&str>) -> std::borrow::Cow<'a, crate::sync::WriterKeyMap>,
    groups: &StringMap<GroupPrincipalPolicyRef>,
) -> Result<VerifiedServedBatch, SyncError> {
    let mut verified_extras = Vec::new();
    check_group_owners(storage, staged, projection)?;
    let (extras, mut any_extra_rejected) = with_own_groups(storage, staged, extras)?;
    let verify = |extra, p: Served<'_>| {
        let signers = signers_for(projection_org_id_for(target, extra, p));
        let raw = p.as_value();
        if is_served_document(target, extra, p) {
            Signatures::of_document(pv::DocumentProjectionWire::from_wire(raw), &signers, groups)
        } else if matches!(target, ProjectionTarget::DeletedContainer(_)) {
            Signatures::of_deletion(pv::DeletionProjectionWire::from_wire(raw), &signers, groups)
        } else {
            Signatures::of_container(
                pv::ContainerProjectionWire::from_wire(raw),
                &signers,
                groups,
            )
        }
    };
    let mut hold = |p: Served<'_>| check_organization(storage, &staged.founders, p);
    let primary = verify(false, projection)?;
    for (eid, eproj) in extras {
        let eserved = Served::from_wire(&eproj);
        match verify(true, eserved).and_then(|sigs| hold(eserved).map(|()| sigs)) {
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
        founder_orgs.extend(f.relied_on(storage, projection)?);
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

#[cfg(test)]
#[path = "step_projection_codec_tests.rs"]
mod tests;
