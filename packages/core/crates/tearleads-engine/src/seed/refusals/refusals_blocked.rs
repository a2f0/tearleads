//! Blocked folder-create local sync-refusal fixtures (`foreign_container_create`
//! and `path_too_deep`).

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::containers::{ContainerRecord, upsert_container};
use tearleads_client::repos::documents::{DocumentRecord, DocumentSyncFailure, upsert_document};
use tearleads_client::repos::intents::{
    LocalIntentHold, LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus, upsert_local_intent,
};

use super::SeedError;
use super::deterministic::{SYNC_REFUSALS_NAMESPACE, derive_seed_uuid};
use super::refusals::SeedSyncRefusalsLocalInput;

pub(super) fn seed_blocked_folder_creates<S: StoragePort + ?Sized>(
    storage: &mut S,
    input: &SeedSyncRefusalsLocalInput<'_>,
    ts: &str,
) -> Result<(String, String), SeedError> {
    let foreign_parent_id = seed_blocked_foreign_parent(storage, input, ts)?;
    let path_too_deep_id = seed_blocked_path_too_deep(storage, input, ts)?;
    Ok((foreign_parent_id, path_too_deep_id))
}

fn seed_blocked_foreign_parent<S: StoragePort + ?Sized>(
    storage: &mut S,
    input: &SeedSyncRefusalsLocalInput<'_>,
    ts: &str,
) -> Result<String, SeedError> {
    let key = input.signing_private_key;
    let foreign_parent_id = derive_seed_uuid(
        key,
        SYNC_REFUSALS_NAMESPACE,
        "folder/blocked-foreign-parent",
    )?;
    let foreign_meta_doc_id = derive_seed_uuid(
        key,
        SYNC_REFUSALS_NAMESPACE,
        "folder/blocked-foreign-parent-metadata",
    )?;
    upsert_container(
        storage,
        &ContainerRecord {
            id: foreign_parent_id.clone(),
            organization_id: input.organization_id.to_owned(),
            parent_id: Some(input.target_folder_id.to_owned()),
            system_slot: None,
            metadata_document_id: Some(foreign_meta_doc_id.clone()),
            effective_access_level: "admin".to_owned(),
            display_name: Some("Blocked Folder: Foreign Parent".to_owned()),
            icon: None,
            root_lane_member: false,
            local_created_at: ts.to_owned(),
            local_updated_at: ts.to_owned(),
            server_created_at: None,
            server_updated_at: None,
        },
    )?;
    upsert_document(
        storage,
        &DocumentRecord {
            app_kind: "container-metadata".to_owned(),
            local_id: foreign_parent_id.clone(),
            document_id: Some(foreign_meta_doc_id),
            access_epoch: 1,
            access_state_hash: Some("seed-foreign-access-hash".to_owned()),
            effective_access_level: "admin".to_owned(),
            last_commit_lsn: None,
            pending_base_version: None,
            pull_continuation: None,
            peer_salt: None,
            committed_version: None,
            recovery_generation: 0,
            recovery_document_id: None,
            snapshot_end_version: String::new(),
            restored_from_backup: false,
            sync_failure: DocumentSyncFailure::None,
            updated_at: ts.to_owned(),
        },
    )?;
    upsert_local_intent(
        storage,
        &LocalIntentRecord {
            id: derive_seed_uuid(
                key,
                SYNC_REFUSALS_NAMESPACE,
                "intent/blocked-foreign-parent",
            )?,
            lane: LocalIntentLane::ContainerCreate,
            intent_type: "container.create".to_owned(),
            subject_id: foreign_parent_id.clone(),
            local_id: None,
            target_container_id: input.target_folder_id.to_owned(),
            source_container_id: None,
            replace_linked_containers: false,
            remote_container_id: None,
            remote_metadata_document_id: None,
            remote_metadata_access_state_hash: None,
            sync_status: LocalIntentSyncStatus::Blocked,
            hold: LocalIntentHold::None,
            failure_code: Some("foreign_container_create".to_owned()),
            last_error: Some(
                "Cannot create a new folder inside a foreign organization root (403).".to_owned(),
            ),
            last_attempted_at: Some(ts.to_owned()),
            created_at: ts.to_owned(),
            updated_at: ts.to_owned(),
        },
    )?;
    Ok(foreign_parent_id)
}

fn seed_blocked_path_too_deep<S: StoragePort + ?Sized>(
    storage: &mut S,
    input: &SeedSyncRefusalsLocalInput<'_>,
    ts: &str,
) -> Result<String, SeedError> {
    let key = input.signing_private_key;
    let path_too_deep_id =
        derive_seed_uuid(key, SYNC_REFUSALS_NAMESPACE, "folder/blocked-path-too-deep")?;
    upsert_container(
        storage,
        &ContainerRecord {
            id: path_too_deep_id.clone(),
            organization_id: input.organization_id.to_owned(),
            parent_id: Some(input.target_folder_id.to_owned()),
            system_slot: None,
            metadata_document_id: None,
            effective_access_level: "admin".to_owned(),
            display_name: Some("Blocked Folder: Path Too Deep".to_owned()),
            icon: None,
            root_lane_member: false,
            local_created_at: ts.to_owned(),
            local_updated_at: ts.to_owned(),
            server_created_at: None,
            server_updated_at: None,
        },
    )?;
    upsert_local_intent(
        storage,
        &LocalIntentRecord {
            id: derive_seed_uuid(key, SYNC_REFUSALS_NAMESPACE, "intent/blocked-path-too-deep")?,
            lane: LocalIntentLane::ContainerCreate,
            intent_type: "container.create".to_owned(),
            subject_id: path_too_deep_id.clone(),
            local_id: None,
            target_container_id: input.target_folder_id.to_owned(),
            source_container_id: None,
            replace_linked_containers: false,
            remote_container_id: None,
            remote_metadata_document_id: None,
            remote_metadata_access_state_hash: None,
            sync_status: LocalIntentSyncStatus::Blocked,
            hold: LocalIntentHold::Held {
                kind: "path_too_deep".to_owned(),
                since: ts.to_owned(),
            },
            failure_code: Some("path_too_deep".to_owned()),
            last_error: Some(
                "Folder nesting exceeded the maximum container path depth.".to_owned(),
            ),
            last_attempted_at: Some(ts.to_owned()),
            created_at: ts.to_owned(),
            updated_at: ts.to_owned(),
        },
    )?;
    Ok(path_too_deep_id)
}
