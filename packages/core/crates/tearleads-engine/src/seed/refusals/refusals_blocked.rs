//! Blocked folder-create local sync-refusal fixtures (`foreign_container_create`
//! and `path_too_deep`).

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::containers::{ContainerRecord, upsert_container};
use tearleads_client::repos::documents::{DocumentRecord, upsert_document};
use tearleads_client::repos::intents::{
    LocalIntentHold, LocalIntentLane, LocalIntentRecord, upsert_local_intent,
};

use super::SeedError;
use super::refusals::SeedSyncRefusalsLocalInput;
use super::refusals_writer::FixtureWriter;

const CREATE: (LocalIntentLane, &str) = (LocalIntentLane::ContainerCreate, "container.create");

pub(super) fn seed_blocked_folder_creates<S: StoragePort + ?Sized>(
    writer: &mut FixtureWriter<'_, S>,
    input: &SeedSyncRefusalsLocalInput<'_>,
) -> Result<(String, String), SeedError> {
    let foreign_parent_id = seed_blocked_foreign_parent(writer, input)?;
    let path_too_deep_id = seed_blocked_path_too_deep(writer, input)?;
    Ok((foreign_parent_id, path_too_deep_id))
}

fn seed_blocked_foreign_parent<S: StoragePort + ?Sized>(
    writer: &mut FixtureWriter<'_, S>,
    input: &SeedSyncRefusalsLocalInput<'_>,
) -> Result<String, SeedError> {
    let folder_id = writer.id("folder/blocked-foreign-parent")?;
    let metadata_id = writer.id("folder/blocked-foreign-parent-metadata")?;
    upsert_container(
        writer.storage,
        &ContainerRecord {
            parent_id: Some(input.target_folder_id.to_owned()),
            metadata_document_id: Some(metadata_id.clone()),
            display_name: Some("Blocked Folder: Foreign Parent".to_owned()),
            ..ContainerRecord::new(&folder_id, input.organization_id, "admin", writer.ts)
        },
    )?;
    upsert_document(
        writer.storage,
        &DocumentRecord {
            document_id: Some(metadata_id),
            access_state_hash: Some("seed-foreign-access-hash".to_owned()),
            ..DocumentRecord::new("container-metadata", &folder_id, "admin", writer.ts)
        },
    )?;
    let refused = writer.refused_intent(
        "intent/blocked-foreign-parent",
        CREATE,
        &folder_id,
        input.target_folder_id,
        "foreign_container_create",
        "Cannot create a new folder inside a foreign organization root (403).",
    )?;
    upsert_local_intent(writer.storage, &refused)?;
    Ok(folder_id)
}

fn seed_blocked_path_too_deep<S: StoragePort + ?Sized>(
    writer: &mut FixtureWriter<'_, S>,
    input: &SeedSyncRefusalsLocalInput<'_>,
) -> Result<String, SeedError> {
    let folder_id = writer.id("folder/blocked-path-too-deep")?;
    upsert_container(
        writer.storage,
        &ContainerRecord {
            parent_id: Some(input.target_folder_id.to_owned()),
            display_name: Some("Blocked Folder: Path Too Deep".to_owned()),
            ..ContainerRecord::new(&folder_id, input.organization_id, "admin", writer.ts)
        },
    )?;
    let refused = LocalIntentRecord {
        hold: LocalIntentHold::Held {
            kind: "path_too_deep".to_owned(),
            since: writer.ts.to_owned(),
        },
        ..writer.refused_intent(
            "intent/blocked-path-too-deep",
            CREATE,
            &folder_id,
            input.target_folder_id,
            "path_too_deep",
            "Folder nesting exceeded the maximum container path depth.",
        )?
    };
    upsert_local_intent(writer.storage, &refused)?;
    Ok(folder_id)
}
