//! Structured attachment maps (`content["attachment:<slotId>"]`) and
//! first-class row list (`rows`) accessors over [`loro::LoroDoc`].

use tearleads_core::canonical::StringMap;

use loro::{
    Container, ContainerTrait as _, LoroDoc, LoroList, LoroMap, LoroValue, PeerID, ValueOrContainer,
};
use tearleads_client::projectors::ProjectorRow;
use tearleads_core::canonical::{CanonicalJson, CanonicalObject, compare_canonical_strings};

use super::EngineCrdtError;
use super::document_shape::{DOCUMENT_CONTENT_MAP_KEY, DOCUMENT_ROWS_LIST_KEY, read_map_string};

const ATTACHMENT_KEY_PREFIX: &str = "attachment:";
const ROW_META_PREFIX: &str = "@";
const ROW_ID_KEY: &str = "@id";
const ROW_CREATED_BY_KEY: &str = "@createdBy";
const ROW_CREATED_AT_KEY: &str = "@createdAt";
const ROW_UPDATED_BY_KEY: &str = "@updatedBy";
const ROW_UPDATED_AT_KEY: &str = "@updatedAt";

/// Structured attachment metadata stored under `content["attachment:<slotId>"]`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentAttachment {
    /// Lowercase 64-hex SHA-256 of the plaintext attachment bytes.
    pub content_sha256: String,
    /// Stable slot identifier inside the document.
    pub slot_id: String,
    /// Display file name.
    pub name: String,
    /// Plaintext byte length (`>= 0`).
    pub byte_length: u64,
    /// Optional MIME type.
    pub mime_type: Option<String>,
}

/// Writer attribution metadata stamped on row creation / updates.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentRowAttribution {
    /// Signing user ID of the writer (or empty string when unauthenticated).
    pub user_id: String,
    /// ISO-8601 timestamp of the write.
    pub at: String,
}

/// A parsed row from the document's `rows` `LoroList`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentRow {
    /// Stable row identifier (`@id`).
    pub id: String,
    /// User-defined string fields (keys not starting with `'@'`).
    pub fields: StringMap<String>,
    /// Self-attested creator user ID (`@createdBy`).
    pub created_by: String,
    /// Creation timestamp (`@createdAt`).
    pub created_at: String,
    /// Self-attested updater user ID (`@updatedBy`).
    pub updated_by: String,
    /// Last-update timestamp (`@updatedAt`).
    pub updated_at: String,
    /// Loro peer that last wrote `@updatedAt`.
    pub updated_by_peer: Option<PeerID>,
    /// Loro peer that wrote `@createdAt`.
    pub created_by_peer: Option<PeerID>,
    /// Per-cell last-editor peers keyed identically to `fields`.
    pub field_editors: tearleads_core::canonical::StringMap<Option<PeerID>>,
}

impl DocumentRow {
    /// Converts this Loro row into a minimal Loro-free [`ProjectorRow`].
    #[must_use]
    pub fn to_projector_row(&self) -> ProjectorRow {
        ProjectorRow {
            id: self.id.clone(),
            fields: self.fields.clone(),
        }
    }
}

/// Converts a slice of [`DocumentRow`]s into Loro-free [`ProjectorRow`]s.
#[must_use]
pub fn to_projector_rows(rows: &[DocumentRow]) -> Vec<ProjectorRow> {
    rows.iter().map(DocumentRow::to_projector_row).collect()
}

fn read_map_non_negative_u64(map: &LoroMap, key: &str) -> Option<u64> {
    match map.get(key) {
        Some(ValueOrContainer::Value(LoroValue::I64(n))) if n >= 0 => u64::try_from(n).ok(),
        Some(ValueOrContainer::Value(LoroValue::Double(f)))
            if f.is_finite() && f >= 0.0 && f.fract() == 0.0 && f <= 9_007_199_254_740_991.0 =>
        {
            #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
            Some(f as u64)
        }
        _ => None,
    }
}

fn read_map_order(map: &LoroMap) -> Option<f64> {
    match map.get("order") {
        Some(ValueOrContainer::Value(LoroValue::I64(n))) =>
        {
            #[allow(clippy::cast_precision_loss)]
            Some(n as f64)
        }
        Some(ValueOrContainer::Value(LoroValue::Double(f))) if f.is_finite() => Some(f),
        _ => None,
    }
}

fn is_lower_hex_sha256(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
}

fn parse_attachment_entry(
    slot_id: &str,
    voc: &ValueOrContainer,
) -> Option<(DocumentAttachment, Option<f64>)> {
    let ValueOrContainer::Container(Container::Map(map)) = voc else {
        return None;
    };
    let content_sha256 = read_map_string(map, "contentSha256")?;
    if !is_lower_hex_sha256(&content_sha256) {
        return None;
    }
    let name = read_map_string(map, "name")?;
    if name.is_empty() {
        return None;
    }
    let byte_length = read_map_non_negative_u64(map, "byteLength")?;
    let mime_type = match map.get("mimeType") {
        None | Some(ValueOrContainer::Value(LoroValue::Null)) => None,
        Some(ValueOrContainer::Value(LoroValue::String(s))) => Some((*s).clone()),
        _ => return None,
    };
    let order = read_map_order(map);
    Some((
        DocumentAttachment {
            content_sha256,
            slot_id: slot_id.to_owned(),
            name,
            byte_length,
            mime_type,
        },
        order,
    ))
}

fn list_attachments_with_order(doc: &LoroDoc) -> Vec<(DocumentAttachment, Option<f64>)> {
    let content = doc.get_map(DOCUMENT_CONTENT_MAP_KEY);
    let mut items = Vec::new();
    content.for_each(|key, value| {
        if let Some(slot_id) = key.strip_prefix(ATTACHMENT_KEY_PREFIX)
            && let Some(parsed) = parse_attachment_entry(slot_id, &value)
        {
            items.push(parsed);
        }
    });
    tearleads_core::canonical::sort_stable_by(
        &mut items,
        |(left, left_order), (right, right_order)| match (left_order, right_order) {
            (Some(l), Some(r)) => l
                .total_cmp(r)
                .then_with(|| compare_canonical_strings(&left.slot_id, &right.slot_id)),
            (Some(_), None) => std::cmp::Ordering::Less,
            (None, Some(_)) => std::cmp::Ordering::Greater,
            (None, None) => compare_canonical_strings(&left.slot_id, &right.slot_id),
        },
    );
    items
}

/// Lists valid structured attachments in canonical `(order, slotId)` order.
#[must_use]
pub fn list_document_attachments(doc: &LoroDoc) -> Vec<DocumentAttachment> {
    list_attachments_with_order(doc)
        .into_iter()
        .map(|(attachment, _)| attachment)
        .collect()
}

/// Lists every recorded `attachment:<slotId>` slot ID in `content`, whether or
/// not this build can parse its entry (matching `listRecordedAttachmentSlotIds`).
#[must_use]
pub fn list_recorded_attachment_slot_ids(doc: &LoroDoc) -> Vec<String> {
    let mut slot_ids = Vec::new();
    doc.get_map(DOCUMENT_CONTENT_MAP_KEY).for_each(|key, _| {
        if let Some(slot_id) = key.strip_prefix(ATTACHMENT_KEY_PREFIX) {
            slot_ids.push(slot_id.to_owned());
        }
    });
    tearleads_core::canonical::sort_stable_by(&mut slot_ids, |a, b| {
        compare_canonical_strings(a, b)
    });
    slot_ids
}

/// Serializes `document_projection_text.attachment_names` JSON matching
/// `serializeDocumentAttachmentNames` (`{ "<sha256>:<slotId>": { "name", "search" } }`).
///
/// Always emits a JSON object string (`"{}"` when empty, never `NULL`). Keys
/// are emitted in canonical sorted order via `CanonicalJson` (semantically
/// identical under SQLite `json_each` and `JSON.parse`, while key order may
/// differ from TypeScript's `JSON.stringify` attachment-list order).
#[must_use]
pub fn serialize_document_attachment_names(doc: &LoroDoc) -> String {
    let attachments = list_document_attachments(doc);
    let mut entries = Vec::with_capacity(attachments.len());
    for att in &attachments {
        let key = format!("{}:{}", att.content_sha256, att.slot_id);
        let lower = att.name.to_lowercase();
        let inner = CanonicalObject::from_entries(vec![
            (
                std::borrow::Cow::Borrowed("name"),
                CanonicalJson::from(att.name.as_str()),
            ),
            (
                std::borrow::Cow::Borrowed("search"),
                CanonicalJson::from(lower),
            ),
        ]);
        if let Ok(obj) = inner {
            entries.push((std::borrow::Cow::Owned(key), CanonicalJson::Object(obj)));
        }
    }
    CanonicalObject::from_entries(entries).map_or_else(
        |_| "{}".to_owned(),
        |obj| CanonicalJson::Object(obj).to_canonical_string(),
    )
}

/// Adds or updates attachments under `content["attachment:<slotId>"]` assigning
/// monotonic `order` values matching `addDocumentAttachments`.
///
/// # Errors
/// Returns [`EngineCrdtError::Loro`] if Loro container insertion fails.
pub fn add_document_attachments(
    doc: &LoroDoc,
    attachments: &[DocumentAttachment],
) -> Result<(), EngineCrdtError> {
    if attachments.is_empty() {
        return Ok(());
    }
    let content = doc.get_map(DOCUMENT_CONTENT_MAP_KEY);
    let existing = list_attachments_with_order(doc);
    // Matches `documentContent.ts::addDocumentAttachments`:
    // `existingAttachments.reduce((highest, att, idx) => Math.max(highest, att.order ?? idx), -1) + 1`.
    let mut highest: i64 = -1;
    for (idx, (_, order)) in existing.iter().enumerate() {
        #[allow(clippy::cast_possible_truncation)]
        let candidate = order.map_or_else(|| i64::try_from(idx).unwrap_or(0), |o| o as i64);
        if candidate > highest {
            highest = candidate;
        }
    }
    let mut next_order = highest.saturating_add(1);
    for att in attachments {
        let map_key = format!("{ATTACHMENT_KEY_PREFIX}{}", att.slot_id);
        let att_map = match content.get(&map_key) {
            Some(ValueOrContainer::Container(Container::Map(existing_map))) => existing_map,
            _ => content.insert_container(&map_key, LoroMap::new())?,
        };
        att_map.insert("contentSha256", att.content_sha256.as_str())?;
        att_map.insert("name", att.name.as_str())?;
        att_map.insert(
            "byteLength",
            i64::try_from(att.byte_length).unwrap_or(i64::MAX),
        )?;
        match &att.mime_type {
            Some(mime) => att_map.insert("mimeType", mime.as_str())?,
            None => att_map.insert("mimeType", LoroValue::Null)?,
        }
        if att_map.get("order").is_none() {
            att_map.insert("order", next_order)?;
            next_order = next_order.saturating_add(1);
        }
    }
    doc.commit();
    Ok(())
}

/// Deletes attachment slots from `content` and commits.
///
/// # Errors
/// Returns [`EngineCrdtError::Loro`] if deletion fails.
pub fn remove_document_attachments(
    doc: &LoroDoc,
    slot_ids: &[&str],
) -> Result<(), EngineCrdtError> {
    if slot_ids.is_empty() {
        return Ok(());
    }
    let content = doc.get_map(DOCUMENT_CONTENT_MAP_KEY);
    for slot_id in slot_ids {
        content.delete(&format!("{ATTACHMENT_KEY_PREFIX}{slot_id}"))?;
    }
    doc.commit();
    Ok(())
}

fn parse_document_row(row: &LoroMap) -> Option<DocumentRow> {
    let id = read_map_string(row, ROW_ID_KEY)?;
    if id.is_empty() {
        return None;
    }
    let mut fields = StringMap::new();
    let mut field_editors = tearleads_core::canonical::StringMap::new();
    row.for_each(|key, value| {
        if key.starts_with(ROW_META_PREFIX) {
            return;
        }
        if let ValueOrContainer::Value(LoroValue::String(text)) = value {
            fields.insert(key.to_owned(), (*text).clone());
            let _ = field_editors.insert(key.to_owned(), row.get_last_editor(key));
        }
    });
    Some(DocumentRow {
        id,
        fields,
        created_by: read_map_string(row, ROW_CREATED_BY_KEY).unwrap_or_default(),
        created_at: read_map_string(row, ROW_CREATED_AT_KEY).unwrap_or_default(),
        updated_by: read_map_string(row, ROW_UPDATED_BY_KEY).unwrap_or_default(),
        updated_at: read_map_string(row, ROW_UPDATED_AT_KEY).unwrap_or_default(),
        updated_by_peer: row.get_last_editor(ROW_UPDATED_AT_KEY),
        created_by_peer: row.get_last_editor(ROW_CREATED_AT_KEY),
        field_editors,
    })
}

/// Lists all valid `DocumentRow` maps in `doc.get_list("rows")` alongside their
/// Loro `ContainerID` in list order.
#[must_use]
pub fn list_document_rows_with_container_ids(
    doc: &LoroDoc,
) -> Vec<(loro::ContainerID, DocumentRow)> {
    let list = doc.get_list(DOCUMENT_ROWS_LIST_KEY);
    let mut rows = Vec::with_capacity(list.len());
    for index in 0..list.len() {
        if let Some(ValueOrContainer::Container(Container::Map(map))) = list.get(index)
            && let Some(parsed) = parse_document_row(&map)
        {
            rows.push((map.id(), parsed));
        }
    }
    rows
}

/// Lists all valid `DocumentRow` maps in `doc.get_list("rows")` in list order.
#[must_use]
pub fn list_document_rows(doc: &LoroDoc) -> Vec<DocumentRow> {
    list_document_rows_with_container_ids(doc)
        .into_iter()
        .map(|(_, row)| row)
        .collect()
}

fn find_row_index(list: &LoroList, row_id: &str) -> Option<(usize, LoroMap)> {
    for index in 0..list.len() {
        if let Some(ValueOrContainer::Container(Container::Map(map))) = list.get(index)
            && read_map_string(&map, ROW_ID_KEY).as_deref() == Some(row_id)
        {
            return Some((index, map));
        }
    }
    None
}

/// Creates or updates a row in `doc.get_list("rows")`, restamping `@updatedAt`
/// and `@updatedBy` (and `@id`/`@createdAt`/`@createdBy` on creation) and
/// committing once.
///
/// # Errors
/// Returns [`EngineCrdtError::Loro`] if container writes fail.
pub fn upsert_document_row(
    doc: &LoroDoc,
    row_id: &str,
    fields: &StringMap<String>,
    attribution: &DocumentRowAttribution,
) -> Result<(), EngineCrdtError> {
    let list = doc.get_list(DOCUMENT_ROWS_LIST_KEY);
    let row_map = if let Some((_, existing)) = find_row_index(&list, row_id) {
        existing
    } else {
        let created = list.push_container(LoroMap::new())?;
        created.insert(ROW_ID_KEY, row_id)?;
        created.insert(ROW_CREATED_BY_KEY, attribution.user_id.as_str())?;
        created.insert(ROW_CREATED_AT_KEY, attribution.at.as_str())?;
        created
    };
    for (key, value) in fields {
        if !key.starts_with(ROW_META_PREFIX) {
            row_map.insert(key, value.as_str())?;
        }
    }
    row_map.insert(ROW_UPDATED_BY_KEY, attribution.user_id.as_str())?;
    row_map.insert(ROW_UPDATED_AT_KEY, attribution.at.as_str())?;
    doc.commit();
    Ok(())
}

/// Creates or replaces all non-metadata fields of a row in `doc.get_list("rows")`,
/// deleting any existing non-`@` keys absent from `fields`, restamping
/// `@updatedAt`/`@updatedBy`, and committing once.
///
/// # Errors
/// Returns [`EngineCrdtError::Loro`] if container writes or deletes fail.
pub fn replace_document_row(
    doc: &LoroDoc,
    row_id: &str,
    fields: &StringMap<String>,
    attribution: &DocumentRowAttribution,
) -> Result<(), EngineCrdtError> {
    let list = doc.get_list(DOCUMENT_ROWS_LIST_KEY);
    if let Some((_, existing)) = find_row_index(&list, row_id) {
        let mut stale_keys = Vec::new();
        existing.for_each(|key, _| {
            if !key.starts_with(ROW_META_PREFIX) && !fields.contains_key(key) {
                stale_keys.push(key.to_owned());
            }
        });
        for key in stale_keys {
            existing.delete(&key)?;
        }
    }
    upsert_document_row(doc, row_id, fields, attribution)
}

/// Deletes the row matching `row_id` from `doc.get_list("rows")`. Returns `true`
/// when a matching row was removed.
///
/// # Errors
/// Returns [`EngineCrdtError::Loro`] if deletion fails.
pub fn delete_document_row(doc: &LoroDoc, row_id: &str) -> Result<bool, EngineCrdtError> {
    let list = doc.get_list(DOCUMENT_ROWS_LIST_KEY);
    let Some((index, _)) = find_row_index(&list, row_id) else {
        return Ok(false);
    };
    list.delete(index, 1)?;
    doc.commit();
    Ok(true)
}
