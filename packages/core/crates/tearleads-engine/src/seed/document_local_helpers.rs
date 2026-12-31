//! Local seeded folder tree builder and collaborative member CRDT edit helpers.

use tearleads_core::canonical::{StringMap, StringSet};

use loro::LoroDoc;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::containers::{ContainerRecord, get_container, list_child_containers};
use tearleads_client::repos::documents::get_document;
use tearleads_client::repos::intent_ops::get_local_intent;
use tearleads_client::repos::intents::{LocalIntentLane, upsert_local_intent};

use crate::crdt::document_shape::{
    DocumentRowAttribution, list_document_rows, read_document_text, read_raw_structured_fields,
    set_document_text, upsert_document_row, write_structured_fields,
};
use crate::crdt::empty_version_vector;
use crate::editing::container_move::build_create_intent;
use crate::editing::{
    CONTAINER_METADATA_APP_KIND, CreateChildContainerInput, create_child_container,
    set_container_icon,
};
use crate::sync::document_write::random_uuid_v4;
use crate::sync::resolve_record_writer;

use super::SeedError;
use super::deterministic::{
    CONTINUITY_NAMESPACE, derive_seed_uuid, derive_stable_document_id, seed_folder_id,
    unique_folder_name,
};
use super::documents::{
    ContinuityFolder, append_note_addition, pending_file_addition_with_row_ids,
};
use super::runner::LocalSeedSyncMode;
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

/// Account and root context for [`create_seeded_containers_local`].
pub struct LocalSeedContainersContext<'a> {
    /// Owning organization UUID.
    pub organization_id: &'a str,
    /// Parent root container ID under which folders are seeded.
    pub root_id: &'a str,
    /// Root signing private key used for deterministic folder IDs and intents.
    pub signing_private_key: &'a [u8],
    /// Writer user ID stamped on container metadata edits.
    pub writer_user_id: &'a str,
    /// Optional per-device/per-run peer seed mixed into Loro metadata writes.
    pub runtime_peer_seed: Option<&'a str>,
}

impl std::fmt::Debug for LocalSeedContainersContext<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LocalSeedContainersContext")
            .finish_non_exhaustive()
    }
}

/// Row-identity options for [`apply_file_addition_to_doc_with_options`].
pub struct FileAdditionApplyOptions<'a> {
    /// Optional explicit symbolic row IDs aligned with `addition.rows`.
    pub row_ids: &'a [Option<String>],
    /// Relative-date row keys used to derive key-independent row IDs.
    pub relative_row_keys: &'a [String],
    /// Owner local document ID scoping deterministic row UUIDs.
    pub local_id: &'a str,
    /// Positional index of `addition` in the document's additions list.
    pub addition_index: usize,
    /// Signing private key used for deterministic row UUID derivation.
    pub signing_private_key: &'a [u8],
}

impl std::fmt::Debug for FileAdditionApplyOptions<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("FileAdditionApplyOptions")
            .finish_non_exhaustive()
    }
}

struct LocalFolderLevelCtx<'a> {
    account: &'a LocalSeedContainersContext<'a>,
    rt_seed: String,
    defer_remote_sync: bool,
    timestamp_iso: &'a str,
}

/// Idempotently creates or reuses the Continuity folder hierarchy in SQLite
/// `containers` under `account.root_id`, matching `resolveSeedFolder` semantics
/// (reuses existing in place, leaves moved folders & their subtrees untouched,
/// disambiguates sibling display names with `unique_folder_name`).
///
/// # Errors
/// Returns [`SeedError`] on key derivation or SQLite error.
pub fn create_seeded_containers_local<S: StoragePort + ?Sized>(
    storage: &mut S,
    folders: &[ContinuityFolder],
    account: &LocalSeedContainersContext<'_>,
    timestamp_iso: &str,
) -> Result<LocalSeedContainersReport, SeedError> {
    create_seeded_containers_local_with_sync_mode(
        storage,
        folders,
        account,
        LocalSeedSyncMode::DeviceFirstSync,
        timestamp_iso,
    )
}

pub(super) fn create_seeded_containers_local_with_sync_mode<S: StoragePort + ?Sized>(
    storage: &mut S,
    folders: &[ContinuityFolder],
    account: &LocalSeedContainersContext<'_>,
    sync_mode: LocalSeedSyncMode,
    timestamp_iso: &str,
) -> Result<LocalSeedContainersReport, SeedError> {
    let mut report = LocalSeedContainersReport::default();
    let ctx = LocalFolderLevelCtx {
        account,
        rt_seed: effective_runtime_seed(
            account.runtime_peer_seed,
            account.signing_private_key,
            account.writer_user_id,
        ),
        defer_remote_sync: sync_mode == LocalSeedSyncMode::OfflineOnly,
        timestamp_iso,
    };
    create_seeded_containers_level(storage, account.root_id, "", folders, &ctx, &mut report)?;
    Ok(report)
}

/// Ensures an unsynced local-only container (`server_created_at: None`) owns a
/// pending `container.create` intent so device-first sync uploads it cleanly.
pub(super) fn ensure_local_container_create_intent<S: StoragePort + ?Sized>(
    storage: &mut S,
    container: &ContainerRecord,
    parent_id: &str,
    signing_private_key: &[u8],
    timestamp_iso: &str,
) -> Result<(), SeedError> {
    if container.server_created_at.is_some() {
        return Ok(());
    }
    if get_local_intent(storage, LocalIntentLane::ContainerCreate, &container.id)?.is_some() {
        return Ok(());
    }
    let mut rng = SeedDeterministicRng::new(
        signing_private_key,
        "folder-create-intent",
        &container.id,
        timestamp_iso,
    );
    let intent_id = random_uuid_v4(&mut rng)?;
    let intent = build_create_intent(intent_id, &container.id, parent_id, false, timestamp_iso);
    upsert_local_intent(storage, &intent)?;
    Ok(())
}

/// Guards seed metadata backfills (folder icon, `primaryDocumentId`) against
/// editing a listed remote folder before its metadata document has downloaded,
/// matching `backfill_system_container_metadata` (`editing/container_mutations.rs`).
pub(super) fn is_container_metadata_ready_for_seed_backfill<S: StoragePort + ?Sized>(
    storage: &mut S,
    container: &ContainerRecord,
) -> Result<bool, SeedError> {
    if container.server_created_at.is_some() && container.metadata_document_id.is_some() {
        let empty_vv = empty_version_vector();
        return Ok(
            get_document(storage, CONTAINER_METADATA_APP_KIND, &container.id)?.is_some_and(|doc| {
                !doc.snapshot_end_version.is_empty() && doc.snapshot_end_version != empty_vv
            }),
        );
    }
    Ok(true)
}

fn create_seeded_containers_level<S: StoragePort + ?Sized>(
    storage: &mut S,
    parent_id: &str,
    prefix: &str,
    folders: &[ContinuityFolder],
    ctx: &LocalFolderLevelCtx<'_>,
    report: &mut LocalSeedContainersReport,
) -> Result<(), SeedError> {
    let account = ctx.account;
    for (idx, folder) in folders.iter().enumerate() {
        let path_key = format!("{prefix}folder/{idx}");
        let folder_id = seed_folder_id(account.signing_private_key, parent_id, &folder.name)?;
        if let Some(existing) = get_container(storage, &folder_id)? {
            if existing.parent_id.as_deref() != Some(parent_id) {
                report.left += 1;
                continue;
            }
            if !ctx.defer_remote_sync {
                ensure_local_container_create_intent(
                    storage,
                    &existing,
                    parent_id,
                    account.signing_private_key,
                    ctx.timestamp_iso,
                )?;
            }
            if existing.icon.is_none()
                && folder.icon.is_some()
                && is_container_metadata_ready_for_seed_backfill(storage, &existing)?
            {
                backfill_seeded_folder_icon(storage, &folder_id, folder.icon.as_deref(), ctx)?;
            }
            report.existing += 1;
        } else {
            let siblings = list_child_containers(storage, parent_id)?;
            let sibling_names = tearleads_core::canonical::StringSet::from_iter(
                siblings.iter().filter_map(|c| c.display_name.clone()),
            );
            let display_name = unique_folder_name(&folder.name, &sibling_names);
            let mut rng = SeedDeterministicRng::new(
                account.signing_private_key,
                "folder-create",
                &folder_id,
                ctx.timestamp_iso,
            );
            let _ = create_child_container(
                storage,
                &mut rng,
                &CreateChildContainerInput {
                    parent_id,
                    organization_id: Some(account.organization_id),
                    name: &display_name,
                    icon: folder.icon.as_deref(),
                    system_slot: None,
                    container_id: Some(&folder_id),
                    defer_remote_sync: ctx.defer_remote_sync,
                    await_parent_listing: false,
                    runtime_seed: &ctx.rt_seed,
                    user_id: Some(account.writer_user_id),
                    now_iso: ctx.timestamp_iso,
                },
            )
            .map_err(|err| {
                SeedError::InvalidSpec(format!("failed to create seeded folder {folder_id}: {err}"))
            })?;
            report.created += 1;
        }
        report
            .folder_ids_by_path
            .insert(path_key.clone(), folder_id.clone());
        create_seeded_containers_level(
            storage,
            &folder_id,
            &format!("{path_key}/"),
            &folder.folders,
            ctx,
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
        &FileAdditionApplyOptions {
            row_ids: &[],
            relative_row_keys: &[],
            local_id,
            addition_index,
            signing_private_key,
        },
        attribution,
    )
}

/// Computes the deterministic row UUID for row `source_row_index` of collaborative
/// addition `addition_index` on `owner_local_id`.
///
/// Relative-date kinds (`calendar`, `todo_list`) derive key-independent IDs from
/// `(owner_local_id, addition_index, source_row_index)` so both the owner's
/// pre-check and the collaborator's write session compute identical row IDs.
///
/// # Errors
/// Returns [`SeedError`] if deterministic UUID derivation fails.
pub fn deterministic_addition_row_id(
    owner_local_id: &str,
    addition_index: usize,
    source_row_index: usize,
    explicit_row_id: Option<&str>,
    relative_row_keys: &[String],
    signing_private_key: &[u8],
) -> Result<String, SeedError> {
    if let Some(id) = explicit_row_id {
        return Ok(id.to_owned());
    }
    if !relative_row_keys.is_empty() {
        return Ok(derive_stable_document_id(&format!(
            "seed-addition-row:{owner_local_id}:{addition_index}:{source_row_index}"
        )));
    }
    derive_seed_uuid(
        signing_private_key,
        CONTINUITY_NAMESPACE,
        &format!("{owner_local_id}/addition/{addition_index}/row/{source_row_index}"),
    )
}

/// Extended variant of [`apply_file_addition_to_doc`] supporting explicit
/// symbolic row IDs (`options.row_ids`) and relative-date row keys
/// (`options.relative_row_keys`).
///
/// # Errors
/// Returns [`SeedError`] on Loro write or deterministic row UUID failure.
pub fn apply_file_addition_to_doc_with_options(
    doc: &LoroDoc,
    addition: &SeedFileAddition,
    later: &[SeedFileAddition],
    options: &FileAdditionApplyOptions<'_>,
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
    let doc_rows = list_document_rows(doc);
    let existing_row_ids: StringSet = doc_rows.iter().map(|r| r.id.clone()).collect();
    let current_rows: Vec<StringMap<String>> = doc_rows.into_iter().map(|r| r.fields).collect();
    let expected_row_ids: Vec<String> = addition
        .rows
        .as_deref()
        .unwrap_or(&[])
        .iter()
        .enumerate()
        .map(|(source_idx, _)| {
            deterministic_addition_row_id(
                options.local_id,
                options.addition_index,
                source_idx,
                options.row_ids.get(source_idx).and_then(Option::as_deref),
                options.relative_row_keys,
                options.signing_private_key,
            )
        })
        .collect::<Result<Vec<_>, _>>()?;
    let Some(pending) = pending_file_addition_with_row_ids(
        &current_fields,
        &current_rows,
        &existing_row_ids,
        &expected_row_ids,
        addition,
        later,
        options.relative_row_keys,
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
        let row_id = match expected_row_ids.get(source_idx) {
            Some(id) => id.clone(),
            None => deterministic_addition_row_id(
                options.local_id,
                options.addition_index,
                source_idx,
                options.row_ids.get(source_idx).and_then(Option::as_deref),
                options.relative_row_keys,
                options.signing_private_key,
            )?,
        };
        if existing_row_ids.contains(row_id.as_str()) {
            continue;
        }
        upsert_document_row(doc, &row_id, &row.to_string_map(), attribution)?;
    }
    Ok(true)
}

fn backfill_seeded_folder_icon<S: StoragePort + ?Sized>(
    storage: &mut S,
    folder_id: &str,
    icon: Option<&str>,
    ctx: &LocalFolderLevelCtx<'_>,
) -> Result<(), SeedError> {
    let account = ctx.account;
    let mut rng = SeedDeterministicRng::new(
        account.signing_private_key,
        "folder-icon",
        folder_id,
        ctx.timestamp_iso,
    );
    let writer = resolve_record_writer(
        storage,
        &mut rng,
        CONTAINER_METADATA_APP_KIND,
        folder_id,
        &ctx.rt_seed,
        Some(account.writer_user_id),
    )?;
    let _ = set_container_icon(
        storage,
        &mut rng,
        folder_id,
        icon,
        &writer,
        ctx.timestamp_iso,
    )
    .map_err(|err| {
        SeedError::InvalidSpec(format!(
            "failed to backfill folder icon for {folder_id}: {err}"
        ))
    })?;
    Ok(())
}
