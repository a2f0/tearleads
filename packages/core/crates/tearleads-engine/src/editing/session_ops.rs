//! Fine-grained CRDT mutation operators over [`loro::LoroDoc`] for all 26
//! Tearleads document kinds (incremental text splices, single/batch field
//! updates, row upsert/replace/delete, attachment add/replace/remove, and icon
//! updates). Every edit — including [`DocumentSessionEdit::Batch`] — validates
//! upfront without forking the document and seals into a single CRDT commit.

use std::collections::{BTreeMap, BTreeSet};

use loro::{Container, LoroDoc, LoroList, LoroMap, LoroValue, ValueOrContainer};

use crate::crdt::document_shape::{
    DOCUMENT_CONTENT_MAP_KEY, DOCUMENT_FIELDS_MAP_KEY, DOCUMENT_METADATA_MAP_KEY,
    DOCUMENT_ROWS_LIST_KEY, DOCUMENT_TEXT_KEY, DocumentAttachment, DocumentRowAttribution,
    list_document_attachments,
};

use super::error::EditingError;
use super::session_ops_validate::{validate_attachment, validate_edit_plan};
use super::session_types::{DocumentSessionEdit, TextSpliceEncoding, normalize_icon_id};

const ATTACHMENT_KEY_PREFIX: &str = "attachment:";
const DOCUMENT_ICON_KEY: &str = "icon";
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

fn read_map_str(map: &LoroMap, key: &str) -> Option<String> {
    match map.get(key) {
        Some(ValueOrContainer::Value(LoroValue::String(s))) => Some((*s).clone()),
        _ => None,
    }
}

fn find_row_index_and_map(list: &LoroList, row_id: &str) -> Option<(usize, LoroMap)> {
    for idx in 0..list.len() {
        if let Some(ValueOrContainer::Container(Container::Map(map))) = list.get(idx)
            && read_map_str(&map, ROW_ID_KEY).as_deref() == Some(row_id)
        {
            return Some((idx, map));
        }
    }
    None
}

fn apply_field_patch_no_commit(
    doc: &LoroDoc,
    patch: &BTreeMap<String, Option<String>>,
) -> Result<bool, EditingError> {
    if patch.is_empty() {
        return Ok(false);
    }
    let fields = doc.get_map(DOCUMENT_FIELDS_MAP_KEY);
    let mut changed = false;
    for (key, maybe_val) in patch {
        match maybe_val {
            Some(val) => {
                if read_map_str(&fields, key).as_deref() != Some(val.as_str()) {
                    fields
                        .insert(key, val.as_str())
                        .map_err(crate::crdt::EngineCrdtError::from)?;
                    changed = true;
                }
            }
            None => {
                if fields.get(key).is_some() {
                    fields
                        .delete(key)
                        .map_err(crate::crdt::EngineCrdtError::from)?;
                    changed = true;
                }
            }
        }
    }
    Ok(changed)
}

fn write_icon_no_commit(doc: &LoroDoc, icon: Option<&str>) -> Result<bool, EditingError> {
    let map = doc.get_map(DOCUMENT_METADATA_MAP_KEY);
    let current = map.get(DOCUMENT_ICON_KEY);
    let next = normalize_icon_id(icon);
    match next {
        None => {
            if current.is_none() {
                return Ok(false);
            }
            map.delete(DOCUMENT_ICON_KEY)
                .map_err(crate::crdt::EngineCrdtError::from)?;
            Ok(true)
        }
        Some(slug) => {
            if matches!(
                current,
                Some(ValueOrContainer::Value(LoroValue::String(ref existing)))
                    if existing.as_str() == slug.as_str()
            ) {
                return Ok(false);
            }
            map.insert(DOCUMENT_ICON_KEY, slug.as_str())
                .map_err(crate::crdt::EngineCrdtError::from)?;
            Ok(true)
        }
    }
}

fn upsert_row_no_commit(
    doc: &LoroDoc,
    row_id: &str,
    fields: &BTreeMap<String, String>,
    replace_all_fields: bool,
    attribution: &DocumentRowAttribution,
) -> Result<bool, EditingError> {
    let list = doc.get_list(DOCUMENT_ROWS_LIST_KEY);
    let (row_map, created) = if let Some((_, existing)) = find_row_index_and_map(&list, row_id) {
        (existing, false)
    } else {
        let created_map = list
            .push_container(LoroMap::new())
            .map_err(crate::crdt::EngineCrdtError::from)?;
        created_map
            .insert(ROW_ID_KEY, row_id)
            .map_err(crate::crdt::EngineCrdtError::from)?;
        created_map
            .insert(ROW_CREATED_BY_KEY, attribution.user_id.as_str())
            .map_err(crate::crdt::EngineCrdtError::from)?;
        created_map
            .insert(ROW_CREATED_AT_KEY, attribution.at.as_str())
            .map_err(crate::crdt::EngineCrdtError::from)?;
        (created_map, true)
    };

    let mut changed = created;
    if replace_all_fields && !created {
        let mut existing_keys = Vec::new();
        row_map.for_each(|key, _| {
            if !key.starts_with(ROW_META_PREFIX) {
                existing_keys.push(key.to_owned());
            }
        });
        for key in &existing_keys {
            if !fields.contains_key(key) {
                row_map
                    .delete(key)
                    .map_err(crate::crdt::EngineCrdtError::from)?;
                changed = true;
            }
        }
    }
    for (key, value) in fields {
        if key.starts_with(ROW_META_PREFIX) {
            continue;
        }
        let same = !created && read_map_str(&row_map, key).as_deref() == Some(value.as_str());
        if !same || !replace_all_fields {
            row_map
                .insert(key, value.as_str())
                .map_err(crate::crdt::EngineCrdtError::from)?;
            changed = true;
        }
    }
    if changed || !replace_all_fields {
        row_map
            .insert(ROW_UPDATED_BY_KEY, attribution.user_id.as_str())
            .map_err(crate::crdt::EngineCrdtError::from)?;
        row_map
            .insert(ROW_UPDATED_AT_KEY, attribution.at.as_str())
            .map_err(crate::crdt::EngineCrdtError::from)?;
        changed = true;
    }
    Ok(changed)
}

fn delete_row_no_commit(doc: &LoroDoc, row_id: &str) -> Result<bool, EditingError> {
    let list = doc.get_list(DOCUMENT_ROWS_LIST_KEY);
    let Some((idx, _)) = find_row_index_and_map(&list, row_id) else {
        return Ok(false);
    };
    list.delete(idx, 1)
        .map_err(crate::crdt::EngineCrdtError::from)?;
    Ok(true)
}

fn next_attachment_order(doc: &LoroDoc) -> i64 {
    let content = doc.get_map(DOCUMENT_CONTENT_MAP_KEY);
    let mut existing = Vec::new();
    content.for_each(|key, val| {
        if key.starts_with(ATTACHMENT_KEY_PREFIX)
            && let ValueOrContainer::Container(Container::Map(map)) = val
        {
            let order = match map.get("order") {
                Some(ValueOrContainer::Value(LoroValue::I64(n))) => Some(n),
                Some(ValueOrContainer::Value(LoroValue::Double(f))) if f.is_finite() =>
                {
                    #[allow(clippy::cast_possible_truncation)]
                    Some(f as i64)
                }
                _ => None,
            };
            existing.push(order);
        }
    });
    let mut highest = -1_i64;
    for (idx, order) in existing.iter().enumerate() {
        let candidate = order.unwrap_or_else(|| i64::try_from(idx).unwrap_or(0));
        if candidate > highest {
            highest = candidate;
        }
    }
    highest.saturating_add(1)
}

fn write_attachment_map_fields(
    att_map: &LoroMap,
    att: &DocumentAttachment,
) -> Result<(), EditingError> {
    att_map
        .insert("contentSha256", att.content_sha256.as_str())
        .map_err(crate::crdt::EngineCrdtError::from)?;
    att_map
        .insert("name", att.name.as_str())
        .map_err(crate::crdt::EngineCrdtError::from)?;
    att_map
        .insert(
            "byteLength",
            i64::try_from(att.byte_length).unwrap_or(i64::MAX),
        )
        .map_err(crate::crdt::EngineCrdtError::from)?;
    match &att.mime_type {
        Some(mime) => att_map
            .insert("mimeType", mime.as_str())
            .map_err(crate::crdt::EngineCrdtError::from)?,
        None => att_map
            .insert("mimeType", LoroValue::Null)
            .map_err(crate::crdt::EngineCrdtError::from)?,
    }
    Ok(())
}

fn add_attachments_no_commit(
    doc: &LoroDoc,
    attachments: &[DocumentAttachment],
) -> Result<bool, EditingError> {
    if attachments.is_empty() {
        return Ok(false);
    }
    let content = doc.get_map(DOCUMENT_CONTENT_MAP_KEY);
    let mut next_order = next_attachment_order(doc);
    for att in attachments {
        let map_key = format!("{ATTACHMENT_KEY_PREFIX}{}", att.slot_id);
        let att_map = match content.get(&map_key) {
            Some(ValueOrContainer::Container(Container::Map(existing_map))) => existing_map,
            _ => content
                .insert_container(&map_key, LoroMap::new())
                .map_err(crate::crdt::EngineCrdtError::from)?,
        };
        write_attachment_map_fields(&att_map, att)?;
        if att_map.get("order").is_none() {
            att_map
                .insert("order", next_order)
                .map_err(crate::crdt::EngineCrdtError::from)?;
            next_order = next_order.saturating_add(1);
        }
    }
    Ok(true)
}

fn replace_attachment_no_commit(
    doc: &LoroDoc,
    attachment: &DocumentAttachment,
) -> Result<bool, EditingError> {
    let content = doc.get_map(DOCUMENT_CONTENT_MAP_KEY);
    let map_key = format!("{ATTACHMENT_KEY_PREFIX}{}", attachment.slot_id);
    if let Some(ValueOrContainer::Container(Container::Map(existing))) = content.get(&map_key) {
        write_attachment_map_fields(&existing, attachment)?;
        return Ok(true);
    }
    add_attachments_no_commit(doc, std::slice::from_ref(attachment))
}

/// Replaces an existing attachment slot's metadata in place while preserving
/// its `order`, or inserts a new slot with the next monotonic `order`, and
/// commits once.
///
/// # Errors
/// Returns [`EditingError::Crdt`] or [`EditingError::InvalidInput`].
pub fn replace_document_attachment(
    doc: &LoroDoc,
    attachment: &DocumentAttachment,
) -> Result<(), EditingError> {
    validate_attachment(attachment)?;
    let _ = replace_attachment_no_commit(doc, attachment)?;
    doc.commit();
    Ok(())
}

fn remove_attachments_no_commit(doc: &LoroDoc, slot_ids: &[String]) -> Result<bool, EditingError> {
    if slot_ids.is_empty() {
        return Ok(false);
    }
    let existing: BTreeSet<String> = list_document_attachments(doc)
        .into_iter()
        .map(|a| a.slot_id)
        .collect();
    let content = doc.get_map(DOCUMENT_CONTENT_MAP_KEY);
    let mut removed = false;
    for slot_id in slot_ids {
        if existing.contains(slot_id.as_str()) {
            content
                .delete(&format!("{ATTACHMENT_KEY_PREFIX}{slot_id}"))
                .map_err(crate::crdt::EngineCrdtError::from)?;
            removed = true;
        }
    }
    Ok(removed)
}

fn apply_splice_no_commit(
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
    Ok(true)
}

fn apply_edit_no_commit(
    doc: &LoroDoc,
    edit: &DocumentSessionEdit,
) -> Result<AppliedEditOutcome, EditingError> {
    match edit {
        DocumentSessionEdit::SetText { text } => {
            let text_container = doc.get_text(DOCUMENT_TEXT_KEY);
            if text_container.to_string() == *text {
                return Ok(AppliedEditOutcome::default());
            }
            text_container
                .update(text, loro::UpdateOptions::default())
                .map_err(|err| crate::crdt::EngineCrdtError::Loro(err.to_string()))?;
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
            mutated: apply_splice_no_commit(doc, *pos, *delete_len, insert, *encoding)?,
            settle_deferred: false,
        }),
        DocumentSessionEdit::SetField { key, value } => {
            let mut patch = BTreeMap::new();
            patch.insert(key.clone(), value.clone());
            Ok(AppliedEditOutcome {
                mutated: apply_field_patch_no_commit(doc, &patch)?,
                settle_deferred: false,
            })
        }
        DocumentSessionEdit::PatchFields { patch } => Ok(AppliedEditOutcome {
            mutated: apply_field_patch_no_commit(doc, patch)?,
            settle_deferred: false,
        }),
        DocumentSessionEdit::SetIcon { icon } => Ok(AppliedEditOutcome {
            mutated: write_icon_no_commit(doc, icon.as_deref())?,
            settle_deferred: false,
        }),
        DocumentSessionEdit::UpsertRow {
            row_id,
            fields,
            replace_all_fields,
            attribution,
        } => Ok(AppliedEditOutcome {
            mutated: upsert_row_no_commit(doc, row_id, fields, *replace_all_fields, attribution)?,
            settle_deferred: false,
        }),
        DocumentSessionEdit::DeleteRow { row_id } => Ok(AppliedEditOutcome {
            mutated: delete_row_no_commit(doc, row_id)?,
            settle_deferred: false,
        }),
        DocumentSessionEdit::AddAttachments {
            attachments,
            settle_deferred_initial_update,
        } => Ok(AppliedEditOutcome {
            mutated: add_attachments_no_commit(doc, attachments)?,
            settle_deferred: *settle_deferred_initial_update,
        }),
        DocumentSessionEdit::ReplaceAttachment {
            attachment,
            settle_deferred_initial_update,
        } => Ok(AppliedEditOutcome {
            mutated: replace_attachment_no_commit(doc, attachment)?,
            settle_deferred: *settle_deferred_initial_update,
        }),
        DocumentSessionEdit::RemoveAttachments { slot_ids } => Ok(AppliedEditOutcome {
            mutated: remove_attachments_no_commit(doc, slot_ids)?,
            settle_deferred: false,
        }),
        DocumentSessionEdit::Batch(edits) => {
            let mut combined = AppliedEditOutcome::default();
            for item in edits {
                let res = apply_edit_no_commit(doc, item)?;
                combined.mutated |= res.mutated;
                combined.settle_deferred |= res.settle_deferred;
            }
            Ok(combined)
        }
    }
}

/// Validates and applies one [`DocumentSessionEdit`] (or nested
/// [`DocumentSessionEdit::Batch`]) directly to `doc` in memory as a single
/// CRDT commit without forking the document.
pub(crate) fn apply_edit_to_doc(
    doc: &LoroDoc,
    edit: &DocumentSessionEdit,
) -> Result<AppliedEditOutcome, EditingError> {
    validate_edit_plan(doc, edit)?;
    let before = doc.oplog_vv();
    let mut outcome = apply_edit_no_commit(doc, edit)?;
    if outcome.mutated {
        doc.commit();
        outcome.mutated = doc.oplog_vv() != before;
    }
    Ok(outcome)
}
