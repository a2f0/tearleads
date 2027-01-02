//! Verified `#3950` self-authored conflict adoption and intent parking helpers
//! for `container.create` local-intent replay.

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::containers::{ContainerRecord, get_container};
use tearleads_client::repos::intent_ops::{
    AdoptionPlacementInput, RecordIntentErrorCas, SettleContainerCreateInput,
    record_local_intent_error_cas, settle_container_create_intent_cas,
};
use tearleads_client::repos::intents::{
    LocalIntentHold, LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus,
};

use super::super::SyncError;
use super::super::adopt_decisions::{
    REFUSAL_REVALIDATION, needs_owed_container_move, verify_adoptable_container_identity,
};
use super::super::document_write::random_uuid_v4;
use super::super::executor_trust::{
    fetch_and_verify_container_projection, fetch_and_verify_document_projection,
};
use super::super::step_projection_checkpoints::record_keying_security_incident;
use super::create_adoption::ContainerCreateReplayOutcome;
use super::projection_verify::ContainerProjectionWire;
use super::wire_types::{
    classify_parkable_intent_http_error, is_already_deleted_container_error,
    is_already_purged_or_missing_doc_error,
};
use crate::sync::step_recipient_refresh::MutationPorts;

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

fn build_verified_adoptable_create(
    projection: ContainerProjectionWire<'_>,
    metadata_document_id: String,
    birth_parent_id: String,
    head_parent_id: String,
) -> Result<VerifiedAdoptableContainerCreate, &'static str> {
    let (metadata_manifest_hash, server_created_at) = projection.parse_adoptable_metadata()?;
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
        ContainerProjectionWire::from_wire(projection),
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
    if matches!(
        err,
        SyncError::Keying(_)
            | SyncError::Crypto(_)
            | SyncError::TransparencyProofRefused(_)
            | SyncError::TransparencySecurityViolation(_)
    ) {
        let subject = super::super::step_projection_checkpoints::KeyingIncidentSubject {
            trust_domain: Some(api_origin),
            operation: "container.destination.verify",
            object_kind: "container",
            object_id: Some(&intent.subject_id),
            organization_id: (!expected_org_id.is_empty()).then_some(expected_org_id),
        };
        record_keying_security_incident(storage, &subject, &err, now_iso);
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

fn settle_verified_adopted_container_create<S, H, K, C, R>(
    ports: &mut MutationPorts<'_, '_, S, H, K, C, R>,
    container_id: &str,
    intent: &LocalIntentRecord,
    remote_proj: Value,
    verified: VerifiedAdoptableContainerCreate,
    now_iso: &str,
) -> Result<ContainerCreateReplayOutcome, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    ports
        .exec
        .insert_verified_container_projection(container_id.to_owned(), remote_proj);
    let owed_move_id = if needs_owed_container_move(
        &verified.birth_parent_id,
        &verified.head_parent_id,
        &intent.target_container_id,
    ) {
        Some(random_uuid_v4(ports.rng)?)
    } else {
        None
    };
    let ts = if verified.server_created_at.is_empty() {
        now_iso
    } else {
        verified.server_created_at.as_str()
    };
    let settled = match settle_container_create_intent_cas(
        ports.storage,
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
                ports.storage,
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

/// What happens to `intent` if its folder, or the folder's document, could not be read.
fn settle_failed_adoption_read<S, H, K, C, R>(
    ports: &mut MutationPorts<'_, '_, S, H, K, C, R>,
    intent: &LocalIntentRecord,
    organization_id: &str,
    err: SyncError,
    is_gone: bool,
    now_iso: &str,
) -> Result<ContainerCreateReplayOutcome, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    if is_gone {
        return park_deleted_create_for_parent_crawl(ports.storage, intent, &err, now_iso);
    }
    let api_origin = ports.client.api_origin();
    record_adoption_read_error_and_retry(
        ports.storage,
        api_origin,
        organization_id,
        intent,
        err,
        now_iso,
    )
}

pub(super) fn try_adopt_existing_container_create<S, H, K, C, R>(
    ports: &mut MutationPorts<'_, '_, S, H, K, C, R>,
    container: &ContainerRecord,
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
    let expected_org_id = if container.organization_id.is_empty() {
        get_container(ports.storage, &intent.target_container_id)?
            .map(|p| p.organization_id)
            .unwrap_or_default()
    } else {
        container.organization_id.clone()
    };
    if expected_org_id.is_empty() {
        return super::create_adoption::park_missing_parent_create(ports.storage, intent, now_iso);
    }
    let mut remote_proj = match fetch_and_verify_container_projection(
        ports.exec,
        ports.storage,
        ports.client,
        ports.held,
        &container.id,
        now_iso,
    ) {
        Ok(proj) => proj,
        Err(err) => {
            let gone = is_already_deleted_container_error(&err);
            return settle_failed_adoption_read(
                ports,
                intent,
                &expected_org_id,
                err,
                gone,
                now_iso,
            );
        }
    };
    let signer_uid = ports.exec.author().signer_user_id.clone();
    let identity = verify_adoptable_container_identity(
        &remote_proj,
        container,
        &expected_org_id,
        &intent.target_container_id,
        &signer_uid,
    );
    let (meta_doc_id, birth_parent_id, head_parent_id) = match identity {
        Ok(ids) => ids,
        Err((code, msg)) => {
            return park_adoption_refusal(ports.storage, intent, code, &msg, now_iso);
        }
    };
    if remote_proj.get("metadataDocument").is_none() {
        let doc_proj = match fetch_and_verify_document_projection(
            ports.exec,
            ports.storage,
            ports.client,
            ports.held,
            &meta_doc_id,
            now_iso,
        ) {
            Ok(proj) => proj,
            Err(err) => {
                let gone = is_already_deleted_container_error(&err)
                    || is_already_purged_or_missing_doc_error(&err);
                return settle_failed_adoption_read(
                    ports,
                    intent,
                    &expected_org_id,
                    err,
                    gone,
                    now_iso,
                );
            }
        };
        if let Some(obj) = remote_proj.as_object_mut() {
            obj.insert("metadataDocument".to_owned(), doc_proj);
        }
    }
    match build_verified_adoptable_create(
        ContainerProjectionWire::from_wire(&remote_proj),
        meta_doc_id,
        birth_parent_id,
        head_parent_id,
    ) {
        Ok(verified) => settle_verified_adopted_container_create(
            ports,
            &container.id,
            intent,
            remote_proj,
            verified,
            now_iso,
        ),
        Err(reason) => {
            park_adoption_refusal(ports.storage, intent, REFUSAL_REVALIDATION, reason, now_iso)
        }
    }
}
