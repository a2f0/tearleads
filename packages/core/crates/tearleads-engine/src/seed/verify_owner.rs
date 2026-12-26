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
    check_seed_roots, check_stored_attachments, is_canonical_utc_iso_timestamp,
    stored_metadata_matches,
};

/// Verifies a stored owner self-contact [`LoroDoc`] against `fixture`,
/// `expected_seed_tag`, and `prepared` attachments.
///
/// Accepts both a freshly seeded owner self-contact and an app-bootstrapped
/// `"You"` self-contact merged with `spec.owner` (preserving bootstrap
/// `userId` / `encapsulationPublicKey` fields when absent from `fixture`).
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
    check_stored_attachments(&fixture.key, prepared, doc)?;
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
    let expected_fields = fixture.fields.as_ref();
    if let Some(exp) = expected_fields {
        for (k, v) in exp.iter() {
            if raw_fields.get(k) != Some(&RawFieldValue::String(v.to_owned())) {
                return Err(SeedError::VerificationFailed(format!(
                    "Owner self-contact field '{k}' differs: {}",
                    fixture.key
                )));
            }
        }
    }
    for (k, v) in &raw_fields {
        let allowed_extra = matches!(k.as_str(), "userId" | "encapsulationPublicKey");
        let in_expected = expected_fields.is_some_and(|exp| exp.get(k).is_some());
        if !in_expected && !allowed_extra {
            return Err(SeedError::VerificationFailed(format!(
                "Unexpected owner self-contact field '{k}': {}",
                fixture.key
            )));
        }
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
            || row.created_by != writer_user_id
            || row.updated_by != writer_user_id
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
        if !actual_rows.iter().any(|r| r.fields == exp_map) {
            return Err(SeedError::VerificationFailed(format!(
                "Owner self-contact missing expected row: {}",
                fixture.key
            )));
        }
    }

    let proj_rows = to_projector_rows(&actual_rows);
    let projected = project_document_state("contact", "", &raw_fields, &proj_rows);
    let attachments = list_document_attachments(doc);
    if !projected.field_validation_issues.is_empty()
        || projected.document_kind != "contact"
        || attachments.len() != prepared.len()
    {
        return Err(SeedError::VerificationFailed(format!(
            "Owner self-contact projection differs: {}",
            fixture.key
        )));
    }
    for (index, att) in prepared.iter().enumerate() {
        if attachments.get(index) != Some(&att.intent) {
            return Err(SeedError::VerificationFailed(format!(
                "Attachment metadata differs: {} / {}",
                fixture.key, att.intent.name
            )));
        }
    }
    Ok(())
}
