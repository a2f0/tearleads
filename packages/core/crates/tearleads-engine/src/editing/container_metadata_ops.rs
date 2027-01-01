//! Shared `container-metadata` CRDT read/write, projection refresh, and
//! FTS5 container search indexing helpers.

use loro::{LoroDoc, LoroMap, LoroValue, PeerID, ValueOrContainer};
use tearleads_client::persistence::projections::{
    DOCUMENT_SEARCH_MAX_TITLE_CHARS, normalize_document_search_text,
};
use tearleads_client::ports::{RngPort, SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::containers::{ContainerRecord, get_container};
use tearleads_client::repos::documents::{
    DocumentRecord, DocumentSyncFailure, get_document, upsert_document,
};
use tearleads_client::repos::history::{
    DocumentHistoryCheckpoint, DocumentHistoryUpdate, HistoryUpdateState, PartialVersionRange,
    append_history_updates, save_history_checkpoint_cas,
};
use tearleads_client::repos::search::{
    delete_container_search_entry, upsert_container_search_entry,
};
use tearleads_client::repos::{RepoError, run_in_savepoint};
use zeroize::Zeroize as _;

use crate::crdt::{
    encode_base64, encode_version_vector, export_all_updates, export_updates_since,
    get_import_blob_metadata,
};
use crate::sync::RecordWriter;
use crate::sync::document_write::random_uuid_v4;
use crate::sync::tail_settlement::reconstruct_document_from_storage;

use super::error::EditingError;
use super::local_projection_queries::{
    CONTAINER_METADATA_MAP_KEY, ProjectionContainerNode, container_node_from_record,
    read_container_metadata_fields,
};
use super::session_types::{CONTAINER_METADATA_APP_KIND, can_write_effective_access_level};

pub(super) struct UpdatedMetaDoc {
    pub(super) before_vv: String,
    pub(super) end_vv: String,
    pub(super) checkpoint_b64: String,
    pub(super) outbox_delta_b64: String,
    pub(super) has_delta_ops: bool,
    pub(super) display_name: Option<String>,
    pub(super) icon: Option<String>,
}

pub(super) fn build_next_meta_record(
    existing: Option<DocumentRecord>,
    container: &ContainerRecord,
    new_row_salt: Option<String>,
    end_vv: &str,
    now_iso: &str,
) -> DocumentRecord {
    if let Some(mut prev) = existing {
        if prev.document_id.is_none() {
            prev.document_id.clone_from(&container.metadata_document_id);
        }
        end_vv.clone_into(&mut prev.snapshot_end_version);
        prev.pending_base_version = Some(end_vv.to_owned());
        now_iso.clone_into(&mut prev.updated_at);
        return prev;
    }
    DocumentRecord {
        app_kind: CONTAINER_METADATA_APP_KIND.to_owned(),
        local_id: container.id.clone(),
        document_id: container.metadata_document_id.clone(),
        access_epoch: 1,
        access_state_hash: None,
        effective_access_level: container.effective_access_level.clone(),
        last_commit_lsn: None,
        pending_base_version: Some(end_vv.to_owned()),
        pull_continuation: None,
        peer_salt: new_row_salt,
        committed_version: None,
        recovery_generation: 0,
        recovery_document_id: None,
        snapshot_end_version: end_vv.to_owned(),
        restored_from_backup: false,
        sync_failure: DocumentSyncFailure::None,
        updated_at: now_iso.to_owned(),
    }
}

pub(super) fn export_updated_meta_doc(
    container: &ContainerRecord,
    doc: &LoroDoc,
    before_vv: String,
) -> Result<UpdatedMetaDoc, EditingError> {
    doc.commit();
    let mut all_updates = export_all_updates(doc)?;
    let checkpoint_b64 = encode_base64(&all_updates);
    all_updates.zeroize();
    let mut delta_updates = export_updates_since(doc, Some(&before_vv))?;
    let delta_meta = get_import_blob_metadata(&delta_updates)?;
    let has_delta_ops =
        delta_meta.partial_start_version_vector != delta_meta.partial_end_version_vector;
    let outbox_delta_b64 = encode_base64(&delta_updates);
    delta_updates.zeroize();
    let end_vv = encode_version_vector(doc);
    let fallback = container.display_name.as_deref().unwrap_or("");
    let (resolved_name, icon, _) = read_container_metadata_fields(doc, fallback);
    let display_name = if resolved_name.trim().is_empty() {
        container.display_name.clone()
    } else {
        Some(resolved_name)
    };
    Ok(UpdatedMetaDoc {
        before_vv,
        end_vv,
        checkpoint_b64,
        outbox_delta_b64,
        has_delta_ops,
        display_name,
        icon,
    })
}

pub(crate) struct MetadataEditSpec<'a> {
    pub(crate) container: &'a ContainerRecord,
    pub(crate) writer: &'a RecordWriter,
    pub(crate) claim_signer: Option<&'a crate::sync::peer_claim::PeerClaimSigner>,
    pub(crate) now_iso: &'a str,
    pub(crate) savepoint_name: &'a str,
    pub(crate) sync_projection_fields: bool,
}

struct PersistedMetaRows {
    meta_record: DocumentRecord,
    checkpoint: DocumentHistoryCheckpoint,
    outbox_row: DocumentHistoryUpdate,
    display_name: Option<String>,
    icon: Option<String>,
}

fn build_persisted_meta_rows(
    existing_doc_row: Option<DocumentRecord>,
    container: &ContainerRecord,
    new_row_salt: Option<String>,
    updated_meta: UpdatedMetaDoc,
    outbox_id: String,
    now_iso: &str,
) -> PersistedMetaRows {
    let meta_record = build_next_meta_record(
        existing_doc_row,
        container,
        new_row_salt,
        &updated_meta.end_vv,
        now_iso,
    );
    let checkpoint = DocumentHistoryCheckpoint {
        app_kind: CONTAINER_METADATA_APP_KIND.to_owned(),
        local_id: container.id.clone(),
        snapshot: updated_meta.checkpoint_b64,
        end_version_vector: updated_meta.end_vv.clone(),
        revision: now_iso.to_owned(),
        updated_at: now_iso.to_owned(),
    };
    let outbox_row = DocumentHistoryUpdate {
        id: format!("outbox:{outbox_id}"),
        app_kind: CONTAINER_METADATA_APP_KIND.to_owned(),
        local_id: container.id.clone(),
        update_data: updated_meta.outbox_delta_b64,
        created_at: now_iso.to_owned(),
        state: HistoryUpdateState::Outbox {
            update_id: outbox_id,
            partial: Some(PartialVersionRange {
                start_version_vector: updated_meta.before_vv,
                end_version_vector: updated_meta.end_vv,
            }),
            rekey_count: 0,
        },
    };
    PersistedMetaRows {
        meta_record,
        checkpoint,
        outbox_row,
        display_name: updated_meta.display_name,
        icon: updated_meta.icon,
    }
}

fn update_container_projection_row<S: StoragePort + ?Sized>(
    tx: &mut S,
    container_id: &str,
    display_name: Option<&str>,
    icon: Option<&str>,
    now_iso: &str,
) -> Result<(), RepoError> {
    let _ = tx.exec(&SqlQuery {
        sql: r#"UPDATE "containers"
                SET display_name = ?2, icon = ?3, local_updated_at = ?4
                WHERE id = ?1"#
            .to_owned(),
        bindings: vec![
            SqlValue::Text(container_id.to_owned()),
            display_name.map_or(SqlValue::Null, |s| SqlValue::Text(s.to_owned())),
            icon.map_or(SqlValue::Null, |s| SqlValue::Text(s.to_owned())),
            SqlValue::Text(now_iso.to_owned()),
        ],
    })?;
    sync_container_search_index(tx, container_id, display_name)
}

/// Applies `mutate` to `spec.container`'s encrypted `container-metadata` CRDT map
/// (`"container"`), persists checkpoint CAS + outbox delta + `documents` row,
/// updates `containers.display_name` / `icon` / `local_updated_at`, and keeps
/// `container_search_content` synchronized atomically inside a `SAVEPOINT`.
#[inline(never)]
pub(crate) fn persist_container_metadata_edit<S: StoragePort + ?Sized>(
    storage: &mut S,
    rng: &mut dyn RngPort,
    spec: &MetadataEditSpec<'_>,
    mutate: &mut dyn FnMut(&LoroMap) -> Result<bool, EditingError>,
) -> Result<bool, EditingError> {
    let container = spec.container;
    let now_iso = spec.now_iso;
    let reconstructed = reconstruct_document_from_storage(
        storage,
        CONTAINER_METADATA_APP_KIND,
        &container.id,
        spec.writer.peer_id,
    )?;
    let before_vv = encode_version_vector(&reconstructed.doc);
    let map = reconstructed.doc.get_map(CONTAINER_METADATA_MAP_KEY);
    if map.get("name").is_none()
        && let Some(ref name) = container.display_name
        && !name.trim().is_empty()
    {
        map.insert("name", name.as_str())
            .map_err(crate::crdt::EngineCrdtError::from)?;
    }
    if !mutate(&map)? {
        return Ok(false);
    }
    if let (Some(signer), Some(salt), Some(doc_id)) = (
        spec.claim_signer,
        spec.writer.peer_salt.as_deref(),
        container.metadata_document_id.as_deref(),
    ) {
        let _ = crate::sync::peer_claim::ensure_peer_claim_in_doc(
            &reconstructed.doc,
            rng,
            spec.writer.peer_id,
            doc_id,
            salt,
            signer,
            now_iso,
        )?;
    }
    let updated_meta = export_updated_meta_doc(container, &reconstructed.doc, before_vv)?;
    if !updated_meta.has_delta_ops {
        if !spec.sync_projection_fields
            || (updated_meta.display_name == container.display_name
                && updated_meta.icon == container.icon)
        {
            return Ok(false);
        }
        run_in_savepoint(storage, spec.savepoint_name, |tx| {
            update_container_projection_row(
                tx,
                &container.id,
                updated_meta.display_name.as_deref(),
                updated_meta.icon.as_deref(),
                now_iso,
            )
        })?;
        return Ok(true);
    }
    let existing_doc_row = get_document(storage, CONTAINER_METADATA_APP_KIND, &container.id)?;
    let outbox_id = random_uuid_v4(rng)?;
    let rows = build_persisted_meta_rows(
        existing_doc_row,
        container,
        spec.writer.new_row_salt.clone(),
        updated_meta,
        outbox_id,
        now_iso,
    );
    let expected_cp_rev = reconstructed
        .checkpoint
        .as_ref()
        .map(|c| c.revision.as_str());

    run_in_savepoint(storage, spec.savepoint_name, |tx| {
        let _ = upsert_document(tx, &rows.meta_record)?;
        if !save_history_checkpoint_cas(tx, &rows.checkpoint, expected_cp_rev)? {
            return Err(RepoError::InvalidInput(format!(
                "container metadata checkpoint revision conflict for '{}'",
                container.id
            )));
        }
        append_history_updates(tx, std::slice::from_ref(&rows.outbox_row))?;
        if spec.sync_projection_fields {
            update_container_projection_row(
                tx,
                &container.id,
                rows.display_name.as_deref(),
                rows.icon.as_deref(),
                now_iso,
            )?;
        } else {
            let _ = tx.exec(&SqlQuery {
                sql: r#"UPDATE "containers" SET local_updated_at = ?2 WHERE id = ?1"#.to_owned(),
                bindings: vec![
                    SqlValue::Text(container.id.clone()),
                    SqlValue::Text(now_iso.to_owned()),
                ],
            })?;
        }
        Ok(())
    })?;
    Ok(true)
}

/// Keeps `container_search_content` and FTS5 indexes synchronized with `display_name`.
pub(super) fn sync_container_search_index<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
    display_name: Option<&str>,
) -> Result<(), RepoError> {
    if let Some(name) = display_name.filter(|s| !s.trim().is_empty()) {
        let normalized = normalize_document_search_text(name, DOCUMENT_SEARCH_MAX_TITLE_CHARS);
        if !normalized.is_empty() {
            upsert_container_search_entry(storage, container_id, name, &normalized)?;
            return Ok(());
        }
    }
    let _ = delete_container_search_entry(storage, container_id)?;
    Ok(())
}

/// Refreshes `containers.display_name`, `containers.icon`, and FTS5 search index
/// from the locally persisted `container-metadata` CRDT document after a sync pass.
///
/// # Errors
/// Returns [`EditingError`] on SQLite or Loro reconstruction failure.
pub fn refresh_container_projection_from_metadata<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
    peer_id: PeerID,
    now_iso: &str,
) -> Result<bool, EditingError> {
    let Some(container) = get_container(storage, container_id)? else {
        return Ok(false);
    };
    let reconstructed = reconstruct_document_from_storage(
        storage,
        CONTAINER_METADATA_APP_KIND,
        container_id,
        peer_id,
    )?;
    if reconstructed.checkpoint.is_none() && reconstructed.tail_rows.is_empty() {
        return Ok(false);
    }
    let fallback = container.display_name.as_deref().unwrap_or("");
    let (resolved_name, icon, _) = read_container_metadata_fields(&reconstructed.doc, fallback);
    let next_name = if resolved_name.trim().is_empty() {
        container.display_name.clone()
    } else {
        Some(resolved_name)
    };
    if next_name == container.display_name && icon == container.icon {
        return Ok(false);
    }
    run_in_savepoint(storage, "refresh_container_meta_proj", |tx| {
        update_container_projection_row(
            tx,
            container_id,
            next_name.as_deref(),
            icon.as_deref(),
            now_iso,
        )
    })?;
    Ok(true)
}

/// The folder `container_id`, if this device may edit it.
pub(super) fn writable_container<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
) -> Result<ContainerRecord, EditingError> {
    let container = existing_container(storage, container_id)?;
    require_writable(&container)?;
    Ok(container)
}

fn existing_container<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
) -> Result<ContainerRecord, EditingError> {
    get_container(storage, container_id)?
        .ok_or_else(|| EditingError::ContainerNotFound(container_id.to_owned()))
}

fn require_writable(container: &ContainerRecord) -> Result<(), EditingError> {
    if can_write_effective_access_level(&container.effective_access_level) {
        Ok(())
    } else {
        Err(EditingError::ReadOnlyAccess(container.id.clone()))
    }
}

/// Makes the edit as [`persist_container_metadata_edit`] does, and returns the folder as it
/// is after that.
pub(super) fn edit_container_metadata<S: StoragePort + ?Sized>(
    storage: &mut S,
    rng: &mut dyn RngPort,
    spec: &MetadataEditSpec<'_>,
    mutate: &mut dyn FnMut(&LoroMap) -> Result<bool, EditingError>,
) -> Result<ProjectionContainerNode, EditingError> {
    let _ = persist_container_metadata_edit(storage, rng, spec, mutate)?;
    let updated = existing_container(storage, &spec.container.id)?;
    container_node_from_record(storage, &updated)
}

/// Renames a non-root container by editing its encrypted `container-metadata`
/// CRDT document, updating `containers.display_name`, refreshing FTS5 search,
/// and queuing a metadata outbox update.
///
/// # Errors
/// Returns [`EditingError`] if container is missing, root, read-only, or name is empty.
pub(super) fn rename_container_inner<S: StoragePort + ?Sized>(
    storage: &mut S,
    rng: &mut dyn RngPort,
    container_id: &str,
    name: &str,
    writer: &RecordWriter,
    claim_signer: Option<&crate::sync::peer_claim::PeerClaimSigner>,
    now_iso: &str,
) -> Result<ProjectionContainerNode, EditingError> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err(EditingError::InvalidInput(
            "container name must be non-empty".to_owned(),
        ));
    }
    let container = existing_container(storage, container_id)?;
    if container.parent_id.is_none() {
        return Err(EditingError::InvalidInput(format!(
            "cannot rename root container '{container_id}'"
        )));
    }
    require_writable(&container)?;
    let current_display = container.display_name.clone();
    let mut mutate = |map: &LoroMap| -> Result<bool, EditingError> {
        let current = match map.get("name") {
            Some(ValueOrContainer::Value(LoroValue::String(s))) => Some((*s).clone()),
            _ => None,
        };
        if current.as_deref() == Some(trimmed) && current_display.as_deref() == Some(trimmed) {
            return Ok(false);
        }
        map.insert("name", trimmed)
            .map_err(crate::crdt::EngineCrdtError::from)?;
        Ok(true)
    };
    edit_container_metadata(
        storage,
        rng,
        &MetadataEditSpec {
            container: &container,
            writer,
            claim_signer,
            now_iso,
            savepoint_name: "rename_container",
            sync_projection_fields: true,
        },
        &mut mutate,
    )
}
