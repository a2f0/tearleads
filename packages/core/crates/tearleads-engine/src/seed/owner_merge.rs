//! Content-addressed owner self-contact row & attachment merge helpers
//! backed by synced Loro `content` markers (`seededOwnerRows`,
//! `seededOwnerSlots`) so user edits, deletions, and fixture reorderings
//! survive across `seed_tag` updates and across devices (including `--ephemeral`).

use loro::{LoroDoc, LoroValue, ValueOrContainer};
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::attachments::AttachmentBlobProjectionRecord;
use tearleads_client::repos::documents::{DocumentRecord, get_document, upsert_document};
use tearleads_client::repos::history::{DocumentHistoryCheckpoint, save_history_checkpoint_cas};
use tearleads_client::repos::{RepoError, run_in_savepoint};
use tearleads_core::canonical::{StringMap, StringSet};

use crate::blobs::BlobStorePort;
use crate::sync::attachments::seed_file_key;

use crate::crdt::document_shape::{
    DOCUMENT_CONTENT_MAP_KEY, DocumentAttachment, DocumentRow, DocumentRowAttribution,
    add_document_attachments, list_document_attachments, list_document_rows,
    read_raw_structured_fields, upsert_document_row, write_seed_tag, write_structured_fields,
};
use crate::crdt::{
    EngineCrdtError, encode_base64, encode_version_vector, export_full_history_snapshot,
};
use crate::materializer::{DocumentMaterializationInput, materialize_document_projections};

use super::SeedError;
use super::deterministic::{CONTINUITY_NAMESPACE, derive_seed_uuid, seed_digest_str};
use super::documents::{AVATAR_PHOTO_FIELD, PreparedAttachment, SeedDocument};
use super::ordered_json::{OrderedFields, OrderedJson};

/// Loro `content` map key storing the sorted JSON array of owner contact field
/// names previously seeded onto this self-contact.
pub(crate) const OWNER_SEEDED_FIELDS_KEY: &str = "seededOwnerFields";

/// Loro `content` map key storing the sorted JSON array of content-derived
/// owner contact row IDs previously seeded onto this self-contact.
pub(crate) const OWNER_SEEDED_ROWS_KEY: &str = "seededOwnerRows";

/// Loro `content` map key storing the sorted JSON array of attachment slot IDs
/// previously seeded onto this self-contact.
pub(crate) const OWNER_SEEDED_SLOTS_KEY: &str = "seededOwnerSlots";

/// Derives a deterministic content-addressed row UUID for a Continuity owner
/// contact row so inserting or reordering fixture rows never collides with or
/// overwrites an existing row ID.
///
/// # Errors
/// Returns [`SeedError`] if deterministic UUID derivation fails.
pub(super) fn owner_seed_row_id(
    signing_private_key: &[u8],
    local_id: &str,
    row: &OrderedFields,
) -> Result<String, SeedError> {
    let entries: Vec<(String, OrderedJson)> = row
        .to_string_map()
        .into_iter()
        .map(|(k, v)| (k, OrderedJson::String(v)))
        .collect();
    let digest = seed_digest_str(&OrderedJson::Object(entries).to_json_string());
    derive_seed_uuid(
        signing_private_key,
        CONTINUITY_NAMESPACE,
        &format!("{local_id}/owner-row/{digest}"),
    )
}

/// Reads a synced JSON-encoded string set from the Loro `content` map.
pub(crate) fn read_owner_seeded_set(doc: &LoroDoc, key: &str) -> StringSet {
    let content = doc.get_map(DOCUMENT_CONTENT_MAP_KEY);
    let Some(ValueOrContainer::Value(LoroValue::String(raw))) = content.get(key) else {
        return StringSet::new();
    };
    serde_json::from_str::<Vec<String>>(raw.as_str())
        .map(StringSet::from_iter)
        .unwrap_or_default()
}

/// Writes a sorted JSON-encoded string set into the Loro `content` map.
pub(crate) fn write_owner_seeded_set(
    doc: &LoroDoc,
    key: &str,
    values: &StringSet,
) -> Result<(), SeedError> {
    if values.is_empty() {
        return Ok(());
    }
    let items: Vec<&str> = values.iter().map(String::as_str).collect();
    let encoded = serde_json::to_string(&items)
        .map_err(|err| SeedError::InvalidSpec(format!("encode {key}: {err}")))?;
    doc.get_map(DOCUMENT_CONTENT_MAP_KEY)
        .insert(key, encoded.as_str())
        .map_err(EngineCrdtError::from)?;
    Ok(())
}

/// Records the initial seeded field keys, row IDs, and attachment slots on a
/// freshly built owner self-contact Loro document so future merges across any
/// device respect subsequent user edits, clears, or removals.
pub(super) fn record_initial_owner_seeded_markers(
    doc: &LoroDoc,
    field_keys: &[String],
    row_ids: &[String],
    slot_ids: &[String],
) -> Result<(), SeedError> {
    let fields = StringSet::from_iter(field_keys.iter().cloned());
    let rows = StringSet::from_iter(row_ids.iter().cloned());
    let slots = StringSet::from_iter(slot_ids.iter().cloned());
    write_owner_seeded_set(doc, OWNER_SEEDED_FIELDS_KEY, &fields)?;
    write_owner_seeded_set(doc, OWNER_SEEDED_ROWS_KEY, &rows)?;
    write_owner_seeded_set(doc, OWNER_SEEDED_SLOTS_KEY, &slots)?;
    Ok(())
}

/// Content-addressed owner self-contact entries to merge into a Loro document.
pub(crate) struct OwnerSeedMergeEntries<'a> {
    pub(crate) atts: &'a [DocumentAttachment],
    pub(crate) fields: &'a StringMap<String>,
    pub(crate) rows: &'a [DocumentRow],
    pub(crate) skipped_slots: &'a StringSet,
}

/// Shared content-addressed owner merge engine used by both
/// [`apply_owner_merge_to_loro_doc`] (seeding) and cross-version `409`
/// reconciliation (`merge_owner_seed_version_onto`).
#[inline(never)]
pub(crate) fn merge_owner_seeded_entries(
    doc: &LoroDoc,
    entries: &OwnerSeedMergeEntries<'_>,
    seed_tag: &str,
    commit_only_if_changed: bool,
) -> Result<(), SeedError> {
    let mut seeded_slots = read_owner_seeded_set(doc, OWNER_SEEDED_SLOTS_KEY);
    let mut live_slots: StringSet = list_document_attachments(doc)
        .into_iter()
        .map(|a| a.slot_id)
        .collect();
    let mut missing_atts = Vec::new();
    for att in entries.atts {
        let slot = att.slot_id.as_str();
        if seeded_slots.contains(slot)
            || live_slots.contains(slot)
            || entries.skipped_slots.contains(slot)
        {
            seeded_slots.insert(slot.to_owned());
            continue;
        }
        missing_atts.push(att.clone());
        live_slots.insert(slot.to_owned());
        seeded_slots.insert(slot.to_owned());
    }
    let mut changed = !missing_atts.is_empty();
    if !missing_atts.is_empty() {
        add_document_attachments(doc, &missing_atts)?;
    }

    let mut seeded_fields = read_owner_seeded_set(doc, OWNER_SEEDED_FIELDS_KEY);
    if !entries.fields.is_empty() {
        let existing_fields = read_raw_structured_fields(doc);
        let mut patch = StringMap::new();
        for (k, v) in entries.fields {
            if k != "isSelf" && seeded_fields.contains(k.as_str()) {
                continue;
            }
            if k == AVATAR_PHOTO_FIELD && !live_slots.contains(v.as_str()) {
                seeded_fields.insert(k.clone());
                continue;
            }
            let current = match existing_fields.get(k.as_str()) {
                Some(tearleads_client::projectors::RawFieldValue::String(s)) => s.trim(),
                _ => "",
            };
            let should_fill =
                k == "isSelf" || current.is_empty() || (k == "firstName" && current == "You");
            if should_fill && current != v {
                patch.insert(k.clone(), Some(v.clone()));
            }
            seeded_fields.insert(k.clone());
        }
        if !patch.is_empty() {
            write_structured_fields(doc, &patch)?;
            changed = true;
        }
    }

    let mut seeded_rows = read_owner_seeded_set(doc, OWNER_SEEDED_ROWS_KEY);
    if !entries.rows.is_empty() {
        let existing_rows = list_document_rows(doc);
        let mut existing_ids: StringSet = existing_rows.iter().map(|r| r.id.clone()).collect();
        for row in entries.rows {
            if seeded_rows.contains(row.id.as_str()) {
                continue;
            }
            if existing_ids.contains(row.id.as_str())
                || existing_rows.iter().any(|r| r.fields == row.fields)
            {
                seeded_rows.insert(row.id.clone());
                continue;
            }
            let attr = DocumentRowAttribution {
                user_id: row.updated_by.clone(),
                at: row.updated_at.clone(),
            };
            upsert_document_row(doc, &row.id, &row.fields, &attr)?;
            existing_ids.insert(row.id.clone());
            seeded_rows.insert(row.id.clone());
            changed = true;
        }
    }

    if !commit_only_if_changed || changed {
        write_owner_seeded_set(doc, OWNER_SEEDED_FIELDS_KEY, &seeded_fields)?;
        write_owner_seeded_set(doc, OWNER_SEEDED_ROWS_KEY, &seeded_rows)?;
        write_owner_seeded_set(doc, OWNER_SEEDED_SLOTS_KEY, &seeded_slots)?;
        write_seed_tag(doc, seed_tag)?;
        if commit_only_if_changed {
            doc.commit();
        }
    }
    Ok(())
}

/// Authoring credentials and timestamp for merging `spec.owner` rows.
pub(super) struct OwnerMergeAuthor<'a> {
    pub(super) local_id: &'a str,
    pub(super) signing_private_key: &'a [u8],
    pub(super) writer_user_id: &'a str,
    pub(super) timestamp_iso: &'a str,
}

/// Merges `spec.owner` attachments, fields, rows, and `seedTag` into `doc` in
/// place without clobbering user edits, cleared fields, deleted rows, or
/// removed photos (backed by synced `seededOwnerFields`, `seededOwnerRows`,
/// and `seededOwnerSlots` sets).
pub(super) fn apply_owner_merge_to_loro_doc(
    doc: &LoroDoc,
    doc_with_avatar: &SeedDocument,
    prepared: &[PreparedAttachment],
    skipped_slots: &StringSet,
    seed_tag: &str,
    author: &OwnerMergeAuthor<'_>,
) -> Result<(), SeedError> {
    let incoming_atts: Vec<DocumentAttachment> =
        prepared.iter().map(|p| p.intent.clone()).collect();
    let incoming_fields = doc_with_avatar
        .fields
        .as_ref()
        .map(OrderedFields::to_string_map)
        .unwrap_or_default();
    let mut incoming_rows = Vec::new();
    if let Some(ref rows) = doc_with_avatar.rows {
        for row in rows {
            let row_id = owner_seed_row_id(author.signing_private_key, author.local_id, row)?;
            incoming_rows.push(DocumentRow {
                id: row_id,
                fields: row.to_string_map(),
                created_by: author.writer_user_id.to_owned(),
                created_at: author.timestamp_iso.to_owned(),
                updated_by: author.writer_user_id.to_owned(),
                updated_at: author.timestamp_iso.to_owned(),
                updated_by_peer: None,
                created_by_peer: None,
                field_editors: StringMap::new(),
            });
        }
    }
    merge_owner_seeded_entries(
        doc,
        &OwnerSeedMergeEntries {
            atts: &incoming_atts,
            fields: &incoming_fields,
            rows: &incoming_rows,
            skipped_slots,
        },
        seed_tag,
        false,
    )
}

/// Placement and revision metadata for persisting a merged owner self-contact.
pub(super) struct OwnerOnlinePersistMeta<'a> {
    pub(super) contacts_container_id: &'a str,
    pub(super) organization_id: &'a str,
    pub(super) expected_rev: Option<&'a str>,
    pub(super) manifest_hash: Option<&'a str>,
}

/// Persists checkpoint, document row metadata, and materialized projections
/// for an online-merged or remote-pulled owner self-contact.
pub(super) fn persist_owner_merge_online<S: StoragePort + ?Sized>(
    storage: &mut S,
    existing: &DocumentRecord,
    local_id: &str,
    document_id: &str,
    doc: &LoroDoc,
    meta: &OwnerOnlinePersistMeta<'_>,
    timestamp_iso: &str,
) -> Result<(), SeedError> {
    let snapshot_b64 = encode_base64(&export_full_history_snapshot(doc)?);
    let end_vv = encode_version_vector(doc);
    let next_rev = meta.expected_rev.map_or_else(
        || "seed-owner-merge".to_owned(),
        |p| format!("{p}+owner-seed"),
    );
    run_in_savepoint(storage, "seed_persist_owner_merge_online", |tx| {
        if !save_history_checkpoint_cas(
            tx,
            &DocumentHistoryCheckpoint {
                app_kind: "documents".to_owned(),
                local_id: local_id.to_owned(),
                snapshot: snapshot_b64.clone(),
                end_version_vector: end_vv.clone(),
                revision: next_rev.clone(),
                updated_at: timestamp_iso.to_owned(),
            },
            meta.expected_rev,
        )? {
            return Err(RepoError::Conflict(format!(
                "checkpoint CAS conflict persisting merged owner self-contact {local_id}"
            )));
        }
        // Re-read inside the savepoint to keep `committed_version`/`last_commit_lsn`.
        let mut next_row =
            get_document(tx, "documents", local_id)?.unwrap_or_else(|| existing.clone());
        next_row.snapshot_end_version.clone_from(&end_vv);
        next_row.pending_base_version = Some(end_vv.clone());
        next_row.access_state_hash = meta
            .manifest_hash
            .map(str::to_owned)
            .or(next_row.access_state_hash);
        timestamp_iso.clone_into(&mut next_row.updated_at);
        upsert_document(tx, &next_row)?;
        let _ = materialize_document_projections(
            tx,
            doc,
            &DocumentMaterializationInput {
                local_id,
                document_id: Some(document_id),
                container_id: Some(meta.contacts_container_id),
                organization_id: Some(meta.organization_id),
                icon: None,
                updated_at: timestamp_iso,
            },
        )?;
        Ok(())
    })?;
    Ok(())
}

pub(super) type OwnerBlobWriteResult<'a> = (
    Vec<(AttachmentBlobProjectionRecord, &'a PreparedAttachment)>,
    Vec<String>,
);

/// Queue local blob uploads only for slots newly added by this merge or for
/// unsynced contacts (`document_id: None`); synced pre-existing slots on a
/// second device are left for normal attachment hydration.
pub(super) fn eligible_owner_blob_slots(
    is_unsynced: bool,
    slots_before: &StringSet,
    slots_after: StringSet,
) -> StringSet {
    if is_unsynced {
        slots_after
    } else {
        slots_after
            .into_iter()
            .filter(|slot| !slots_before.contains(slot.as_str()))
            .collect()
    }
}

pub(super) fn write_missing_owner_blobs<'a, B>(
    blob_store: &mut B,
    local_id: &str,
    prepared: &'a [PreparedAttachment],
    held_slots: &StringSet,
    eligible_slots: &StringSet,
    timestamp_iso: &str,
) -> Result<OwnerBlobWriteResult<'a>, SeedError>
where
    B: BlobStorePort + ?Sized,
{
    let mut records = Vec::new();
    let mut newly_written_keys: Vec<String> = Vec::new();
    for att in prepared {
        let slot = att.intent.slot_id.as_str();
        if held_slots.contains(slot) || !eligible_slots.contains(slot) {
            continue;
        }
        let storage_key = seed_file_key(&att.intent.content_sha256);
        let existed = blob_store.open_byte_source(&storage_key)?.is_some();
        if let Err(err) = blob_store.write_blob(&storage_key, &att.bytes) {
            for key in newly_written_keys.iter().rev() {
                let _ = blob_store.delete_blob(key);
            }
            return Err(SeedError::Blob(err));
        }
        if !existed {
            newly_written_keys.push(storage_key.clone());
        }
        records.push((
            AttachmentBlobProjectionRecord {
                local_id: local_id.to_owned(),
                slot_id: att.intent.slot_id.clone(),
                blob_id: None,
                storage_key,
                mime_type: att.intent.mime_type.clone(),
                byte_length: i64::try_from(att.intent.byte_length).unwrap_or(i64::MAX),
                content_sha256: att.intent.content_sha256.clone(),
                updated_at: timestamp_iso.to_owned(),
                detached_at: None,
            },
            att,
        ));
    }
    Ok((records, newly_written_keys))
}
