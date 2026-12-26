//! Loro CRDT content verification for Continuity fixtures (`verifySeedContent.ts`
//! parity): root containers, `content` attachment metadata, unformatted text
//! deltas, metadata map, structured fields, row attribution, and projector output.

use tearleads_core::canonical::{StringMap, StringSet};

use loro::{
    Container, ContainerID, ContainerType, LoroDoc, LoroValue, TextDelta, ValueOrContainer,
};
use tearleads_client::projectors::{RawFieldValue, project_document_state};

use crate::crdt::document_shape::{
    DOCUMENT_CONTENT_MAP_KEY, DOCUMENT_METADATA_MAP_KEY, DOCUMENT_ROWS_LIST_KEY, DOCUMENT_TEXT_KEY,
    list_document_attachments, list_document_rows, read_document_kind, read_document_text,
    read_raw_structured_fields, read_seed_tag, to_projector_rows,
};

use super::SeedError;
use super::calendar_resolve::is_valid_relative_row_value;
use super::documents::{PreparedAttachment, SeedDocument, continuity_seed_tag};
use super::ordered_json::OrderedFields;

/// Verifies that `doc` has ONLY allowed Tearleads Loro root containers
/// (`text: Text`, `content: Map`, `fields: Map`, `metadata: Map`, `rows: List`),
/// matching `verifySeedContent.ts::checkSeedRoots`.
///
/// # Errors
/// Returns [`SeedError::VerificationFailed`] if any unexpected or wrongly-typed
/// root container is present.
pub fn check_seed_roots(fixture_key: &str, doc: &LoroDoc) -> Result<(), SeedError> {
    let shallow = doc.get_value();
    let LoroValue::Map(roots) = shallow else {
        return Err(SeedError::VerificationFailed(format!(
            "Unexpected document root: {fixture_key}"
        )));
    };
    for (name, val) in roots.iter() {
        let expected_type = match name.as_str() {
            "text" => ContainerType::Text,
            "content" | "fields" | "metadata" => ContainerType::Map,
            "rows" => ContainerType::List,
            _ => {
                return Err(SeedError::VerificationFailed(format!(
                    "Unexpected document root: {fixture_key} / {name}"
                )));
            }
        };
        let actual_matches = matches!(
            val,
            LoroValue::Container(ContainerID::Root {
                name: root_name,
                container_type,
            }) if root_name.as_str() == name.as_str() && *container_type == expected_type
        );
        if !actual_matches {
            return Err(SeedError::VerificationFailed(format!(
                "Unexpected document root: {fixture_key} / {name}"
            )));
        }
    }
    Ok(())
}

/// Verifies that `content` map holds ONLY `"seedTag"` and the exact expected
/// `attachment:<slotId>` nested maps with matching `name`, `mimeType`,
/// `byteLength`, `contentSha256`, and monotonic `order`, matching
/// `verifySeedContent.ts::checkStoredAttachments`.
///
/// # Errors
/// Returns [`SeedError::VerificationFailed`] on any extra, missing, malformed,
/// or differing attachment entry.
pub fn check_stored_attachments(
    fixture_key: &str,
    expected: &[PreparedAttachment],
    doc: &LoroDoc,
) -> Result<(), SeedError> {
    let content = doc.get_map(DOCUMENT_CONTENT_MAP_KEY);
    let mut actual_keys = StringSet::new();
    let mut valid = true;
    let mut expected_by_key: tearleads_core::canonical::StringMap<(usize, &PreparedAttachment)> =
        tearleads_core::canonical::StringMap::new();
    for (order, att) in expected.iter().enumerate() {
        let _ = expected_by_key.insert(format!("attachment:{}", att.intent.slot_id), (order, att));
    }

    content.for_each(|key, value| {
        if key == "seedTag" {
            return;
        }
        actual_keys.insert(key.to_owned());
        let Some(&(order, exp)) = expected_by_key.get(key) else {
            valid = false;
            return;
        };
        let ValueOrContainer::Container(Container::Map(map)) = value else {
            valid = false;
            return;
        };
        if !attachment_map_matches(&map, exp, order) {
            valid = false;
        }
    });

    if !valid || actual_keys.len() != expected_by_key.len() {
        return Err(SeedError::VerificationFailed(format!(
            "Attachment metadata differs: {fixture_key}"
        )));
    }
    Ok(())
}

fn attachment_map_matches(
    map: &loro::LoroMap,
    expected: &PreparedAttachment,
    order: usize,
) -> bool {
    let mut entry_count = 0_usize;
    let mut ok = true;
    let expected_order = i64::try_from(order).unwrap_or(i64::MAX);
    let expected_len = i64::try_from(expected.intent.byte_length).unwrap_or(i64::MAX);
    map.for_each(|k, v| {
        entry_count += 1;
        match k {
            "name" => {
                if !matches!(v, ValueOrContainer::Value(LoroValue::String(s)) if *s == expected.intent.name)
                {
                    ok = false;
                }
            }
            "contentSha256" => {
                if !matches!(v, ValueOrContainer::Value(LoroValue::String(s)) if *s == expected.intent.content_sha256)
                {
                    ok = false;
                }
            }
            "byteLength" => {
                if !matches_exact_int(&v, expected_len) {
                    ok = false;
                }
            }
            "order" => {
                if !matches_exact_int(&v, expected_order) {
                    ok = false;
                }
            }
            "mimeType" => match (&expected.intent.mime_type, v) {
                (Some(exp_mime), ValueOrContainer::Value(LoroValue::String(s)))
                    if *s == *exp_mime => {}
                (None, ValueOrContainer::Value(LoroValue::Null)) => {}
                _ => ok = false,
            },
            _ => ok = false,
        }
    });
    let expected_keys = if expected.intent.mime_type.is_some() {
        5
    } else {
        4
    };
    ok && entry_count == expected_keys
}

#[allow(clippy::cast_precision_loss)]
fn matches_exact_int(val: &ValueOrContainer, expected: i64) -> bool {
    match val {
        ValueOrContainer::Value(LoroValue::I64(n)) => *n == expected,
        ValueOrContainer::Value(LoroValue::Double(f)) => {
            f.is_finite() && f.fract() == 0.0 && (*f - (expected as f64)).abs() == 0.0
        }
        _ => false,
    }
}

/// Verifies stored `rows` list in `doc` against `expected` rows and `writer_user_id`
/// (unique non-empty `@id`, `@createdBy == @updatedBy == writer_user_id`, valid
/// canonical ISO-8601 `@createdAt == @updatedAt`, exact field map match),
/// matching `verifySeedContent.ts::storedSeedRowsMatch`.
#[must_use]
pub fn stored_seed_rows_match(
    expected: &[OrderedFields],
    doc: &LoroDoc,
    writer_user_id: &str,
) -> bool {
    stored_seed_rows_match_with_relative_keys(expected, &[], doc, writer_user_id)
}

fn stored_seed_rows_match_with_relative_keys(
    expected: &[OrderedFields],
    relative_row_keys: &[String],
    doc: &LoroDoc,
    writer_user_id: &str,
) -> bool {
    let list = doc.get_list(DOCUMENT_ROWS_LIST_KEY);
    if list.len() != expected.len() {
        return false;
    }
    let projected_rows = list_document_rows(doc);
    if projected_rows.len() != expected.len() {
        return false;
    }
    let mut seen_ids = StringSet::new();
    for (index, exp_fields) in expected.iter().enumerate() {
        let Some(ValueOrContainer::Container(Container::Map(row_map))) = list.get(index) else {
            return false;
        };
        let mut id: Option<String> = None;
        let mut created_at: Option<String> = None;
        let mut created_by: Option<String> = None;
        let mut updated_at: Option<String> = None;
        let mut updated_by: Option<String> = None;
        let mut actual_fields = StringMap::new();
        let mut raw_valid = true;

        row_map.for_each(|k, v| {
            let ValueOrContainer::Value(LoroValue::String(s)) = v else {
                raw_valid = false;
                return;
            };
            match k {
                "@id" => id = Some((*s).clone()),
                "@createdAt" => created_at = Some((*s).clone()),
                "@createdBy" => created_by = Some((*s).clone()),
                "@updatedAt" => updated_at = Some((*s).clone()),
                "@updatedBy" => updated_by = Some((*s).clone()),
                other if other.starts_with('@') => raw_valid = false,
                other => {
                    actual_fields.insert(other.to_owned(), (*s).clone());
                }
            }
        });
        if !raw_valid {
            return false;
        }
        let (Some(id), Some(created_at), Some(created_by), Some(updated_at), Some(updated_by)) =
            (id, created_at, created_by, updated_at, updated_by)
        else {
            return false;
        };
        if id.is_empty()
            || !seen_ids.insert(id.clone())
            || created_by != writer_user_id
            || updated_by != writer_user_id
            || updated_at != created_at
            || !is_canonical_utc_iso_timestamp(&created_at)
        {
            return false;
        }
        let expected_map = exp_fields.to_string_map();
        if !row_fields_match(&actual_fields, &expected_map, relative_row_keys) {
            return false;
        }
        let Some(visible) = projected_rows.get(index) else {
            return false;
        };
        if visible.id != id
            || visible.created_by != created_by
            || visible.updated_by != updated_by
            || visible.created_at != created_at
            || visible.updated_at != updated_at
            || visible.fields != actual_fields
        {
            return false;
        }
    }
    true
}

pub(super) fn is_canonical_utc_iso_timestamp(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() != 24
        || bytes.get(10) != Some(&b'T')
        || bytes.get(19) != Some(&b'.')
        || bytes.get(23) != Some(&b'Z')
    {
        return false;
    }
    let Some(date_part) = value.get(0..10) else {
        return false;
    };
    let Some(hm) = value.get(11..16) else {
        return false;
    };
    let Some(sec_str) = value.get(17..19) else {
        return false;
    };
    let Some(ms_str) = value.get(20..23) else {
        return false;
    };
    bytes.get(16) == Some(&b':')
        && tearleads_client::persistence::calendar::is_valid_iso_calendar_date(date_part)
        && tearleads_client::persistence::calendar::is_valid_calendar_clock_time(hm)
        && sec_str.bytes().all(|b| b.is_ascii_digit())
        && sec_str.parse::<u32>().is_ok_and(|s| s <= 59)
        && ms_str.bytes().all(|b| b.is_ascii_digit())
}

/// Strictly verifies a stored [`LoroDoc`] against its expected Continuity
/// `fixture`, `prepared` attachments, `seedTag`, metadata, unformatted text
/// delta, structured fields, rows, and projector output, matching
/// `verifySeedContent.ts::checkDocument`.
///
/// # Errors
/// Returns [`SeedError::VerificationFailed`] on any mismatch or tampering.
pub fn check_document_content(
    fixture: &SeedDocument,
    prepared: &[PreparedAttachment],
    doc: &LoroDoc,
    writer_user_id: &str,
) -> Result<(), SeedError> {
    let expected_seed_tag = continuity_seed_tag(fixture, prepared);
    check_document_content_with_seed_tag(fixture, &expected_seed_tag, prepared, doc, writer_user_id)
}

/// Strictly verifies a stored [`LoroDoc`] against `fixture` while comparing
/// `content.seedTag` against an explicit `expected_seed_tag` (used when
/// collaborative member additions mutate text/fields/rows after the founding
/// `seedTag` was stamped).
///
/// # Errors
/// Returns [`SeedError::VerificationFailed`] on any mismatch or tampering.
pub fn check_document_content_with_seed_tag(
    fixture: &SeedDocument,
    expected_seed_tag: &str,
    prepared: &[PreparedAttachment],
    doc: &LoroDoc,
    writer_user_id: &str,
) -> Result<(), SeedError> {
    if fixture.key == "owner" {
        return super::verify_owner::check_owner_self_contact_content(
            fixture,
            expected_seed_tag,
            prepared,
            doc,
            writer_user_id,
        );
    }
    check_seed_roots(&fixture.key, doc)?;
    check_stored_attachments(&fixture.key, prepared, doc)?;

    if read_seed_tag(doc).as_deref() != Some(expected_seed_tag) {
        return Err(SeedError::VerificationFailed(format!(
            "Fixture content differs: {}",
            fixture.key
        )));
    }

    let expected_text = fixture.text.as_deref().unwrap_or("");
    if !text_delta_matches(expected_text, doc) {
        return Err(SeedError::VerificationFailed(format!(
            "Fixture content differs: {}",
            fixture.key
        )));
    }

    if !stored_metadata_matches(doc, &fixture.kind) {
        return Err(SeedError::VerificationFailed(format!(
            "Fixture content differs: {}",
            fixture.key
        )));
    }

    // Stored `fields` map must match fixture.fields 1-to-1 (no extra or non-string keys).
    let raw_fields = read_raw_structured_fields(doc);
    let expected_fields_map: tearleads_core::canonical::StringMap<RawFieldValue> = fixture
        .fields
        .as_ref()
        .map(|f| {
            tearleads_core::canonical::StringMap::from_pairs(
                f.iter()
                    .map(|(k, v)| (k.to_owned(), RawFieldValue::String(v.to_owned()))),
            )
        })
        .unwrap_or_default();
    if raw_fields != expected_fields_map {
        return Err(SeedError::VerificationFailed(format!(
            "Fixture content differs: {}",
            fixture.key
        )));
    }

    let expected_rows = fixture.rows.as_deref().unwrap_or(&[]);
    let rel_keys = fixture
        .relative_dates
        .as_ref()
        .map_or(&[][..], |r| r.row_keys.as_slice());
    if !stored_seed_rows_match_with_relative_keys(expected_rows, rel_keys, doc, writer_user_id) {
        return Err(SeedError::VerificationFailed(format!(
            "Fixture content differs: {}",
            fixture.key
        )));
    }

    let actual_kind = read_document_kind(doc);
    let actual_text = read_document_text(doc);
    let rows = to_projector_rows(&list_document_rows(doc));
    let actual_projected = project_document_state(&actual_kind, &actual_text, &raw_fields, &rows);
    let expected_projected =
        project_document_state(&fixture.kind, expected_text, &expected_fields_map, &rows);

    let attachments = list_document_attachments(doc);
    if !actual_projected.field_validation_issues.is_empty()
        || actual_projected.document_kind != fixture.kind
        || actual_projected.text != expected_text
        || actual_projected.structured_fields != expected_projected.structured_fields
        || attachments.len() != fixture.attachments.len()
    {
        return Err(SeedError::VerificationFailed(format!(
            "Fixture content differs: {}",
            fixture.key
        )));
    }

    for (index, att) in prepared.iter().enumerate() {
        let Some(slot) = attachments.get(index) else {
            return Err(SeedError::VerificationFailed(format!(
                "Attachment metadata differs: {} / {}",
                fixture.key, att.intent.name
            )));
        };
        if slot != &att.intent {
            return Err(SeedError::VerificationFailed(format!(
                "Attachment metadata differs: {} / {}",
                fixture.key, att.intent.name
            )));
        }
    }
    Ok(())
}

pub(super) fn stored_metadata_matches(doc: &LoroDoc, kind: &str) -> bool {
    let meta = doc.get_map(DOCUMENT_METADATA_MAP_KEY);
    let mut entries = 0_usize;
    let mut kind_ok = false;
    let mut schema_ok = false;
    let mut extra = false;
    meta.for_each(|k, v| {
        entries += 1;
        match k {
            "kind" => {
                if matches!(v, ValueOrContainer::Value(LoroValue::String(s)) if *s == kind) {
                    kind_ok = true;
                }
            }
            "schemaVersion" => {
                if matches_exact_int(&v, 1) {
                    schema_ok = true;
                }
            }
            _ => extra = true,
        }
    });
    if kind == "note" {
        entries == 0
    } else {
        !extra && entries == 2 && kind_ok && schema_ok
    }
}

fn row_fields_match(
    actual: &StringMap<String>,
    expected: &StringMap<String>,
    relative_row_keys: &[String],
) -> bool {
    if relative_row_keys.is_empty() {
        return actual == expected;
    }
    if actual.len() != expected.len() {
        return false;
    }
    for (k, exp_v) in expected {
        let Some(act_v) = actual.get(k) else {
            return false;
        };
        if relative_row_keys.iter().any(|rk| rk == k) {
            if !is_valid_relative_row_value(k, act_v) {
                return false;
            }
        } else if act_v != exp_v {
            return false;
        }
    }
    true
}

fn text_delta_matches(expected_text: &str, doc: &LoroDoc) -> bool {
    let delta = doc.get_text(DOCUMENT_TEXT_KEY).to_delta();
    if expected_text.is_empty() {
        delta.is_empty()
    } else {
        matches!(
            delta.as_slice(),
            [TextDelta::Insert { insert, attributes }]
                if insert == expected_text
                    && attributes.as_ref().is_none_or(std::collections::HashMap::is_empty)
        )
    }
}
