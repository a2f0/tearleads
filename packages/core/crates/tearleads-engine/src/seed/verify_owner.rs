//! Strict content verification for Continuity `spec.owner` self-contacts
//! (`self_contact_v1_<fingerprint>`), supporting both freshly seeded owner
//! contacts and pre-existing app-bootstrapped `"You"` self-contacts merged
//! with `spec.owner`.

use loro::LoroDoc;
use tearleads_client::projectors::{RawFieldValue, project_document_state};
use tearleads_core::canonical::StringSet;

use crate::crdt::document_shape::{
    list_document_attachments, list_document_rows, read_document_kind, read_document_text,
    read_raw_structured_fields, read_seed_tag, to_projector_rows,
};

use super::SeedError;
use super::documents::{PreparedAttachment, SeedDocument};
use super::verify_content::{
    check_seed_roots, is_canonical_utc_iso_timestamp, stored_metadata_matches,
};

/// Verifies a stored owner self-contact [`LoroDoc`] against `fixture`,
/// `expected_seed_tag`, and `prepared` attachments.
///
/// Accepts a freshly seeded owner self-contact, an app-bootstrapped `"You"`
/// self-contact merged with `spec.owner`, and a user-customised self-contact
/// preserving pre-existing non-empty fields, extra fields, and extra user
/// attachments while ensuring every fixture field, row, and attachment is present.
///
/// # Errors
/// Returns [`SeedError::VerificationFailed`] if any owner field, row,
/// attachment, root, or projector check fails.
pub(super) fn check_owner_self_contact_content(
    fixture: &SeedDocument,
    expected_seed_tag: &str,
    prepared: &[PreparedAttachment],
    doc: &LoroDoc,
    writer_user_id: &str,
) -> Result<(), SeedError> {
    check_seed_roots(&fixture.key, doc)?;
    if read_seed_tag(doc).as_deref() != Some(expected_seed_tag)
        || read_document_kind(doc) != "contact"
        || !stored_metadata_matches(doc, "contact")
        || !read_document_text(doc).is_empty()
    {
        return Err(SeedError::VerificationFailed(format!(
            "Fixture content differs: {}",
            fixture.key
        )));
    }

    let raw_fields = read_raw_structured_fields(doc);
    if raw_fields.get("isSelf") != Some(&RawFieldValue::String("1".to_owned())) {
        return Err(SeedError::VerificationFailed(format!(
            "Owner self-contact missing isSelf=1: {}",
            fixture.key
        )));
    }
    if let Some(exp) = fixture.fields.as_ref() {
        for (k, v) in exp.iter() {
            let Some(RawFieldValue::String(actual)) = raw_fields.get(k) else {
                return Err(SeedError::VerificationFailed(format!(
                    "Owner self-contact field '{k}' missing: {}",
                    fixture.key
                )));
            };
            let trimmed = actual.trim();
            if !v.trim().is_empty()
                && (trimmed.is_empty() || (k == "firstName" && trimmed == "You"))
            {
                return Err(SeedError::VerificationFailed(format!(
                    "Owner self-contact field '{k}' unpopulated: {}",
                    fixture.key
                )));
            }
        }
    }
    for (k, v) in &raw_fields {
        if !matches!(v, RawFieldValue::String(_)) {
            return Err(SeedError::VerificationFailed(format!(
                "Non-string owner self-contact field '{k}': {}",
                fixture.key
            )));
        }
    }

    let expected_rows = fixture.rows.as_deref().unwrap_or(&[]);
    let actual_rows = list_document_rows(doc);
    let mut seen_ids = StringSet::new();
    for row in &actual_rows {
        if row.id.is_empty()
            || !seen_ids.insert(row.id.clone())
            || row.created_by.is_empty()
            || row.updated_by.is_empty()
            || !is_canonical_utc_iso_timestamp(&row.created_at)
            || !is_canonical_utc_iso_timestamp(&row.updated_at)
        {
            return Err(SeedError::VerificationFailed(format!(
                "Owner self-contact row attribution invalid: {}",
                fixture.key
            )));
        }
    }
    for exp_row in expected_rows {
        let exp_map = exp_row.to_string_map();
        if !actual_rows.iter().any(|r| {
            r.fields == exp_map && r.created_by == writer_user_id && r.updated_by == writer_user_id
        }) {
            return Err(SeedError::VerificationFailed(format!(
                "Owner self-contact missing expected row: {}",
                fixture.key
            )));
        }
    }

    let proj_rows = to_projector_rows(&actual_rows);
    let projected = project_document_state("contact", "", &raw_fields, &proj_rows);
    if !projected.field_validation_issues.is_empty() || projected.document_kind != "contact" {
        return Err(SeedError::VerificationFailed(format!(
            "Owner self-contact projection differs: {}",
            fixture.key
        )));
    }
    check_owner_attachments(&fixture.key, prepared, doc)
}

fn check_owner_attachments(
    fixture_key: &str,
    prepared: &[PreparedAttachment],
    doc: &LoroDoc,
) -> Result<(), SeedError> {
    let attachments = list_document_attachments(doc);
    for att in &attachments {
        if att.slot_id.is_empty()
            || att.name.is_empty()
            || att.mime_type.as_deref().is_none_or(str::is_empty)
            || att.content_sha256.is_empty()
        {
            return Err(SeedError::VerificationFailed(format!(
                "Invalid owner attachment metadata: {fixture_key}"
            )));
        }
    }
    for att in prepared {
        if !attachments
            .iter()
            .any(|stored| stored.slot_id == att.intent.slot_id)
        {
            return Err(SeedError::VerificationFailed(format!(
                "Attachment metadata differs: {fixture_key} / {}",
                att.intent.name
            )));
        }
    }
    Ok(())
}
