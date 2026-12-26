//! Local seeded folder tree builder and collaborative member CRDT edit helpers.

use tearleads_core::canonical::StringMap;

use loro::LoroDoc;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::containers::{
    ContainerRecord, get_container, list_child_containers, upsert_container,
};

use crate::crdt::document_shape::{
    DocumentRowAttribution, list_document_rows, read_document_text, read_raw_structured_fields,
    set_document_text, upsert_document_row, write_structured_fields,
};
use crate::editing::{CONTAINER_METADATA_APP_KIND, set_container_icon};
use crate::sync::resolve_record_writer;

use super::SeedError;
use super::deterministic::{
    CONTINUITY_NAMESPACE, derive_seed_uuid, seed_folder_id, unique_folder_name,
};
use super::documents::{
    ContinuityFolder, append_note_addition, pending_file_addition_with_relative_keys,
};
use super::runner_local_v9::{SeedDeterministicRng, effective_runtime_seed};
use super::spec::SeedFileAddition;

/// Summary of idempotent local folder tree creation.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct LocalSeedContainersReport {
    /// Number of newly created containers.
    pub created: usize,
    /// Number of existing containers reused in place.
    pub existing: usize,
    /// Number of seeded folders moved out of their expected parent (left untouched).
    pub left: usize,
    /// Map from positional folder path (e.g. `"folder/0"`, `"folder/0/folder/1"`)
    /// to resolved container ID (absent when the folder was moved/left).
    pub folder_ids_by_path: StringMap<String>,
}

/// Idempotently creates or reuses the Continuity folder hierarchy in SQLite
/// `containers` under `parent_id`, matching `resolveSeedFolder` semantics
/// (reuses existing in place, leaves moved folders & their subtrees untouched,
/// disambiguates sibling display names with `unique_folder_name`).
///
/// # Errors
/// Returns [`SeedError`] on key derivation or SQLite error.
#[allow(clippy::too_many_arguments)]
pub fn create_seeded_containers_local<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    root_id: &str,
    signing_private_key: &[u8],
    writer_user_id: &str,
    runtime_peer_seed: Option<&str>,
    folders: &[ContinuityFolder],
    timestamp_iso: &str,
) -> Result<LocalSeedContainersReport, SeedError> {
    let mut report = LocalSeedContainersReport::default();
    create_seeded_containers_level(
        storage,
        organization_id,
        root_id,
        signing_private_key,
        writer_user_id,
        runtime_peer_seed,
        folders,
        "",
        timestamp_iso,
        &mut report,
    )?;
    Ok(report)
}

#[allow(clippy::too_many_arguments)]
fn create_seeded_containers_level<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    parent_id: &str,
    signing_private_key: &[u8],
    writer_user_id: &str,
    runtime_peer_seed: Option<&str>,
    folders: &[ContinuityFolder],
    prefix: &str,
    timestamp_iso: &str,
    report: &mut LocalSeedContainersReport,
) -> Result<(), SeedError> {
    let rt_seed = effective_runtime_seed(runtime_peer_seed, signing_private_key, writer_user_id);
    for (idx, folder) in folders.iter().enumerate() {
        let path_key = format!("{prefix}folder/{idx}");
        let folder_id = seed_folder_id(signing_private_key, parent_id, &folder.name)?;
        if let Some(existing) = get_container(storage, &folder_id)? {
            if existing.parent_id.as_deref() != Some(parent_id) {
                report.left += 1;
                continue;
            }
            if existing.icon.is_none() && folder.icon.is_some() {
                if existing.metadata_document_id.is_some() {
                    let mut rng = SeedDeterministicRng::new(
                        signing_private_key,
                        "folder-icon",
                        &folder_id,
                        timestamp_iso,
                    );
                    let writer = resolve_record_writer(
                        storage,
                        &mut rng,
                        CONTAINER_METADATA_APP_KIND,
                        &folder_id,
                        &rt_seed,
                        Some(writer_user_id),
                    )?;
                    let _ = set_container_icon(
                        storage,
                        &mut rng,
                        &folder_id,
                        folder.icon.as_deref(),
                        &writer,
                        timestamp_iso,
                    )
                    .map_err(|err| {
                        SeedError::InvalidSpec(format!(
                            "failed to backfill synced folder icon for {folder_id}: {err}"
                        ))
                    })?;
                } else {
                    let mut updated = existing.clone();
                    updated.icon.clone_from(&folder.icon);
                    timestamp_iso.clone_into(&mut updated.local_updated_at);
                    upsert_container(storage, &updated)?;
                }
            }
            report.existing += 1;
        } else {
            let siblings = list_child_containers(storage, parent_id)?;
            let sibling_names = tearleads_core::canonical::StringSet::from_iter(
                siblings.iter().filter_map(|c| c.display_name.clone()),
            );
            let display_name = unique_folder_name(&folder.name, &sibling_names);
            upsert_container(
                storage,
                &ContainerRecord {
                    id: folder_id.clone(),
                    organization_id: organization_id.to_owned(),
                    parent_id: Some(parent_id.to_owned()),
                    system_slot: None,
                    metadata_document_id: None,
                    effective_access_level: "admin".to_owned(),
                    display_name: Some(display_name),
                    icon: folder.icon.clone(),
                    root_lane_member: false,
                    local_created_at: timestamp_iso.to_owned(),
                    local_updated_at: timestamp_iso.to_owned(),
                    server_created_at: None,
                    server_updated_at: None,
                },
            )?;
            report.created += 1;
        }
        report
            .folder_ids_by_path
            .insert(path_key.clone(), folder_id.clone());
        create_seeded_containers_level(
            storage,
            organization_id,
            &folder_id,
            signing_private_key,
            writer_user_id,
            runtime_peer_seed,
            &folder.folders,
            &format!("{path_key}/"),
            timestamp_iso,
            report,
        )?;
    }
    Ok(())
}

/// Applies a collaborative note addition to `doc` if not already present.
/// Returns `true` when `doc` was modified.
///
/// # Errors
/// Returns [`SeedError::Crdt`] on Loro write failure.
pub fn apply_note_addition_to_doc(doc: &LoroDoc, addition_text: &str) -> Result<bool, SeedError> {
    let current = read_document_text(doc);
    let Some(next) = append_note_addition(&current, addition_text) else {
        return Ok(false);
    };
    set_document_text(doc, &next)?;
    Ok(true)
}

/// Applies a collaborative file addition (`fields` and/or `rows`) to `doc`
/// idempotently, respecting `later` additions. Returns `true` when modified.
///
/// # Errors
/// Returns [`SeedError`] on Loro write or deterministic row UUID failure.
pub fn apply_file_addition_to_doc(
    doc: &LoroDoc,
    addition: &SeedFileAddition,
    later: &[SeedFileAddition],
    local_id: &str,
    addition_index: usize,
    signing_private_key: &[u8],
    attribution: &DocumentRowAttribution,
) -> Result<bool, SeedError> {
    apply_file_addition_to_doc_with_options(
        doc,
        addition,
        later,
        &[],
        &[],
        local_id,
        addition_index,
        signing_private_key,
        attribution,
    )
}

/// Extended variant of [`apply_file_addition_to_doc`] supporting explicit
/// symbolic row IDs (`row_ids`) and relative-date row keys (`relative_row_keys`).
///
/// # Errors
/// Returns [`SeedError`] on Loro write or deterministic row UUID failure.
#[allow(clippy::too_many_arguments)]
pub fn apply_file_addition_to_doc_with_options(
    doc: &LoroDoc,
    addition: &SeedFileAddition,
    later: &[SeedFileAddition],
    row_ids: &[Option<String>],
    relative_row_keys: &[String],
    local_id: &str,
    addition_index: usize,
    signing_private_key: &[u8],
    attribution: &DocumentRowAttribution,
) -> Result<bool, SeedError> {
    let raw_fields = read_raw_structured_fields(doc);
    let current_fields =
        StringMap::from_pairs(raw_fields.into_sorted_vec().into_iter().filter_map(
            |(k, v)| match v {
                tearleads_client::projectors::RawFieldValue::String(s) => Some((k, s)),
                _ => None,
            },
        ));
    let current_rows: Vec<StringMap<String>> = list_document_rows(doc)
        .into_iter()
        .map(|r| r.fields)
        .collect();
    let Some(pending) = pending_file_addition_with_relative_keys(
        &current_fields,
        &current_rows,
        addition,
        later,
        relative_row_keys,
    ) else {
        return Ok(false);
    };
    if !pending.fields.is_empty() {
        let patch = tearleads_core::canonical::StringMap::from_pairs(
            pending
                .fields
                .iter()
                .map(|(k, v)| (k.to_owned(), Some(v.to_owned()))),
        );
        write_structured_fields(doc, &patch)?;
    }
    for (row_idx, row) in pending.rows.iter().enumerate() {
        let source_idx = pending.row_indices.get(row_idx).copied().unwrap_or(row_idx);
        let explicit_id = row_ids.get(source_idx).and_then(Option::as_deref);
        let row_id = match explicit_id {
            Some(id) => id.to_owned(),
            None => derive_seed_uuid(
                signing_private_key,
                CONTINUITY_NAMESPACE,
                &format!("{local_id}/addition/{addition_index}/row/{source_idx}"),
            )?,
        };
        upsert_document_row(doc, &row_id, &row.to_string_map(), attribution)?;
    }
    Ok(true)
}
