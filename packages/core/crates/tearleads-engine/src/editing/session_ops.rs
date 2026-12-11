//! Fine-grained CRDT mutation operators over [`loro::LoroDoc`] for all 26
//! Tearleads document kinds (incremental text splices, single/batch field
//! updates, row upsert/replace/delete/reorder, attachment add/replace/remove,
//! and icon updates).

use std::collections::{BTreeMap, BTreeSet};

use loro::{Container, LoroDoc, LoroList, LoroMap, LoroValue, ValueOrContainer};

use crate::crdt::document_shape::{
    DOCUMENT_CONTENT_MAP_KEY, DOCUMENT_ROWS_LIST_KEY, DOCUMENT_TEXT_KEY, DocumentAttachment,
    DocumentRow, DocumentRowAttribution, add_document_attachments, delete_document_row,
    list_document_attachments, list_document_rows, remove_document_attachments, set_document_text,
    upsert_document_row, write_structured_fields,
};

use super::error::EditingError;
use super::session_types::{DocumentSessionEdit, TextSpliceEncoding, write_stored_document_icon};

const ATTACHMENT_KEY_PREFIX: &str = "attachment:";
const ROW_META_PREFIX: &str = "@";
const ROW_ID_KEY: &str = "@id";
const ROW_CREATED_BY_KEY: &str = "@createdBy";
const ROW_CREATED_AT_KEY: &str = "@createdAt";
const ROW_UPDATED_BY_KEY: &str = "@updatedBy";
const ROW_UPDATED_AT_KEY: &str = "@updatedAt";

/// Result of applying a [`DocumentSessionEdit`] to an in-memory [`LoroDoc`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(crate) struct AppliedEditOutcome {
    /// Whether the edit mutated any CRDT container.
    pub mutated: bool,
    /// Whether the edit requested lifting an active `defer_initial_update` hold.
    pub settle_deferred: bool,
}

fn find_row_map(list: &LoroList, row_id: &str) -> Option<LoroMap> {
    for idx in 0..list.len() {
        if let Some(ValueOrContainer::Container(Container::Map(map))) = list.get(idx)
            && matches!(
                map.get(ROW_ID_KEY),
                Some(ValueOrContainer::Value(LoroValue::String(ref id))) if id.as_str() == row_id
            )
        {
            return Some(map);
        }
    }
    None
}

fn replace_row_fields(
    doc: &LoroDoc,
    row_id: &str,
    fields: &BTreeMap<String, String>,
    attribution: &DocumentRowAttribution,
) -> Result<bool, EditingError> {
    let list = doc.get_list(DOCUMENT_ROWS_LIST_KEY);
    let Some(row_map) = find_row_map(&list, row_id) else {
        upsert_document_row(doc, row_id, fields, attribution)?;
        return Ok(true);
    };
    let mut existing_keys = Vec::new();
    row_map.for_each(|key, _| {
        if !key.starts_with(ROW_META_PREFIX) {
            existing_keys.push(key.to_owned());
        }
    });
    let mut changed = false;
    for key in &existing_keys {
        if !fields.contains_key(key) {
            row_map
                .delete(key)
                .map_err(crate::crdt::EngineCrdtError::from)?;
            changed = true;
        }
    }
    for (key, value) in fields {
        if key.starts_with(ROW_META_PREFIX) {
            continue;
        }
        let same = matches!(
            row_map.get(key),
            Some(ValueOrContainer::Value(LoroValue::String(ref cur))) if cur.as_str() == value.as_str()
        );
        if !same {
            row_map
                .insert(key, value.as_str())
                .map_err(crate::crdt::EngineCrdtError::from)?;
            changed = true;
        }
    }
    if changed {
        row_map
            .insert(ROW_UPDATED_BY_KEY, attribution.user_id.as_str())
            .map_err(crate::crdt::EngineCrdtError::from)?;
        row_map
            .insert(ROW_UPDATED_AT_KEY, attribution.at.as_str())
            .map_err(crate::crdt::EngineCrdtError::from)?;
        doc.commit();
    }
    Ok(changed)
}

/// Reorders `doc.get_list("rows")` according to `ordered_row_ids`, keeping any
/// unmentioned rows in their existing relative trailing order so no row data is
/// dropped. Returns `true` if the row order changed.
///
/// # Errors
/// Returns [`EditingError::Crdt`] if Loro list/map mutations fail.
pub fn reorder_document_rows(
    doc: &LoroDoc,
    ordered_row_ids: &[String],
) -> Result<bool, EditingError> {
    let current = list_document_rows(doc);
    if current.len() <= 1 || ordered_row_ids.is_empty() {
        return Ok(false);
    }
    let mut by_id: BTreeMap<&str, &DocumentRow> = BTreeMap::new();
    for row in &current {
        by_id.insert(row.id.as_str(), row);
    }

    let mut reordered: Vec<&DocumentRow> = Vec::with_capacity(current.len());
    let mut placed: BTreeSet<&str> = BTreeSet::new();
    for id in ordered_row_ids {
        if let Some(&row) = by_id.get(id.as_str())
            && placed.insert(row.id.as_str())
        {
            reordered.push(row);
        }
    }
    for row in &current {
        if placed.insert(row.id.as_str()) {
            reordered.push(row);
        }
    }

    let already_ordered = current
        .iter()
        .zip(reordered.iter())
        .all(|(lhs, rhs)| lhs.id == rhs.id);
    if already_ordered {
        return Ok(false);
    }

    let cloned_rows: Vec<DocumentRow> = reordered.into_iter().cloned().collect();
    let list = doc.get_list(DOCUMENT_ROWS_LIST_KEY);
    list.clear().map_err(crate::crdt::EngineCrdtError::from)?;
    for row in &cloned_rows {
        let map = list
            .push_container(LoroMap::new())
            .map_err(crate::crdt::EngineCrdtError::from)?;
        map.insert(ROW_ID_KEY, row.id.as_str())
            .map_err(crate::crdt::EngineCrdtError::from)?;
        map.insert(ROW_CREATED_BY_KEY, row.created_by.as_str())
            .map_err(crate::crdt::EngineCrdtError::from)?;
        map.insert(ROW_CREATED_AT_KEY, row.created_at.as_str())
            .map_err(crate::crdt::EngineCrdtError::from)?;
        map.insert(ROW_UPDATED_BY_KEY, row.updated_by.as_str())
            .map_err(crate::crdt::EngineCrdtError::from)?;
        map.insert(ROW_UPDATED_AT_KEY, row.updated_at.as_str())
            .map_err(crate::crdt::EngineCrdtError::from)?;
        for (key, val) in &row.fields {
            if !key.starts_with(ROW_META_PREFIX) {
                map.insert(key, val.as_str())
                    .map_err(crate::crdt::EngineCrdtError::from)?;
            }
        }
    }
    doc.commit();
    Ok(true)
}

/// Replaces an existing attachment slot's metadata in place while preserving
/// its `order`, or inserts a new slot with the next monotonic `order`.
///
/// # Errors
/// Returns [`EditingError::Crdt`] or [`EditingError::InvalidInput`].
pub fn replace_document_attachment(
    doc: &LoroDoc,
    attachment: &DocumentAttachment,
) -> Result<(), EditingError> {
    if attachment.slot_id.is_empty() || attachment.name.is_empty() {
        return Err(EditingError::InvalidInput(
            "attachment slot_id and name must be non-empty".to_owned(),
        ));
    }
    let content = doc.get_map(DOCUMENT_CONTENT_MAP_KEY);
    let map_key = format!("{ATTACHMENT_KEY_PREFIX}{}", attachment.slot_id);
    if let Some(ValueOrContainer::Container(Container::Map(existing))) = content.get(&map_key) {
        existing
            .insert("contentSha256", attachment.content_sha256.as_str())
            .map_err(crate::crdt::EngineCrdtError::from)?;
        existing
            .insert("name", attachment.name.as_str())
            .map_err(crate::crdt::EngineCrdtError::from)?;
        existing
            .insert(
                "byteLength",
                i64::try_from(attachment.byte_length).unwrap_or(i64::MAX),
            )
            .map_err(crate::crdt::EngineCrdtError::from)?;
        match &attachment.mime_type {
            Some(mime) => existing
                .insert("mimeType", mime.as_str())
                .map_err(crate::crdt::EngineCrdtError::from)?,
            None => existing
                .insert("mimeType", LoroValue::Null)
                .map_err(crate::crdt::EngineCrdtError::from)?,
        }
        doc.commit();
        return Ok(());
    }
    add_document_attachments(doc, std::slice::from_ref(attachment))?;
    Ok(())
}

fn apply_splice_text(
    doc: &LoroDoc,
    pos: usize,
    delete_len: usize,
    insert: &str,
    encoding: TextSpliceEncoding,
) -> Result<bool, EditingError> {
    if delete_len == 0 && insert.is_empty() {
        return Ok(false);
    }
    let text = doc.get_text(DOCUMENT_TEXT_KEY);
    let current_len = match encoding {
        TextSpliceEncoding::Unicode => text.len_unicode(),
        TextSpliceEncoding::Utf16 => text.len_utf16(),
    };
    if pos > current_len || pos.saturating_add(delete_len) > current_len {
        return Err(EditingError::InvalidInput(format!(
            "text splice ({pos}..+{delete_len}) exceeds document length {current_len}"
        )));
    }
    match encoding {
        TextSpliceEncoding::Unicode => {
            let _ = text
                .splice(pos, delete_len, insert)
                .map_err(crate::crdt::EngineCrdtError::from)?;
        }
        TextSpliceEncoding::Utf16 => {
            text.splice_utf16(pos, delete_len, insert)
                .map_err(crate::crdt::EngineCrdtError::from)?;
        }
    }
    doc.commit();
    Ok(true)
}

fn apply_attachment_removal(
    doc: &LoroDoc,
    slot_ids: &[String],
) -> Result<AppliedEditOutcome, EditingError> {
    if slot_ids.is_empty() {
        return Ok(AppliedEditOutcome::default());
    }
    let existing: BTreeSet<String> = list_document_attachments(doc)
        .into_iter()
        .map(|a| a.slot_id)
        .collect();
    let refs: Vec<&str> = slot_ids
        .iter()
        .filter(|id| existing.contains(id.as_str()))
        .map(String::as_str)
        .collect();
    if refs.is_empty() {
        return Ok(AppliedEditOutcome::default());
    }
    remove_document_attachments(doc, &refs)?;
    Ok(AppliedEditOutcome {
        mutated: true,
        settle_deferred: false,
    })
}

fn apply_field_patch(
    doc: &LoroDoc,
    patch: &BTreeMap<String, Option<String>>,
) -> Result<AppliedEditOutcome, EditingError> {
    if patch.is_empty() {
        return Ok(AppliedEditOutcome::default());
    }
    let before = doc.oplog_vv();
    write_structured_fields(doc, patch)?;
    Ok(AppliedEditOutcome {
        mutated: doc.oplog_vv() != before,
        settle_deferred: false,
    })
}

fn apply_upsert_row_edit(
    doc: &LoroDoc,
    row_id: &str,
    fields: &BTreeMap<String, String>,
    replace_all_fields: bool,
    attribution: &DocumentRowAttribution,
) -> Result<AppliedEditOutcome, EditingError> {
    if row_id.is_empty() {
        return Err(EditingError::InvalidInput(
            "row_id must not be empty".to_owned(),
        ));
    }
    let mutated = if replace_all_fields {
        replace_row_fields(doc, row_id, fields, attribution)?
    } else {
        let before = doc.oplog_vv();
        upsert_document_row(doc, row_id, fields, attribution)?;
        doc.oplog_vv() != before
    };
    Ok(AppliedEditOutcome {
        mutated,
        settle_deferred: false,
    })
}

/// Applies one [`DocumentSessionEdit`] (or nested [`DocumentSessionEdit::Batch`])
/// directly to `doc` in memory.
pub(crate) fn apply_edit_to_doc(
    doc: &LoroDoc,
    edit: &DocumentSessionEdit,
) -> Result<AppliedEditOutcome, EditingError> {
    match edit {
        DocumentSessionEdit::SetText { text } => {
            if doc.get_text(DOCUMENT_TEXT_KEY).to_string() == *text {
                return Ok(AppliedEditOutcome::default());
            }
            set_document_text(doc, text)?;
            Ok(AppliedEditOutcome {
                mutated: true,
                settle_deferred: false,
            })
        }
        DocumentSessionEdit::SpliceText {
            pos,
            delete_len,
            insert,
            encoding,
        } => Ok(AppliedEditOutcome {
            mutated: apply_splice_text(doc, *pos, *delete_len, insert, *encoding)?,
            settle_deferred: false,
        }),
        DocumentSessionEdit::SetField { key, value } => {
            let mut patch = BTreeMap::new();
            patch.insert(key.clone(), value.clone());
            apply_field_patch(doc, &patch)
        }
        DocumentSessionEdit::PatchFields { patch } => apply_field_patch(doc, patch),
        DocumentSessionEdit::SetIcon { icon } => Ok(AppliedEditOutcome {
            mutated: write_stored_document_icon(doc, icon.as_deref())?,
            settle_deferred: false,
        }),
        DocumentSessionEdit::UpsertRow {
            row_id,
            fields,
            replace_all_fields,
            attribution,
        } => apply_upsert_row_edit(doc, row_id, fields, *replace_all_fields, attribution),
        DocumentSessionEdit::DeleteRow { row_id } => Ok(AppliedEditOutcome {
            mutated: delete_document_row(doc, row_id)?,
            settle_deferred: false,
        }),
        DocumentSessionEdit::ReorderRows { ordered_row_ids } => Ok(AppliedEditOutcome {
            mutated: reorder_document_rows(doc, ordered_row_ids)?,
            settle_deferred: false,
        }),
        DocumentSessionEdit::AddAttachments {
            attachments,
            settle_deferred_initial_update,
        } => {
            let mutated = if attachments.is_empty() {
                false
            } else {
                let before = doc.oplog_vv();
                add_document_attachments(doc, attachments)?;
                doc.oplog_vv() != before
            };
            Ok(AppliedEditOutcome {
                mutated,
                settle_deferred: *settle_deferred_initial_update,
            })
        }
        DocumentSessionEdit::ReplaceAttachment {
            attachment,
            settle_deferred_initial_update,
        } => {
            let before = doc.oplog_vv();
            replace_document_attachment(doc, attachment)?;
            Ok(AppliedEditOutcome {
                mutated: doc.oplog_vv() != before,
                settle_deferred: *settle_deferred_initial_update,
            })
        }
        DocumentSessionEdit::RemoveAttachments { slot_ids } => {
            apply_attachment_removal(doc, slot_ids)
        }
        DocumentSessionEdit::Batch(edits) => {
            // Validate every sub-edit on a forked scratch copy first so a
            // mid-batch error never leaves partial ops in the live document.
            let scratch = doc.fork();
            for item in edits {
                let _ = apply_edit_to_doc(&scratch, item)?;
            }
            let mut combined = AppliedEditOutcome::default();
            for item in edits {
                let res = apply_edit_to_doc(doc, item)?;
                combined.mutated |= res.mutated;
                combined.settle_deferred |= res.settle_deferred;
            }
            Ok(combined)
        }
    }
}
