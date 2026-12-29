//! Structured Tearleads document containers over [`loro::LoroDoc`]:
//! `text` (`LoroText`), `metadata` (`LoroMap`), `fields` (`LoroMap`),
//! `content` (`LoroMap` holding `seedTag` and `attachment:<slotId>` maps),
//! and `rows` (`LoroList` of nested `LoroMap` rows).

use loro::{CommitOptions, LoroDoc, LoroMap, LoroValue, ValueOrContainer};
pub use tearleads_client::projectors::{DEFAULT_DOCUMENT_KIND, RawFieldValue};

use super::EngineCrdtError;
pub use super::attachments_rows::{
    DocumentAttachment, DocumentRow, DocumentRowAttribution, add_document_attachments,
    delete_document_row, list_document_attachments, list_document_rows,
    list_document_rows_with_container_ids, list_recorded_attachment_slot_ids,
    remove_document_attachments, replace_document_row, serialize_document_attachment_names,
    to_projector_rows, upsert_document_row,
};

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

fn raw_field_value_from_loro(voc: &ValueOrContainer) -> RawFieldValue {
    match voc {
        ValueOrContainer::Value(val) => match val {
            LoroValue::Null => RawFieldValue::Null,
            LoroValue::String(s) => RawFieldValue::String((**s).clone()),
            LoroValue::Bool(b) => RawFieldValue::Bool(*b),
            LoroValue::I64(n) => RawFieldValue::Integer(*n),
            LoroValue::Double(f) => RawFieldValue::Float(*f),
            _ => RawFieldValue::Other,
        },
        ValueOrContainer::Container(_) => RawFieldValue::Other,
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

fn commit_with_optional_timestamp(doc: &LoroDoc, commit_ts_secs: Option<i64>) {
    match commit_ts_secs {
        Some(ts) => doc.commit_with(CommitOptions::new().timestamp(ts)),
        None => doc.commit(),
    }
}

/// Initializes a structured document kind on `doc`. Plain `"note"` is implicit
/// and creates zero Loro ops (matching `initializeStoredDocumentKind`).
///
/// # Errors
/// Returns [`EngineCrdtError::Loro`] if inserting metadata fails.
pub fn initialize_document_kind(doc: &LoroDoc, kind: &str) -> Result<(), EngineCrdtError> {
    initialize_document_kind_at(doc, kind, None)
}

/// Like [`initialize_document_kind`], with an optional explicit commit
/// timestamp (Unix seconds) for deterministic replay without reading wall-clock
/// time.
///
/// # Errors
/// Returns [`EngineCrdtError::Loro`] if inserting metadata fails.
pub fn initialize_document_kind_at(
    doc: &LoroDoc,
    kind: &str,
    commit_ts_secs: Option<i64>,
) -> Result<(), EngineCrdtError> {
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
    commit_with_optional_timestamp(doc, commit_ts_secs);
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
pub fn read_raw_structured_fields(
    doc: &LoroDoc,
) -> tearleads_core::canonical::StringMap<RawFieldValue> {
    let mut out = tearleads_core::canonical::StringMap::new();
    let fields = doc.get_map(DOCUMENT_FIELDS_MAP_KEY);
    fields.for_each(|key, value| {
        let _ = out.insert(key.to_owned(), raw_field_value_from_loro(&value));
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
    patch: &tearleads_core::canonical::StringMap<Option<String>>,
) -> Result<(), EngineCrdtError> {
    write_structured_fields_at(doc, patch, None)
}

/// Like [`write_structured_fields`], with an optional explicit commit
/// timestamp (Unix seconds) for deterministic replay without reading wall-clock
/// time.
///
/// # Errors
/// Returns [`EngineCrdtError::Loro`] if any map write fails.
pub fn write_structured_fields_at(
    doc: &LoroDoc,
    patch: &tearleads_core::canonical::StringMap<Option<String>>,
    commit_ts_secs: Option<i64>,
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
    commit_with_optional_timestamp(doc, commit_ts_secs);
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
