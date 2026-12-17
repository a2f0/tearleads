//! Verified `#3950` self-authored conflict adoption and intent parking helpers
//! for `container.create` local-intent replay.

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::containers::{ContainerRecord, get_container};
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
use super::super::step_projection_checkpoints::record_keying_security_incident;
use super::create_adoption::ContainerCreateReplayOutcome;
use super::wire_types::{
    classify_parkable_intent_http_error, is_already_deleted_container_error,
    is_already_purged_or_missing_doc_error,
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

fn check_state_scope<'a>(
    state: &'a Value,
    expected_org_id: &str,
    expected_slot: Option<&str>,
) -> Result<&'a str, &'static str> {
    if state.get("organizationId").and_then(Value::as_str) != Some(expected_org_id) {
        return Err("remote projection belongs to a different organization");
    }
    if state.get("systemSlot").and_then(Value::as_str) != expected_slot {
        return Err("remote projection systemSlot disagrees with local create intent");
    }
    state
        .get("parentContainerId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or("remote projection is a root container, not a child folder")
}

const REFUSAL_FOREIGN: &str = "foreign_container_create";
const REFUSAL_REVALIDATION: &str = "revalidation_refused";

fn verify_adoptable_container_identity(
    projection: &Value,
    container: &ContainerRecord,
    expected_org_id: &str,
    expected_parent_id: &str,
    expected_signer_user_id: &str,
) -> Result<(String, String, String), (&'static str, String)> {
    let malformed = |msg: &str| (REFUSAL_REVALIDATION, msg.to_owned());
    let foreign = |msg: &str| (REFUSAL_FOREIGN, msg.to_owned());
    if expected_org_id.is_empty() {
        return Err(malformed(
            "cannot verify remote projection without intended organizationId",
        ));
    }
    let leaf = projection
        .get("path")
        .and_then(Value::as_array)
        .and_then(|arr| arr.last())
        .ok_or_else(|| malformed("container projection missing leaf bundle"))?;
    let state = leaf
        .get("state")
        .ok_or_else(|| malformed("leaf bundle missing state"))?;
    if state.get("containerId").and_then(Value::as_str) != Some(container.id.as_str()) {
        return Err(malformed("remote projection containerId mismatch"));
    }
    let head_parent_id =
        check_state_scope(state, expected_org_id, container.system_slot.as_deref())
            .map_err(foreign)?;

    let bundles_by_hash = collect_projection_bundles_by_hash(projection);
    let birth = trace_create_manifest_bundle(leaf, &bundles_by_hash, &container.id)
        .map_err(|err| (REFUSAL_REVALIDATION, err.to_string()))?;
    let birth_state = birth
        .get("state")
        .ok_or_else(|| malformed("birth bundle missing state"))?;
    let birth_parent_id = check_state_scope(
        birth_state,
        expected_org_id,
        container.system_slot.as_deref(),
    )
    .map_err(foreign)?;
    if container.system_slot.is_some() && birth_parent_id != expected_parent_id {
        return Err(foreign(
            "remote systemSlot parentContainerId disagrees with local create",
        ));
    }
    let birth_event = birth
        .get("event")
        .and_then(|e| e.get("event").or(Some(e)))
        .ok_or_else(|| malformed("birth bundle missing signed event"))?;
    if birth_event.get("signerUserId").and_then(Value::as_str) != Some(expected_signer_user_id) {
        return Err(foreign("container id was created by a different user"));
    }

    let meta = projection.get("metadataDocument");
    let meta_doc_id = meta
        .and_then(|m| m.get("documentId"))
        .and_then(Value::as_str)
        .or_else(|| state.get("metadataDocumentId").and_then(Value::as_str))
        .or_else(|| projection.get("metadataDocumentId").and_then(Value::as_str))
        .filter(|s| !s.is_empty())
        .ok_or_else(|| malformed("remote projection missing metadataDocumentId"))?
        .to_owned();
    Ok((
        meta_doc_id,
        birth_parent_id.to_owned(),
        head_parent_id.to_owned(),
    ))
}

fn build_verified_adoptable_create(
    projection: &Value,
    metadata_document_id: String,
    birth_parent_id: String,
    head_parent_id: String,
) -> Result<VerifiedAdoptableContainerCreate, &'static str> {
    let meta = projection.get("metadataDocument");
    let metadata_manifest_hash = meta
        .and_then(|m| m.get("documentManifest"))
        .and_then(|m| m.get("manifestHash"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or("remote projection missing metadataDocument.documentManifest.manifestHash")?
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

#[cfg(test)]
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
        )
        .map_err(|(code, msg)| format!("{code}: {msg}"))?;
    build_verified_adoptable_create(
        projection,
        metadata_document_id,
        birth_parent_id,
        head_parent_id,
    )
    .map_err(str::to_owned)
}

pub(super) fn park_create_intent_cas<S: StoragePort + ?Sized>(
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

fn park_deleted_create_for_parent_crawl<S: StoragePort + ?Sized>(
    storage: &mut S,
    intent: &LocalIntentRecord,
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
        && src != &intent.target_container_id
    {
        parent_container_ids.push(src.clone());
    }
    Ok(ContainerCreateReplayOutcome::ParentCrawlNeeded {
        parent_container_ids,
    })
}

fn record_adoption_read_error_and_retry<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    expected_org_id: &str,
    intent: &LocalIntentRecord,
    err: SyncError,
    now_iso: &str,
) -> Result<ContainerCreateReplayOutcome, SyncError> {
    let retry_code = classify_parkable_intent_http_error(&err, "write_access_denied")
        .map(|(_, code)| code)
        .or_else(|| matches!(err, SyncError::Protocol(_)).then_some("revalidation_refused"));
    if let Some(code) = retry_code {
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
        return Ok(ContainerCreateReplayOutcome::RetryWithBackoff);
    }
    if matches!(err, SyncError::Keying(_) | SyncError::Crypto(_)) {
        record_keying_security_incident(
            storage,
            Some(api_origin),
            "container.destination.verify",
            "container",
            Some(&intent.subject_id),
            (!expected_org_id.is_empty()).then_some(expected_org_id),
            &err,
            now_iso,
        );
        let msg = err.to_string();
        park_create_intent_cas(
            storage,
            intent,
            LocalIntentSyncStatus::Blocked,
            "revalidation_refused",
            &msg,
            None,
            now_iso,
        )?;
        return Ok(ContainerCreateReplayOutcome::Parked);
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
    let settled = match settle_container_create_intent_cas(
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
    ) {
        Ok(settled) => settled,
        Err(tearleads_client::repos::RepoError::InvalidInput(msg))
            if msg == tearleads_client::repos::container_hierarchy::ADOPTED_PLACEMENT_CYCLE_ERR =>
        {
            park_create_intent_cas(
                storage,
                intent,
                LocalIntentSyncStatus::Pending,
                "container_cycle",
                &msg,
                None,
                now_iso,
            )?;
            return Ok(ContainerCreateReplayOutcome::RetryWithBackoff);
        }
        Err(err) => return Err(err.into()),
    };
    if settled {
        Ok(ContainerCreateReplayOutcome::Settled {
            container_id: container_id.to_owned(),
            metadata_document_id: verified.metadata_document_id,
        })
    } else {
        Ok(ContainerCreateReplayOutcome::Deferred)
    }
}

fn park_adoption_refusal<S: StoragePort + ?Sized>(
    storage: &mut S,
    intent: &LocalIntentRecord,
    failure_code: &str,
    reason: &str,
    now_iso: &str,
) -> Result<ContainerCreateReplayOutcome, SyncError> {
    park_create_intent_cas(
        storage,
        intent,
        LocalIntentSyncStatus::Blocked,
        failure_code,
        reason,
        None,
        now_iso,
    )?;
    Ok(ContainerCreateReplayOutcome::Parked)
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
    if expected_org_id.is_empty() {
        return super::create_adoption::park_missing_parent_create(storage, intent, now_iso);
    }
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
            return park_deleted_create_for_parent_crawl(storage, intent, &err, now_iso);
        }
        Err(err) => {
            return record_adoption_read_error_and_retry(
                storage,
                client.api_origin(),
                &expected_org_id,
                intent,
                err,
                now_iso,
            );
        }
    };
    let signer_uid = exec.author().signer_user_id.clone();
    let identity = verify_adoptable_container_identity(
        &remote_proj,
        container,
        &expected_org_id,
        &intent.target_container_id,
        &signer_uid,
    );
    let (meta_doc_id, birth_parent_id, head_parent_id) = match identity {
        Ok(ids) => ids,
        Err((code, msg)) => return park_adoption_refusal(storage, intent, code, &msg, now_iso),
    };
    if remote_proj.get("metadataDocument").is_none() {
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
                return park_deleted_create_for_parent_crawl(storage, intent, &err, now_iso);
            }
            Err(err) => {
                return record_adoption_read_error_and_retry(
                    storage,
                    client.api_origin(),
                    &expected_org_id,
                    intent,
                    err,
                    now_iso,
                );
            }
        };
        if let Some(obj) = remote_proj.as_object_mut() {
            obj.insert("metadataDocument".to_owned(), doc_proj);
        }
    }
    match build_verified_adoptable_create(
        &remote_proj,
        meta_doc_id,
        birth_parent_id,
        head_parent_id,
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
            park_adoption_refusal(storage, intent, REFUSAL_REVALIDATION, reason, now_iso)
        }
    }
}
