//! Blocked folder-create local sync-refusal fixtures (`foreign_container_create`
//! and `path_too_deep`).

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::containers::{ContainerRecord, upsert_container};
use tearleads_client::repos::documents::{DocumentRecord, upsert_document};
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
            parent_id: Some(input.target_folder_id.to_owned()),
            metadata_document_id: Some(foreign_meta_doc_id.clone()),
            display_name: Some("Blocked Folder: Foreign Parent".to_owned()),
            ..ContainerRecord::new(&foreign_parent_id, input.organization_id, "admin", ts)
        },
    )?;
    upsert_document(
        storage,
        &DocumentRecord {
            document_id: Some(foreign_meta_doc_id),
            access_state_hash: Some("seed-foreign-access-hash".to_owned()),
            ..DocumentRecord::new("container-metadata", &foreign_parent_id, "admin", ts)
        },
    )?;
    upsert_local_intent(
        storage,
        &LocalIntentRecord {
            sync_status: LocalIntentSyncStatus::Blocked,
            failure_code: Some("foreign_container_create".to_owned()),
            last_error: Some(
                "Cannot create a new folder inside a foreign organization root (403).".to_owned(),
            ),
            last_attempted_at: Some(ts.to_owned()),
            ..LocalIntentRecord::new(
                &derive_seed_uuid(
                    key,
                    SYNC_REFUSALS_NAMESPACE,
                    "intent/blocked-foreign-parent",
                )?,
                LocalIntentLane::ContainerCreate,
                "container.create",
                &foreign_parent_id,
                input.target_folder_id,
                ts,
            )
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
            parent_id: Some(input.target_folder_id.to_owned()),
            display_name: Some("Blocked Folder: Path Too Deep".to_owned()),
            ..ContainerRecord::new(&path_too_deep_id, input.organization_id, "admin", ts)
        },
    )?;
    upsert_local_intent(
        storage,
        &LocalIntentRecord {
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
            ..LocalIntentRecord::new(
                &derive_seed_uuid(key, SYNC_REFUSALS_NAMESPACE, "intent/blocked-path-too-deep")?,
                LocalIntentLane::ContainerCreate,
                "container.create",
                &path_too_deep_id,
                input.target_folder_id,
                ts,
            )
        },
    )?;
    Ok(path_too_deep_id)
}
