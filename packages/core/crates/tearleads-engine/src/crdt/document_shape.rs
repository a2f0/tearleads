//! Structured Tearleads document containers over [`loro::LoroDoc`]:
//! `text` (`LoroText`), `metadata` (`LoroMap`), `fields` (`LoroMap`),
//! `content` (`LoroMap` holding `seedTag` and `attachment:<slotId>` maps),
//! and `rows` (`LoroList` of nested `LoroMap` rows).

use std::collections::BTreeMap;

use loro::{LoroDoc, LoroMap, LoroValue, ValueOrContainer};

use super::EngineCrdtError;
pub use super::attachments_rows::{
    DocumentAttachment, DocumentRow, DocumentRowAttribution, add_document_attachments,
    delete_document_row, list_document_attachments, list_document_rows,
    list_recorded_attachment_slot_ids, remove_document_attachments,
    serialize_document_attachment_names, upsert_document_row,
};

/// Default implicit document kind when `metadata.kind` is absent.
pub const DEFAULT_DOCUMENT_KIND: &str = "note";
/// Root `LoroText` key for plain document body text.
pub const DOCUMENT_TEXT_KEY: &str = "text";
/// Root `LoroMap` key for document kind and schema version.
pub const DOCUMENT_METADATA_MAP_KEY: &str = "metadata";
/// Root `LoroMap` key for structured key/value fields.
pub const DOCUMENT_FIELDS_MAP_KEY: &str = "fields";
/// Root `LoroMap` key for `seedTag` and `attachment:<slotId>` nested maps.
pub const DOCUMENT_CONTENT_MAP_KEY: &str = "content";
/// Root `LoroList` key for structured repeated rows.
pub const DOCUMENT_ROWS_LIST_KEY: &str = "rows";

const DOCUMENT_KIND_KEY: &str = "kind";
const DOCUMENT_SCHEMA_VERSION_KEY: &str = "schemaVersion";
const STRUCTURED_DOCUMENT_SCHEMA_VERSION: i64 = 1;

/// Raw non-string or string value extracted from a document's `fields` map.
#[derive(Debug, Clone, PartialEq)]
pub enum RawFieldValue {
    /// Null value.
    Null,
    /// UTF-8 string value.
    String(String),
    /// Boolean value.
    Bool(bool),
    /// Signed integer value.
    Integer(i64),
    /// Floating-point value.
    Float(f64),
    /// Any other Loro scalar or nested container value.
    Other,
}

impl RawFieldValue {
    fn from_value_or_container(voc: &ValueOrContainer) -> Self {
        match voc {
            ValueOrContainer::Value(val) => match val {
                LoroValue::Null => Self::Null,
                LoroValue::String(s) => Self::String((**s).clone()),
                LoroValue::Bool(b) => Self::Bool(*b),
                LoroValue::I64(n) => Self::Integer(*n),
                LoroValue::Double(f) => Self::Float(*f),
                _ => Self::Other,
            },
            ValueOrContainer::Container(_) => Self::Other,
        }
    }
}

pub(super) fn read_map_string(map: &LoroMap, key: &str) -> Option<String> {
    match map.get(key) {
        Some(ValueOrContainer::Value(LoroValue::String(s))) => Some((*s).clone()),
        _ => None,
    }
}

/// Reads the stored document kind from `metadata.kind`, defaulting to `"note"`.
/// Never mutates `doc` or creates Loro ops.
#[must_use]
pub fn read_document_kind(doc: &LoroDoc) -> String {
    let map = doc.get_map(DOCUMENT_METADATA_MAP_KEY);
    read_map_string(&map, DOCUMENT_KIND_KEY)
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| DEFAULT_DOCUMENT_KIND.to_owned())
}

/// Initializes a structured document kind on `doc`. Plain `"note"` is implicit
/// and creates zero Loro ops (matching `initializeStoredDocumentKind`).
///
/// # Errors
/// Returns [`EngineCrdtError::Loro`] if inserting metadata fails.
pub fn initialize_document_kind(doc: &LoroDoc, kind: &str) -> Result<(), EngineCrdtError> {
    if kind.trim().is_empty() || kind == DEFAULT_DOCUMENT_KIND {
        return Ok(());
    }
    let metadata = doc.get_map(DOCUMENT_METADATA_MAP_KEY);
    if read_map_string(&metadata, DOCUMENT_KIND_KEY).as_deref() != Some(kind) {
        metadata.insert(DOCUMENT_KIND_KEY, kind)?;
    }
    #[allow(clippy::cast_precision_loss)]
    let expected_schema_f64 = STRUCTURED_DOCUMENT_SCHEMA_VERSION as f64;
    let needs_schema_ver = !matches!(
        metadata.get(DOCUMENT_SCHEMA_VERSION_KEY),
        Some(ValueOrContainer::Value(LoroValue::I64(v))) if v == STRUCTURED_DOCUMENT_SCHEMA_VERSION
    ) && !matches!(
        metadata.get(DOCUMENT_SCHEMA_VERSION_KEY),
        Some(ValueOrContainer::Value(LoroValue::Double(v))) if (v - expected_schema_f64).abs() == 0.0
    );
    if needs_schema_ver {
        metadata.insert(
            DOCUMENT_SCHEMA_VERSION_KEY,
            STRUCTURED_DOCUMENT_SCHEMA_VERSION,
        )?;
    }
    let _ = doc.get_map(DOCUMENT_FIELDS_MAP_KEY);
    doc.commit();
    Ok(())
}

/// Reads the full UTF-8 body from `doc.get_text("text")`.
#[must_use]
pub fn read_document_text(doc: &LoroDoc) -> String {
    doc.get_text(DOCUMENT_TEXT_KEY).to_string()
}

/// Replaces `doc.get_text("text")` content using Loro's diff-based update.
///
/// # Errors
/// Returns [`EngineCrdtError::Loro`] if updating the text container fails.
pub fn set_document_text(doc: &LoroDoc, text: &str) -> Result<(), EngineCrdtError> {
    let text_container = doc.get_text(DOCUMENT_TEXT_KEY);
    text_container
        .update(text, loro::UpdateOptions::default())
        .map_err(|err| EngineCrdtError::Loro(err.to_string()))?;
    doc.commit();
    Ok(())
}

/// Reads all entries from `doc.get_map("fields")` preserving raw value types so
/// projectors can emit exact validation issues for non-string values.
#[must_use]
pub fn read_raw_structured_fields(doc: &LoroDoc) -> BTreeMap<String, RawFieldValue> {
    let mut out = BTreeMap::new();
    let fields = doc.get_map(DOCUMENT_FIELDS_MAP_KEY);
    fields.for_each(|key, value| {
        out.insert(
            key.to_owned(),
            RawFieldValue::from_value_or_container(&value),
        );
    });
    out
}

/// Writes string key/value patches into `doc.get_map("fields")` (setting
/// `Some(v)` and deleting `None`), committing once.
///
/// # Errors
/// Returns [`EngineCrdtError::Loro`] if any map write fails.
pub fn write_structured_fields(
    doc: &LoroDoc,
    patch: &BTreeMap<String, Option<String>>,
) -> Result<(), EngineCrdtError> {
    let fields = doc.get_map(DOCUMENT_FIELDS_MAP_KEY);
    for (key, maybe_val) in patch {
        match maybe_val {
            Some(val) => {
                if read_map_string(&fields, key).as_deref() != Some(val.as_str()) {
                    fields.insert(key, val.as_str())?;
                }
            }
            None => {
                if fields.get(key).is_some() {
                    fields.delete(key)?;
                }
            }
        }
    }
    doc.commit();
    Ok(())
}

/// Reads `content.seedTag` when present as a string.
#[must_use]
pub fn read_seed_tag(doc: &LoroDoc) -> Option<String> {
    read_map_string(&doc.get_map(DOCUMENT_CONTENT_MAP_KEY), "seedTag")
}

/// Writes `content.seedTag` and commits.
///
/// # Errors
/// Returns [`EngineCrdtError::Loro`] if map insertion fails.
pub fn write_seed_tag(doc: &LoroDoc, tag: &str) -> Result<(), EngineCrdtError> {
    doc.get_map(DOCUMENT_CONTENT_MAP_KEY)
        .insert("seedTag", tag)?;
    doc.commit();
    Ok(())
}
