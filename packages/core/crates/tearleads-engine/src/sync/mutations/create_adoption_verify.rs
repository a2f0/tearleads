//! Verified `#3950` self-authored conflict adoption and intent parking helpers
//! for `container.create` local-intent replay.

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_client::repos::containers::ContainerRecord;
use tearleads_client::repos::intent_ops::{
    RecordIntentErrorCas, SettleContainerCreateInput, record_local_intent_error_cas,
    settle_container_create_intent_cas,
};
use tearleads_client::repos::intents::{
    LocalIntentHold, LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus,
};

use super::super::SyncError;
use super::super::executor::DefaultSyncLaneExecutor;
use super::super::executor_trust::{
    fetch_and_verify_container_projection, fetch_and_verify_document_projection,
};
use super::super::http::SyncHttpClient;
use super::super::projections_citations::HeldProjectionCitations;
use super::create_adoption::ContainerCreateReplayOutcome;
use super::wire_types::park_or_propagate_intent_http_error;

fn verify_adoptable_container_identity(
    projection: &Value,
    container: &ContainerRecord,
    expected_parent_id: &str,
    expected_signer_user_id: &str,
) -> Result<String, String> {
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
    if state.get("organizationId").and_then(Value::as_str)
        != Some(container.organization_id.as_str())
    {
        return Err("remote projection belongs to a different organization".to_owned());
    }
    if state.get("parentContainerId").and_then(Value::as_str) != Some(expected_parent_id) {
        return Err(
            "remote projection parentContainerId disagrees with local create intent".to_owned(),
        );
    }
    let remote_slot = state.get("systemSlot").and_then(Value::as_str);
    if remote_slot != container.system_slot.as_deref() {
        return Err("remote projection systemSlot disagrees with local create intent".to_owned());
    }
    let signed_event = leaf
        .get("event")
        .and_then(|e| e.get("event").or(Some(e)))
        .ok_or_else(|| "leaf bundle missing signed event".to_owned())?;
    let event_type = signed_event.get("eventType").and_then(Value::as_str);
    let signer_user = signed_event.get("signerUserId").and_then(Value::as_str);
    let epoch = state.get("epoch").and_then(Value::as_u64);
    if epoch != Some(1)
        || event_type != Some("container.create")
        || signer_user != Some(expected_signer_user_id)
    {
        return Err("container id was created by a different user or mutated remotely".to_owned());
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
    Ok(meta_doc_id)
}

pub(super) fn verify_adoptable_self_authored_create(
    projection: &Value,
    container: &ContainerRecord,
    expected_parent_id: &str,
    expected_signer_user_id: &str,
) -> Result<(String, String, String), String> {
    let meta_doc_id = verify_adoptable_container_identity(
        projection,
        container,
        expected_parent_id,
        expected_signer_user_id,
    )?;
    let meta = projection.get("metadataDocument");
    let meta_hash = meta
        .and_then(|m| m.get("documentManifest"))
        .and_then(|m| m.get("manifestHash"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            "remote projection missing metadataDocument.documentManifest.manifestHash".to_owned()
        })?
        .to_owned();
    let created_at = projection
        .get("createdAt")
        .and_then(Value::as_str)
        .or_else(|| {
            meta.and_then(|m| m.get("createdAt"))
                .and_then(Value::as_str)
        })
        .filter(|s| !s.is_empty())
        .unwrap_or_default()
        .to_owned();
    Ok((meta_doc_id, meta_hash, created_at))
}

pub(super) fn park_missing_parent_create<S: StoragePort + ?Sized>(
    storage: &mut S,
    intent: &LocalIntentRecord,
    now_iso: &str,
) -> Result<ContainerCreateReplayOutcome, SyncError> {
    let _ = record_local_intent_error_cas(
        storage,
        &RecordIntentErrorCas {
            lane: LocalIntentLane::ContainerCreate,
            subject_id: &intent.subject_id,
            expected_id: &intent.id,
            expected_updated_at: &intent.updated_at,
            sync_status: LocalIntentSyncStatus::Unavailable,
            failure_code: Some("container_not_found"),
            last_error: "Parent container is missing locally",
            hold: None,
            now_iso,
        },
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
    let _ = record_local_intent_error_cas(
        storage,
        &RecordIntentErrorCas {
            lane: LocalIntentLane::ContainerCreate,
            subject_id: &intent.subject_id,
            expected_id: &intent.id,
            expected_updated_at: &intent.updated_at,
            sync_status: LocalIntentSyncStatus::Blocked,
            failure_code: Some("path_too_deep"),
            last_error: "Folder depth exceeds maximum server path length",
            hold: Some(&depth_hold),
            now_iso,
        },
    )?;
    Ok(ContainerCreateReplayOutcome::Parked)
}

pub(super) fn try_adopt_existing_container_create<S, H, K>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    held: &mut HeldProjectionCitations,
    container: &ContainerRecord,
    intent: &LocalIntentRecord,
    now_iso: &str,
) -> Result<ContainerCreateReplayOutcome, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let mut remote_proj = match fetch_and_verify_container_projection(
        exec,
        storage,
        client,
        held,
        &container.id,
        now_iso,
    ) {
        Ok(proj) => proj,
        Err(err) => return park_or_propagate_create_error(storage, intent, err, now_iso),
    };
    let signer_uid = exec.author().signer_user_id.clone();
    if remote_proj.get("metadataDocument").is_none()
        && let Ok(meta_doc_id) = verify_adoptable_container_identity(
            &remote_proj,
            container,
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
            Err(err) => return park_or_propagate_create_error(storage, intent, err, now_iso),
        };
        if let Some(obj) = remote_proj.as_object_mut() {
            obj.insert("metadataDocument".to_owned(), doc_proj);
        }
    }
    match verify_adoptable_self_authored_create(
        &remote_proj,
        container,
        &intent.target_container_id,
        &signer_uid,
    ) {
        Ok((meta_doc_id, meta_hash, created_at)) => {
            let ts = if created_at.is_empty() {
                now_iso
            } else {
                created_at.as_str()
            };
            let settled = settle_container_create_intent_cas(
                storage,
                &SettleContainerCreateInput {
                    container_id: &container.id,
                    expected_id: &intent.id,
                    expected_updated_at: &intent.updated_at,
                    remote_container_id: &container.id,
                    remote_metadata_document_id: &meta_doc_id,
                    remote_metadata_access_state_hash: &meta_hash,
                    server_timestamp: ts,
                    now_iso,
                },
            )?;
            if settled {
                Ok(ContainerCreateReplayOutcome::Settled {
                    container_id: container.id.clone(),
                    metadata_document_id: meta_doc_id,
                })
            } else {
                Ok(ContainerCreateReplayOutcome::Deferred)
            }
        }
        Err(reason) => {
            let _ = record_local_intent_error_cas(
                storage,
                &RecordIntentErrorCas {
                    lane: LocalIntentLane::ContainerCreate,
                    subject_id: &intent.subject_id,
                    expected_id: &intent.id,
                    expected_updated_at: &intent.updated_at,
                    sync_status: LocalIntentSyncStatus::Blocked,
                    failure_code: Some("foreign_container_create"),
                    last_error: &reason,
                    hold: None,
                    now_iso,
                },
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
