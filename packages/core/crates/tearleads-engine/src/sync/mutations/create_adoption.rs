//! `container.create` local-intent replay with `#3950` verified self-authored
//! conflict adoption, `#3946` system-slot hold, and permanent 4xx parking.

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::containers::{ContainerRecord, get_container};
use tearleads_client::repos::intent_ops::{
    RecordIntentErrorCas, SettleContainerCreateInput, delete_local_intent_cas,
    record_local_intent_error_cas, record_local_intent_hold_cas,
    settle_container_create_intent_cas,
};
use tearleads_client::repos::intents::{
    LocalIntentHold, LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus,
};

use super::super::SyncError;
use super::super::executor::DefaultSyncLaneExecutor;
use super::super::executor_trust::fetch_and_verify_container_projection;
use super::super::http::SyncHttpClient;
use super::super::projections_citations::HeldProjectionCitations;
use super::wire_types::{CODE_CONTAINER_MANIFEST_ALREADY_EXISTS, CODE_CONTAINER_PATH_TOO_DEEP};
use super::workflows::create_container;

const CODE_CONTAINER_ALREADY_EXISTS: &str = "container_already_exists";
const CODE_SYSTEM_SLOT_EXISTS: &str = "container_system_slot_exists";
const CODE_SYSTEM_SLOT_TAKEN: &str = "system_slot_exists";

/// Outcome of replaying one `container.create` local intent.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ContainerCreateReplayOutcome {
    /// Intent accepted or self-authored create adopted; returns metadata doc id to sync.
    Settled {
        /// Container id.
        container_id: String,
        /// Remote metadata document id to enqueue for `container-metadata` sync.
        metadata_document_id: String,
    },
    /// Parent is still local-only or intent is held; wait without error.
    Deferred,
    /// Server reported the requested system slot is already taken; parent lane should crawl.
    SlotTaken {
        /// Parent container id whose child listing should reconcile.
        parent_container_id: String,
    },
    /// Permanent 4xx / foreign-create refusal parked in `local_intents`.
    Parked,
}

fn verify_adoptable_self_authored_create(
    projection: &Value,
    container: &ContainerRecord,
    expected_parent_id: &str,
    expected_signer_user_id: &str,
) -> Result<(String, String, String), String> {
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

fn park_missing_parent_create<S: StoragePort + ?Sized>(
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

/// Replays one pending `container.create` local intent against the API.
///
/// # Errors
/// Returns [`SyncError`] only on transient network/5xx/storage failures.
#[allow(clippy::too_many_arguments)]
pub fn replay_container_create_intent<S, H, K, C, R>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held: &mut HeldProjectionCitations,
    intent: &LocalIntentRecord,
    now_iso: &str,
) -> Result<ContainerCreateReplayOutcome, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let Some(container) = get_container(storage, &intent.subject_id)? else {
        let _ = delete_local_intent_cas(
            storage,
            LocalIntentLane::ContainerCreate,
            &intent.subject_id,
            &intent.id,
            &intent.updated_at,
        )?;
        return Ok(ContainerCreateReplayOutcome::Deferred);
    };
    if let Some(meta_id) = container
        .server_created_at
        .as_ref()
        .and(container.metadata_document_id.clone())
    {
        let _ = delete_local_intent_cas(
            storage,
            LocalIntentLane::ContainerCreate,
            &intent.subject_id,
            &intent.id,
            &intent.updated_at,
        )?;
        return Ok(ContainerCreateReplayOutcome::Settled {
            container_id: container.id,
            metadata_document_id: meta_id,
        });
    }
    let Some(parent) = get_container(storage, &intent.target_container_id)? else {
        return park_missing_parent_create(storage, intent, now_iso);
    };
    if parent.server_created_at.is_none() {
        return Ok(ContainerCreateReplayOutcome::Deferred);
    }

    let parent_proj = match fetch_and_verify_container_projection(
        exec,
        storage,
        client,
        held,
        &intent.target_container_id,
        now_iso,
    ) {
        Ok(proj) => proj,
        Err(err) => return park_or_propagate_create_error(storage, intent, err, now_iso),
    };

    let create_res = {
        let (ctx, known_keks) = exec.split_mutation_context_mut(now_iso);
        create_container(
            storage,
            client,
            crypto,
            rng,
            held,
            parent_proj,
            Some(&container.id),
            None,
            container.system_slot.as_deref(),
            &[],
            &ctx,
            known_keks,
        )
    };
    match create_res {
        Ok(created) => {
            let settled = settle_container_create_intent_cas(
                storage,
                &SettleContainerCreateInput {
                    container_id: &container.id,
                    expected_id: &intent.id,
                    expected_updated_at: &intent.updated_at,
                    remote_container_id: &created.ack.container.container_id,
                    remote_metadata_document_id: &created.ack.metadata_document.id,
                    remote_metadata_access_state_hash: &created.ack.metadata_document.manifest_hash,
                    server_timestamp: &created.ack.container.created_at,
                    now_iso,
                },
            )?;
            if settled {
                Ok(ContainerCreateReplayOutcome::Settled {
                    container_id: container.id,
                    metadata_document_id: created.ack.metadata_document.id,
                })
            } else {
                Ok(ContainerCreateReplayOutcome::Deferred)
            }
        }
        Err(err) => handle_create_replay_error(
            exec, storage, client, held, &container, intent, err, now_iso,
        ),
    }
}

#[allow(clippy::too_many_arguments)]
fn handle_create_replay_error<S, H, K>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    held: &mut HeldProjectionCitations,
    container: &ContainerRecord,
    intent: &LocalIntentRecord,
    err: SyncError,
    now_iso: &str,
) -> Result<ContainerCreateReplayOutcome, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    match err {
        SyncError::HttpStatus {
            status: 409,
            ref code,
            ref body,
            ..
        } if body
            .as_ref()
            .and_then(|b| b.get("systemSlotTaken"))
            .and_then(Value::as_bool)
            == Some(true)
            || code.as_deref() == Some(CODE_SYSTEM_SLOT_EXISTS)
            || code.as_deref() == Some(CODE_SYSTEM_SLOT_TAKEN) =>
        {
            let _ = record_local_intent_hold_cas(
                storage,
                LocalIntentLane::ContainerCreate,
                &intent.subject_id,
                &intent.id,
                &intent.updated_at,
                &LocalIntentHold::Held {
                    kind: "slot_taken".to_owned(),
                    since: now_iso.to_owned(),
                },
                now_iso,
            )?;
            Ok(ContainerCreateReplayOutcome::SlotTaken {
                parent_container_id: intent.target_container_id.clone(),
            })
        }
        SyncError::ContainerPathTooDeep => park_path_too_deep_create(storage, intent, now_iso),
        SyncError::HttpStatus {
            status: 409,
            code: Some(ref code),
            ..
        } if code == CODE_CONTAINER_PATH_TOO_DEEP => {
            park_path_too_deep_create(storage, intent, now_iso)
        }
        SyncError::HttpStatus {
            status: 409,
            code: Some(ref code),
            ..
        } if code == CODE_CONTAINER_MANIFEST_ALREADY_EXISTS
            || code == CODE_CONTAINER_ALREADY_EXISTS =>
        {
            try_adopt_existing_container_create(
                exec, storage, client, held, container, intent, now_iso,
            )
        }
        other => park_or_propagate_create_error(storage, intent, other, now_iso),
    }
}

fn park_path_too_deep_create<S: StoragePort + ?Sized>(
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

fn try_adopt_existing_container_create<S, H, K>(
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
    let remote_proj = match fetch_and_verify_container_projection(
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

fn park_or_propagate_create_error<S: StoragePort + ?Sized>(
    storage: &mut S,
    intent: &LocalIntentRecord,
    err: SyncError,
    now_iso: &str,
) -> Result<ContainerCreateReplayOutcome, SyncError> {
    let classification = match &err {
        SyncError::HttpStatus { status: 403, .. } | SyncError::TwoFactorRequired { .. } => {
            Some((LocalIntentSyncStatus::Denied, "write_access_denied"))
        }
        SyncError::HttpStatus { status: 404, .. } => {
            Some((LocalIntentSyncStatus::Unavailable, "container_not_found"))
        }
        SyncError::HttpStatus {
            status: 400 | 409 | 422,
            ..
        } => Some((LocalIntentSyncStatus::Blocked, "server_rejected")),
        _ => None,
    };
    if let Some((status, code)) = classification {
        let msg = err.to_string();
        let _ = record_local_intent_error_cas(
            storage,
            &RecordIntentErrorCas {
                lane: LocalIntentLane::ContainerCreate,
                subject_id: &intent.subject_id,
                expected_id: &intent.id,
                expected_updated_at: &intent.updated_at,
                sync_status: status,
                failure_code: Some(code),
                last_error: &msg,
                hold: None,
                now_iso,
            },
        )?;
        return Ok(ContainerCreateReplayOutcome::Parked);
    }
    Err(err)
}

#[cfg(test)]
#[allow(clippy::expect_used)]
#[path = "create_adoption_tests.rs"]
mod tests;
