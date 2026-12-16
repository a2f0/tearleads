//! Verified `#3950` self-authored conflict adoption and intent parking helpers
//! for `container.create` local-intent replay.

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::containers::{ContainerRecord, get_container, list_all_containers};
use tearleads_client::repos::intent_ops::{
    AdoptionPlacementInput, RecordIntentErrorCas, SettleContainerCreateInput,
    record_local_intent_error_cas, settle_container_create_intent_cas,
};
use tearleads_client::repos::intents::{
    LocalIntentHold, LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus,
};

use super::super::SyncError;
use super::super::document_write::random_uuid_v4;
use super::super::executor::DefaultSyncLaneExecutor;
use super::super::executor_trust::{
    fetch_and_verify_container_projection, fetch_and_verify_document_projection,
};
use super::super::http::SyncHttpClient;
use super::super::local_root_reconcile::{
    collect_projection_bundles_by_hash, trace_create_manifest_bundle,
};
use super::super::projections_citations::HeldProjectionCitations;
use super::create_adoption::ContainerCreateReplayOutcome;
use super::wire_types::{
    classify_parkable_intent_http_error, is_already_deleted_container_error,
    is_already_purged_or_missing_doc_error, park_or_propagate_intent_http_error,
};

/// Verified remote container identity and lineage facts extracted from a
/// cryptographically verified `ContainerWriterProjection`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct VerifiedAdoptableContainerCreate {
    pub(super) metadata_document_id: String,
    pub(super) metadata_manifest_hash: String,
    pub(super) server_created_at: String,
    pub(super) birth_parent_id: String,
    pub(super) head_parent_id: String,
}

fn verify_adoptable_container_identity(
    projection: &Value,
    container: &ContainerRecord,
    expected_org_id: &str,
    expected_parent_id: &str,
    expected_signer_user_id: &str,
) -> Result<(String, String, String), String> {
    if expected_org_id.is_empty() {
        return Err("cannot verify remote projection without intended organizationId".to_owned());
    }
    let leaf = projection
        .get("path")
        .and_then(Value::as_array)
        .and_then(|arr| arr.last())
        .ok_or_else(|| "container projection missing leaf bundle".to_owned())?;
    let state = leaf
        .get("state")
        .ok_or_else(|| "leaf bundle missing state".to_owned())?;
    if state.get("containerId").and_then(Value::as_str) != Some(container.id.as_str()) {
        return Err("remote projection containerId mismatch".to_owned());
    }
    if state.get("organizationId").and_then(Value::as_str) != Some(expected_org_id) {
        return Err("remote projection belongs to a different organization".to_owned());
    }
    let head_parent_id = state
        .get("parentContainerId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "remote projection is a root container, not a child folder".to_owned())?;
    let remote_slot = state.get("systemSlot").and_then(Value::as_str);
    if remote_slot != container.system_slot.as_deref() {
        return Err("remote projection systemSlot disagrees with local create intent".to_owned());
    }

    let bundles_by_hash = collect_projection_bundles_by_hash(projection);
    let birth = trace_create_manifest_bundle(leaf, &bundles_by_hash, &container.id)
        .map_err(|err| err.to_string())?;
    let birth_state = birth
        .get("state")
        .ok_or_else(|| "birth bundle missing state".to_owned())?;
    if birth_state.get("organizationId").and_then(Value::as_str) != Some(expected_org_id) {
        return Err("remote birth manifest belongs to a different organization".to_owned());
    }
    if birth_state.get("systemSlot").and_then(Value::as_str) != container.system_slot.as_deref() {
        return Err(
            "remote birth manifest systemSlot disagrees with local create intent".to_owned(),
        );
    }
    let birth_parent_id = birth_state
        .get("parentContainerId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            "remote birth manifest is a root container, not a child folder".to_owned()
        })?;
    if container.system_slot.is_some() && birth_parent_id != expected_parent_id {
        return Err(
            "remote projection systemSlot parentContainerId disagrees with local create intent"
                .to_owned(),
        );
    }
    let birth_event = birth
        .get("event")
        .and_then(|e| e.get("event").or(Some(e)))
        .ok_or_else(|| "birth bundle missing signed event".to_owned())?;
    if birth_event.get("signerUserId").and_then(Value::as_str) != Some(expected_signer_user_id) {
        return Err("container id was created by a different user".to_owned());
    }

    let meta = projection.get("metadataDocument");
    let meta_doc_id = meta
        .and_then(|m| m.get("documentId"))
        .and_then(Value::as_str)
        .or_else(|| state.get("metadataDocumentId").and_then(Value::as_str))
        .or_else(|| projection.get("metadataDocumentId").and_then(Value::as_str))
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "remote projection missing metadataDocumentId".to_owned())?
        .to_owned();
    Ok((
        meta_doc_id,
        birth_parent_id.to_owned(),
        head_parent_id.to_owned(),
    ))
}

pub(super) fn verify_adoptable_self_authored_create(
    projection: &Value,
    container: &ContainerRecord,
    expected_org_id: &str,
    expected_parent_id: &str,
    expected_signer_user_id: &str,
) -> Result<VerifiedAdoptableContainerCreate, String> {
    let (metadata_document_id, birth_parent_id, head_parent_id) =
        verify_adoptable_container_identity(
            projection,
            container,
            expected_org_id,
            expected_parent_id,
            expected_signer_user_id,
        )?;
    let meta = projection.get("metadataDocument");
    let metadata_manifest_hash = meta
        .and_then(|m| m.get("documentManifest"))
        .and_then(|m| m.get("manifestHash"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            "remote projection missing metadataDocument.documentManifest.manifestHash".to_owned()
        })?
        .to_owned();
    let server_created_at = projection
        .get("createdAt")
        .and_then(Value::as_str)
        .or_else(|| {
            meta.and_then(|m| m.get("createdAt"))
                .and_then(Value::as_str)
        })
        .filter(|s| !s.is_empty())
        .unwrap_or_default()
        .to_owned();
    Ok(VerifiedAdoptableContainerCreate {
        metadata_document_id,
        metadata_manifest_hash,
        server_created_at,
        birth_parent_id,
        head_parent_id,
    })
}

fn park_create_intent_cas<S: StoragePort + ?Sized>(
    storage: &mut S,
    intent: &LocalIntentRecord,
    sync_status: LocalIntentSyncStatus,
    failure_code: &str,
    last_error: &str,
    hold: Option<&LocalIntentHold>,
    now_iso: &str,
) -> Result<(), SyncError> {
    let _ = record_local_intent_error_cas(
        storage,
        &RecordIntentErrorCas {
            lane: LocalIntentLane::ContainerCreate,
            subject_id: &intent.subject_id,
            expected_id: &intent.id,
            expected_updated_at: &intent.updated_at,
            sync_status,
            failure_code: Some(failure_code),
            last_error,
            hold,
            now_iso,
        },
    )?;
    Ok(())
}

pub(super) fn park_missing_parent_create<S: StoragePort + ?Sized>(
    storage: &mut S,
    intent: &LocalIntentRecord,
    now_iso: &str,
) -> Result<ContainerCreateReplayOutcome, SyncError> {
    park_create_intent_cas(
        storage,
        intent,
        LocalIntentSyncStatus::Unavailable,
        "missing_local_container",
        "Parent container is missing locally",
        None,
        now_iso,
    )?;
    Ok(ContainerCreateReplayOutcome::Parked)
}

pub(super) fn park_path_too_deep_create<S: StoragePort + ?Sized>(
    storage: &mut S,
    intent: &LocalIntentRecord,
    now_iso: &str,
) -> Result<ContainerCreateReplayOutcome, SyncError> {
    let depth_hold = LocalIntentHold::Held {
        kind: "path_too_deep".to_owned(),
        since: now_iso.to_owned(),
    };
    park_create_intent_cas(
        storage,
        intent,
        LocalIntentSyncStatus::Blocked,
        "path_too_deep",
        "Folder depth exceeds maximum server path length",
        Some(&depth_hold),
        now_iso,
    )?;
    Ok(ContainerCreateReplayOutcome::Parked)
}

fn park_deleted_create_for_parent_crawl<S: StoragePort + ?Sized>(
    storage: &mut S,
    intent: &LocalIntentRecord,
    org_id: &str,
    err: &SyncError,
    now_iso: &str,
) -> Result<ContainerCreateReplayOutcome, SyncError> {
    park_create_intent_cas(
        storage,
        intent,
        LocalIntentSyncStatus::Unavailable,
        "destination_deleted",
        &err.to_string(),
        None,
        now_iso,
    )?;
    let mut parent_container_ids = vec![intent.target_container_id.clone()];
    if let Some(ref src) = intent.source_container_id
        && !src.is_empty()
        && !parent_container_ids.iter().any(|existing| existing == src)
    {
        parent_container_ids.push(src.clone());
    }
    if !org_id.is_empty() {
        for ctr in list_all_containers(storage)? {
            if ctr.server_created_at.is_some()
                && ctr.organization_id == org_id
                && ctr.id != intent.subject_id
                && !parent_container_ids
                    .iter()
                    .any(|existing| existing == &ctr.id)
            {
                parent_container_ids.push(ctr.id);
            }
        }
    }
    Ok(ContainerCreateReplayOutcome::ParentCrawlNeeded {
        parent_container_ids,
    })
}

fn record_adoption_read_error_and_retry<S: StoragePort + ?Sized>(
    storage: &mut S,
    intent: &LocalIntentRecord,
    err: SyncError,
    now_iso: &str,
) -> Result<ContainerCreateReplayOutcome, SyncError> {
    if let Some((_, code)) = classify_parkable_intent_http_error(&err, "write_access_denied") {
        let msg = err.to_string();
        park_create_intent_cas(
            storage,
            intent,
            LocalIntentSyncStatus::Pending,
            code,
            &msg,
            None,
            now_iso,
        )?;
        return Ok(ContainerCreateReplayOutcome::RetryWithBackoff { error: msg });
    }
    Err(err)
}

#[allow(clippy::too_many_arguments)]
fn settle_verified_adopted_container_create<S: StoragePort + ?Sized, R: RngPort + ?Sized>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    rng: &mut R,
    container_id: &str,
    intent: &LocalIntentRecord,
    remote_proj: Value,
    verified: VerifiedAdoptableContainerCreate,
    now_iso: &str,
) -> Result<ContainerCreateReplayOutcome, SyncError> {
    exec.insert_verified_container_projection(container_id.to_owned(), remote_proj);
    let owed_move_id = if intent.target_container_id != verified.birth_parent_id
        && intent.target_container_id != verified.head_parent_id
    {
        Some(random_uuid_v4(rng)?)
    } else {
        None
    };
    let ts = if verified.server_created_at.is_empty() {
        now_iso
    } else {
        verified.server_created_at.as_str()
    };
    let settled = settle_container_create_intent_cas(
        storage,
        &SettleContainerCreateInput {
            container_id,
            expected_id: &intent.id,
            expected_updated_at: &intent.updated_at,
            remote_container_id: container_id,
            remote_metadata_document_id: &verified.metadata_document_id,
            remote_metadata_access_state_hash: &verified.metadata_manifest_hash,
            server_timestamp: ts,
            now_iso,
            adoption_placement: Some(AdoptionPlacementInput {
                birth_parent_id: &verified.birth_parent_id,
                remote_parent_id: &verified.head_parent_id,
                desired_parent_id: &intent.target_container_id,
                owed_move_intent_id: owed_move_id.as_deref(),
            }),
        },
    )?;
    if settled {
        Ok(ContainerCreateReplayOutcome::Settled {
            container_id: container_id.to_owned(),
            metadata_document_id: verified.metadata_document_id,
        })
    } else {
        Ok(ContainerCreateReplayOutcome::Deferred)
    }
}

#[allow(clippy::too_many_arguments)]
pub(super) fn try_adopt_existing_container_create<S, H, K, R>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    rng: &mut R,
    held: &mut HeldProjectionCitations,
    container: &ContainerRecord,
    intent: &LocalIntentRecord,
    now_iso: &str,
) -> Result<ContainerCreateReplayOutcome, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    let expected_org_id = if container.organization_id.is_empty() {
        get_container(storage, &intent.target_container_id)?
            .map(|p| p.organization_id)
            .unwrap_or_default()
    } else {
        container.organization_id.clone()
    };
    let mut remote_proj = match fetch_and_verify_container_projection(
        exec,
        storage,
        client,
        held,
        &container.id,
        now_iso,
    ) {
        Ok(proj) => proj,
        Err(err) if is_already_deleted_container_error(&err) => {
            return park_deleted_create_for_parent_crawl(
                storage,
                intent,
                &expected_org_id,
                &err,
                now_iso,
            );
        }
        Err(err) => return record_adoption_read_error_and_retry(storage, intent, err, now_iso),
    };
    let signer_uid = exec.author().signer_user_id.clone();
    if remote_proj.get("metadataDocument").is_none()
        && let Ok((meta_doc_id, _, _)) = verify_adoptable_container_identity(
            &remote_proj,
            container,
            &expected_org_id,
            &intent.target_container_id,
            &signer_uid,
        )
    {
        let doc_proj = match fetch_and_verify_document_projection(
            exec,
            storage,
            client,
            held,
            &meta_doc_id,
            now_iso,
        ) {
            Ok(proj) => proj,
            Err(err)
                if is_already_deleted_container_error(&err)
                    || is_already_purged_or_missing_doc_error(&err) =>
            {
                return park_deleted_create_for_parent_crawl(
                    storage,
                    intent,
                    &expected_org_id,
                    &err,
                    now_iso,
                );
            }
            Err(err) => return record_adoption_read_error_and_retry(storage, intent, err, now_iso),
        };
        if let Some(obj) = remote_proj.as_object_mut() {
            obj.insert("metadataDocument".to_owned(), doc_proj);
        }
    }
    match verify_adoptable_self_authored_create(
        &remote_proj,
        container,
        &expected_org_id,
        &intent.target_container_id,
        &signer_uid,
    ) {
        Ok(verified) => settle_verified_adopted_container_create(
            exec,
            storage,
            rng,
            &container.id,
            intent,
            remote_proj,
            verified,
            now_iso,
        ),
        Err(reason) => {
            park_create_intent_cas(
                storage,
                intent,
                LocalIntentSyncStatus::Blocked,
                "foreign_container_create",
                &reason,
                None,
                now_iso,
            )?;
            Ok(ContainerCreateReplayOutcome::Parked)
        }
    }
}

pub(super) fn park_or_propagate_create_error<S: StoragePort + ?Sized>(
    storage: &mut S,
    intent: &LocalIntentRecord,
    err: SyncError,
    now_iso: &str,
) -> Result<ContainerCreateReplayOutcome, SyncError> {
    let _ = park_or_propagate_intent_http_error(
        storage,
        LocalIntentLane::ContainerCreate,
        intent,
        err,
        "write_access_denied",
        now_iso,
    )?;
    Ok(ContainerCreateReplayOutcome::Parked)
}
