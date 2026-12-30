//! Durable history reconstruction and republish planning for
//! [`crate::sync::transport::remote_reset::clear_remote_sync_state`].

use loro::LoroDoc;
use tearleads_client::ports::{RngPort, SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::typed_places::keep_places_of_all_unsent_work;
use tearleads_client::repos::unused_files::write_row_naming_file;
use tearleads_client::sync::purge_ids::{PurgeReplacementDomain, derive_purge_replacement_id};
use tearleads_core::canonical::{StringMap, StringSet};
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};

use crate::auth::derive_stable_document_id;
use crate::crdt::document_shape::list_document_attachments;
use crate::crdt::{export_all_updates, get_import_blob_metadata, import_snapshot, import_updates};
use crate::sync::SyncError;
use crate::sync::documents::document_write::random_uuid_v4;
use crate::sync::transport::remote_reset_scope::{
    CONTAINER_METADATA_APP_KIND, DOCUMENTS_APP_KIND, PurgeReplacementIdMaps, RemoteResetInput,
    RemoteResetReplacement, RemoteSyncStateSnapshot, ResetDocumentRow,
    SELF_CONTACT_DOCUMENT_ID_PREFIX, col_i64, col_text,
};

/// Prefix for local `document_history_updates.id` primary keys queued by
/// personal-organization billing-purge replacement recovery so outgoing push
/// batches tag pre-purge republishes with `recoveryRepublish: true` and keep
/// them isolated from live post-purge edits.
pub(in crate::sync) const RECOVERY_OUTBOX_ID_PREFIX: &str = "recovery:";

/// Whether a queued `document_history_updates` row represents a pre-purge
/// billing-recovery republish.
#[must_use]
pub(in crate::sync) fn is_recovery_outbox_row_id(row_id: &str) -> bool {
    row_id.starts_with(RECOVERY_OUTBOX_ID_PREFIX)
}

#[derive(Debug, Clone)]
pub(in crate::sync) struct ResetDocumentUpdate {
    pub(in crate::sync) app_kind: String,
    pub(in crate::sync) local_id: String,
    pub(in crate::sync) update_data: String,
    pub(in crate::sync) partial_start_version_vector: String,
    pub(in crate::sync) partial_end_version_vector: String,
}

#[derive(Debug, Clone)]
pub(in crate::sync) struct ResetAttachmentUpload {
    pub(in crate::sync) byte_length: i64,
    pub(in crate::sync) content_sha256: String,
    pub(in crate::sync) local_id: String,
    pub(in crate::sync) mime_type: Option<String>,
    pub(in crate::sync) name: String,
    pub(in crate::sync) slot_id: String,
    pub(in crate::sync) storage_key: String,
}

#[derive(Debug, Clone)]
pub(in crate::sync) struct ResetPlans {
    pub(in crate::sync) attachment_uploads: Vec<ResetAttachmentUpload>,
    pub(in crate::sync) document_updates: Vec<ResetDocumentUpdate>,
}

struct StoredAttachmentRow {
    local_id: String,
    slot_id: String,
    storage_key: String,
    mime_type: Option<String>,
    byte_length: i64,
}

pub(in crate::sync) fn import_history_blobs_into_doc(
    doc: &LoroDoc,
    blobs: &[String],
) -> Result<(), SyncError> {
    let mut pending_updates: Vec<Vec<u8>> = Vec::new();
    for blob_b64 in blobs {
        if blob_b64.is_empty() {
            continue;
        }
        let bytes = decode_canonical_base64(blob_b64)
            .ok_or_else(|| SyncError::crypto("stored history blob is not canonical base64"))?;
        let meta =
            get_import_blob_metadata(&bytes).map_err(|e| SyncError::Crypto(e.to_string()))?;
        if matches!(
            meta.mode,
            crate::crdt::ImportBlobMode::Snapshot | crate::crdt::ImportBlobMode::ShallowSnapshot
        ) {
            if !pending_updates.is_empty() {
                import_updates(doc, &pending_updates)
                    .map_err(|e| SyncError::Crypto(e.to_string()))?;
                pending_updates.clear();
            }
            import_snapshot(doc, &bytes).map_err(|e| SyncError::Crypto(e.to_string()))?;
        } else {
            pending_updates.push(bytes);
        }
    }
    if !pending_updates.is_empty() {
        import_updates(doc, &pending_updates).map_err(|e| SyncError::Crypto(e.to_string()))?;
    }
    Ok(())
}

pub(in crate::sync) fn load_record_history_blobs<S: StoragePort + ?Sized>(
    tx: &mut S,
    app_kind: &str,
    local_id: &str,
) -> Result<Vec<String>, SyncError> {
    // Read tail BEFORE checkpoint to match TS `loadResetHistoryRows` compaction-safe order.
    let tail = tx.exec(&SqlQuery {
        sql: r#"SELECT "update_data" FROM "document_history_updates"
                WHERE "app_kind" = ?1 AND "local_id" = ?2 AND "origin" <> 'outbox'
                ORDER BY rowid"#
            .to_owned(),
        bindings: vec![
            SqlValue::Text(app_kind.to_owned()),
            SqlValue::Text(local_id.to_owned()),
        ],
    })?;
    let ckpt = tx.exec(&SqlQuery {
        sql: r#"SELECT "snapshot" FROM "document_history_checkpoints"
                WHERE "app_kind" = ?1 AND "local_id" = ?2 LIMIT 1"#
            .to_owned(),
        bindings: vec![
            SqlValue::Text(app_kind.to_owned()),
            SqlValue::Text(local_id.to_owned()),
        ],
    })?;
    let mut blobs = Vec::with_capacity(tail.rows.len() + 1);
    if let Some(snap) = ckpt
        .rows
        .first()
        .and_then(|r| col_text(r, "snapshot"))
        .filter(|s| !s.is_empty())
    {
        blobs.push(snap);
    }
    for row in &tail.rows {
        if let Some(upd) = col_text(row, "update_data").filter(|s| !s.is_empty()) {
            blobs.push(upd);
        }
    }
    Ok(blobs)
}

fn load_attachment_rows_for_locals<S: StoragePort + ?Sized>(
    tx: &mut S,
    doc_local_ids: &StringSet,
) -> Result<Vec<StoredAttachmentRow>, SyncError> {
    if doc_local_ids.is_empty() {
        return Ok(Vec::new());
    }
    let mut by_key: StringMap<StringMap<StoredAttachmentRow>> = StringMap::new();
    for sql in [
        r#"SELECT "local_id", "slot_id", "storage_key", "mime_type", "byte_length" FROM "document_attachment_blob_projection""#,
        r#"SELECT "local_id", "slot_id", "storage_key", "mime_type", "byte_length" FROM "document_pending_attachments""#,
    ] {
        let res = tx.exec(&SqlQuery {
            sql: sql.to_owned(),
            bindings: Vec::new(),
        })?;
        for row in &res.rows {
            let (Some(local_id), Some(slot_id), Some(storage_key)) = (
                col_text(row, "local_id"),
                col_text(row, "slot_id"),
                col_text(row, "storage_key"),
            ) else {
                continue;
            };
            // A restored row of a removed attachment may name no file.
            if !doc_local_ids.contains(&local_id) || storage_key.is_empty() {
                continue;
            }
            let mime_type = col_text(row, "mime_type");
            let byte_length = col_i64(row, "byte_length").unwrap_or(0);
            if let Some(slots) = by_key.get_or_insert_default(&local_id) {
                let _ = slots.insert(
                    slot_id.clone(),
                    StoredAttachmentRow {
                        local_id,
                        slot_id,
                        storage_key,
                        mime_type,
                        byte_length,
                    },
                );
            }
        }
    }
    let mut out = Vec::new();
    for slots in by_key.into_values_vec() {
        out.extend(slots.into_values_vec());
    }
    Ok(out)
}

pub(in crate::sync) fn build_reset_plans<S: StoragePort + ?Sized>(
    tx: &mut S,
    document_rows: &[ResetDocumentRow],
) -> Result<ResetPlans, SyncError> {
    let mut seen_scopes: StringMap<StringSet> = StringMap::new();
    let mut doc_local_ids = StringSet::new();
    let mut document_updates = Vec::new();
    let mut live_attachments_by_local: StringMap<
        StringMap<crate::crdt::document_shape::DocumentAttachment>,
    > = StringMap::new();

    for row in document_rows {
        if !seen_scopes
            .get_or_insert_default(&row.app_kind)
            .is_some_and(|ids| ids.insert_str(&row.local_id))
        {
            continue;
        }
        if row.app_kind == DOCUMENTS_APP_KIND {
            let _ = doc_local_ids.insert(row.local_id.clone());
        }
        let blobs = load_record_history_blobs(tx, &row.app_kind, &row.local_id)?;
        if blobs.is_empty() {
            continue;
        }
        let doc = LoroDoc::new();
        import_history_blobs_into_doc(&doc, &blobs)?;
        let exported = export_all_updates(&doc).map_err(|e| SyncError::Crypto(e.to_string()))?;
        if !exported.is_empty() {
            let meta = get_import_blob_metadata(&exported)
                .map_err(|e| SyncError::Crypto(e.to_string()))?;
            if meta.partial_start_version_vector != meta.partial_end_version_vector {
                document_updates.push(ResetDocumentUpdate {
                    app_kind: row.app_kind.clone(),
                    local_id: row.local_id.clone(),
                    update_data: encode_canonical_base64(&exported),
                    partial_start_version_vector: meta.partial_start_version_vector,
                    partial_end_version_vector: meta.partial_end_version_vector,
                });
            }
        }
        if row.app_kind == DOCUMENTS_APP_KIND {
            let mut slot_map = StringMap::new();
            for att in list_document_attachments(&doc) {
                let _ = slot_map.insert(att.slot_id.clone(), att);
            }
            let _ = live_attachments_by_local.insert(row.local_id.clone(), slot_map);
        }
    }

    let attachment_rows = load_attachment_rows_for_locals(tx, &doc_local_ids)?;
    let mut attachment_uploads = Vec::new();
    for att in attachment_rows {
        let Some(intent) = live_attachments_by_local
            .get(&att.local_id)
            .and_then(|m| m.get(&att.slot_id))
        else {
            continue;
        };
        attachment_uploads.push(ResetAttachmentUpload {
            byte_length: att.byte_length,
            content_sha256: intent.content_sha256.clone(),
            local_id: att.local_id,
            mime_type: att.mime_type,
            name: intent.name.clone(),
            slot_id: att.slot_id,
            storage_key: att.storage_key,
        });
    }

    Ok(ResetPlans {
        attachment_uploads,
        document_updates,
    })
}

pub(in crate::sync) fn build_purge_replacement_id_maps(
    container_ids: &[String],
    document_rows: &[ResetDocumentRow],
    replacement: &RemoteResetReplacement,
) -> Result<PurgeReplacementIdMaps, SyncError> {
    let mut mapped_containers = StringMap::new();
    for cid in container_ids {
        let derived = derive_purge_replacement_id(
            PurgeReplacementDomain::Container,
            &replacement.organization_id,
            cid,
            &*replacement.id_derivation_secret,
        )
        .map_err(|e| SyncError::Crypto(e.to_string()))?;
        let _ = mapped_containers.insert(cid.clone(), derived);
    }
    let mut document_recovery_ids = StringMap::new();
    let mut document_local_id_remaps = StringMap::new();
    for row in document_rows {
        if row.app_kind != DOCUMENTS_APP_KIND {
            continue;
        }
        let is_self_contact = row.local_id.starts_with(SELF_CONTACT_DOCUMENT_ID_PREFIX);
        let prev_id = row
            .document_id
            .clone()
            .or_else(|| row.recovery_document_id.clone())
            .or_else(|| is_self_contact.then(|| derive_stable_document_id(&row.local_id)));
        let Some(previous_id) = prev_id else {
            continue;
        };
        let derived = derive_purge_replacement_id(
            PurgeReplacementDomain::Document,
            &replacement.organization_id,
            &previous_id,
            &*replacement.id_derivation_secret,
        )
        .map_err(|e| SyncError::Crypto(e.to_string()))?;
        let _ = document_recovery_ids.insert(row.local_id.clone(), derived.clone());
        if is_self_contact {
            let _ = document_local_id_remaps.insert(row.local_id.clone(), derived);
        }
    }
    Ok(PurgeReplacementIdMaps {
        container_ids: mapped_containers,
        document_local_id_remaps,
        document_recovery_ids,
    })
}

#[allow(clippy::too_many_arguments)]
pub(in crate::sync) fn queue_republish_work<S, R>(
    tx: &mut S,
    rng: &mut R,
    input: &RemoteResetInput,
    snapshot: &RemoteSyncStateSnapshot,
    plans: &ResetPlans,
    replacement_ids: Option<&PurgeReplacementIdMaps>,
    existing_container_ids: Option<&StringSet>,
    effective_doc_targets: Option<&StringMap<String>>,
    now_iso: &str,
) -> Result<usize, SyncError>
where
    S: StoragePort + ?Sized,
    R: RngPort + ?Sized,
{
    queue_document_content(
        tx,
        rng,
        plans,
        replacement_ids,
        effective_doc_targets,
        now_iso,
    )?;
    let queued = queue_container_create_intents(
        tx,
        rng,
        input,
        snapshot,
        replacement_ids,
        existing_container_ids,
        now_iso,
    )?;
    keep_places_of_all_unsent_work(tx)?;
    Ok(queued)
}

/// Queues the planned text and attachments of each document.
pub(in crate::sync) fn queue_document_content<S, R>(
    tx: &mut S,
    rng: &mut R,
    plans: &ResetPlans,
    replacement_ids: Option<&PurgeReplacementIdMaps>,
    effective_doc_targets: Option<&StringMap<String>>,
    now_iso: &str,
) -> Result<(), SyncError>
where
    S: StoragePort + ?Sized,
    R: RngPort + ?Sized,
{
    for upd in &plans.document_updates {
        let target_local_id = if upd.app_kind == CONTAINER_METADATA_APP_KIND {
            replacement_ids
                .and_then(|m| m.container_ids.get(&upd.local_id))
                .map_or(upd.local_id.as_str(), String::as_str)
        } else if upd.app_kind == DOCUMENTS_APP_KIND {
            effective_doc_targets
                .and_then(|m| m.get(&upd.local_id))
                .map_or(upd.local_id.as_str(), String::as_str)
        } else {
            upd.local_id.as_str()
        };
        let raw_row_id = random_uuid_v4(rng)?;
        let row_id = if replacement_ids.is_some() {
            format!("{RECOVERY_OUTBOX_ID_PREFIX}{raw_row_id}")
        } else {
            raw_row_id
        };
        let update_id = random_uuid_v4(rng)?;
        tx.exec(&SqlQuery {
            sql: r#"INSERT INTO "document_history_updates"
                    ("id", "app_kind", "local_id", "update_data", "origin", "created_at",
                     "update_id", "partial_start_version_vector", "partial_end_version_vector", "rekey_count")
                    VALUES (?1, ?2, ?3, ?4, 'outbox', ?5, ?6, ?7, ?8, 0)"#
                .to_owned(),
            bindings: vec![
                SqlValue::Text(row_id),
                SqlValue::Text(upd.app_kind.clone()),
                SqlValue::Text(target_local_id.to_owned()),
                SqlValue::Text(upd.update_data.clone()),
                SqlValue::Text(now_iso.to_owned()),
                SqlValue::Text(update_id),
                SqlValue::Text(upd.partial_start_version_vector.clone()),
                SqlValue::Text(upd.partial_end_version_vector.clone()),
            ],
        })?;
    }

    for att in &plans.attachment_uploads {
        let target_local_id = effective_doc_targets
            .and_then(|m| m.get(&att.local_id))
            .map_or(att.local_id.as_str(), String::as_str);
        write_row_naming_file(
            tx,
            &att.storage_key,
            r#"INSERT OR IGNORE INTO "document_pending_attachments"
               ("local_id", "slot_id", "name", "mime_type", "storage_key",
                "byte_length", "content_sha256", "created_at")
               VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)"#,
            vec![
                SqlValue::Text(target_local_id.to_owned()),
                SqlValue::Text(att.slot_id.clone()),
                SqlValue::Text(att.name.clone()),
                att.mime_type
                    .as_ref()
                    .map_or(SqlValue::Null, |m| SqlValue::Text(m.clone())),
                SqlValue::Text(att.storage_key.clone()),
                SqlValue::Integer(att.byte_length),
                SqlValue::Text(att.content_sha256.clone()),
                SqlValue::Text(now_iso.to_owned()),
            ],
        )?;
        tx.exec(&SqlQuery {
            sql: r#"DELETE FROM "document_attachment_blob_projection"
                    WHERE "local_id" = ?1 AND "slot_id" = ?2"#
                .to_owned(),
            bindings: vec![
                SqlValue::Text(target_local_id.to_owned()),
                SqlValue::Text(att.slot_id.clone()),
            ],
        })?;
    }
    Ok(())
}

fn queue_container_create_intents<S, R>(
    tx: &mut S,
    rng: &mut R,
    input: &RemoteResetInput,
    snapshot: &RemoteSyncStateSnapshot,
    replacement_ids: Option<&PurgeReplacementIdMaps>,
    existing_container_ids: Option<&StringSet>,
    now_iso: &str,
) -> Result<usize, SyncError>
where
    S: StoragePort + ?Sized,
    R: RngPort + ?Sized,
{
    let mut queued_creates = 0_usize;
    for row in &snapshot.container_rows {
        let id = replacement_ids
            .and_then(|m| m.container_ids.get(&row.id))
            .map_or(row.id.as_str(), String::as_str);
        if existing_container_ids.is_some_and(|set| set.contains(id)) {
            continue;
        }
        let parent_id = match row.parent_id.as_deref() {
            None => input
                .replacement
                .as_ref()
                .map(|r| r.root_container_id.as_str()),
            Some(pid) => Some(
                replacement_ids
                    .and_then(|m| m.container_ids.get(pid))
                    .map_or(pid, String::as_str),
            ),
        };
        let Some(target_parent_id) = parent_id else {
            continue;
        };
        let intent_id = random_uuid_v4(rng)?;
        tx.exec(&SqlQuery {
            sql: r#"INSERT INTO "local_intents"
                    ("id", "lane", "intent_type", "subject_id", "target_container_id",
                     "sync_status", "created_at", "updated_at")
                    VALUES (?1, 'container.create', 'container.create', ?2, ?3, 'pending', ?4, ?5)"#
                .to_owned(),
            bindings: vec![
                SqlValue::Text(intent_id),
                SqlValue::Text(id.to_owned()),
                SqlValue::Text(target_parent_id.to_owned()),
                SqlValue::Text(now_iso.to_owned()),
                SqlValue::Text(now_iso.to_owned()),
            ],
        })?;
        queued_creates += 1;
    }
    Ok(queued_creates)
}
