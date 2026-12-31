//! Strict content verification for Continuity `spec.owner` self-contacts
//! (`self_contact_v1_<fingerprint>`), supporting both freshly seeded owner
//! contacts and pre-existing app-bootstrapped `"You"` self-contacts merged
//! with `spec.owner`.

use loro::LoroDoc;
use tearleads_client::ports::StoragePort;
use tearleads_client::projectors::{RawFieldValue, project_document_state};
use tearleads_client::repos::attachments::list_attachment_blob_projections;
use tearleads_client::repos::documents::{
    DocumentRecord, find_document_by_server_id, get_document, get_document_projection,
    list_document_container_links,
};
use tearleads_core::canonical::{StringMap, StringSet};

use crate::blobs::BlobStorePort;
use crate::crdt::document_shape::{
    list_document_attachments, list_document_rows, read_document_kind, read_document_text,
    read_raw_structured_fields, read_seed_tag, to_projector_rows,
};

use super::SeedError;
use super::documents::{PreparedAttachment, SeedDocument};
use super::owner_merge::{OWNER_SEEDED_FIELDS_KEY, OWNER_SEEDED_ROWS_KEY, read_owner_seeded_set};
use super::verify::{VerifySeedReport, verify_seed_bytes};
use super::verify_content::{
    check_seed_roots, is_canonical_utc_iso_timestamp, stored_metadata_matches,
};

/// Verifies a stored owner self-contact [`LoroDoc`] against `fixture`,
/// `expected_seed_tag`, and `prepared` attachments.
///
/// Accepts a freshly seeded owner self-contact, an app-bootstrapped `"You"`
/// self-contact merged with `spec.owner`, and user customisations (preserving
/// customised fields/rows/attachments as well as deliberately cleared fields,
/// deleted rows, and removed portraits tracked by synced `seededOwner*` markers)
/// while enforcing `isSelf=1`, valid field/row/attachment metadata, and clean
/// contact projection.
///
/// # Errors
/// Returns [`SeedError::VerificationFailed`] if any owner root, `seedTag`,
/// required field, row attribution/presence, attachment metadata, or projector
/// check fails.
pub(super) fn check_owner_self_contact_content(
    fixture: &SeedDocument,
    expected_seed_tag: &str,
    prepared: &[PreparedAttachment],
    doc: &LoroDoc,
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
    let seeded_fields = read_owner_seeded_set(doc, OWNER_SEEDED_FIELDS_KEY);
    if let Some(exp) = fixture.fields.as_ref() {
        for (k, v) in exp.iter() {
            let actual = match raw_fields.get(k) {
                Some(RawFieldValue::String(s)) => Some(s.trim()),
                Some(_) => {
                    return Err(SeedError::VerificationFailed(format!(
                        "Non-string owner self-contact field '{k}': {}",
                        fixture.key
                    )));
                }
                None => None,
            };
            if k == "firstName" && actual == Some("You") {
                return Err(SeedError::VerificationFailed(format!(
                    "Owner self-contact field '{k}' unpopulated: {}",
                    fixture.key
                )));
            }
            if k != "isSelf" && seeded_fields.contains(k) {
                continue;
            }
            if !v.trim().is_empty() && actual.is_none_or(str::is_empty) {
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
    let expected_rows = fixture.rows.as_deref().unwrap_or(&[]);
    if !expected_rows.is_empty() {
        let seeded_rows = read_owner_seeded_set(doc, OWNER_SEEDED_ROWS_KEY);
        if seeded_rows.is_empty() && actual_rows.len() < expected_rows.len() {
            return Err(SeedError::VerificationFailed(format!(
                "Owner self-contact missing expected rows: {}",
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
    // Verify metadata for every seeded photo still present on the owner
    // self-contact; photos deliberately removed by the user are allowed to be
    // absent while preserving any remaining seeded and user-added photos.
    for att in prepared {
        if let Some(stored) = attachments
            .iter()
            .find(|stored| stored.slot_id == att.intent.slot_id)
            && (stored.name != att.intent.name
                || stored.mime_type != att.intent.mime_type
                || stored.byte_length != att.intent.byte_length
                || stored.content_sha256 != att.intent.content_sha256)
        {
            return Err(SeedError::VerificationFailed(format!(
                "Attachment metadata differs: {fixture_key} / {}",
                att.intent.name
            )));
        }
    }
    Ok(())
}

#[derive(Clone, Copy)]
pub(super) struct LocalAttachmentVerifyTarget<'a> {
    pub(super) local_id: &'a str,
    pub(super) fixture_key: &'a str,
    pub(super) is_owner: bool,
    pub(super) allow_unhydrated_remote_blobs: bool,
}

/// Verifies local active attachment blob projections and plaintext bytes for a
/// seeded document, skipping owner photo slots the user removed from `doc` and
/// unhydrated remote owner blobs pending normal hydration.
pub(super) fn verify_local_document_attachments<S, B>(
    storage: &mut S,
    blob_store: &mut B,
    target: LocalAttachmentVerifyTarget<'_>,
    prepared: &[PreparedAttachment],
    doc: &LoroDoc,
    report: &mut VerifySeedReport,
) -> Result<(), SeedError>
where
    S: StoragePort + ?Sized,
    B: BlobStorePort + ?Sized,
{
    let held = list_attachment_blob_projections(storage, target.local_id)?;
    let by_slot = StringMap::from_pairs(
        held.iter()
            .filter(|r| r.detached_at.is_none())
            .map(|r| (r.slot_id.clone(), r)),
    );
    let doc_slots: StringSet = if target.is_owner {
        list_document_attachments(doc)
            .into_iter()
            .map(|a| a.slot_id)
            .collect()
    } else {
        StringSet::new()
    };
    for att in prepared {
        if target.is_owner && !doc_slots.contains(att.intent.slot_id.as_str()) {
            continue;
        }
        let label = format!("{} / {}", target.fixture_key, att.intent.name);
        let Some(&rec) = by_slot.get(att.intent.slot_id.as_str()) else {
            if target.allow_unhydrated_remote_blobs {
                continue;
            }
            return Err(SeedError::VerificationFailed(format!(
                "Missing attachment projection: {label}"
            )));
        };
        let Some(source) = blob_store.open_byte_source(&rec.storage_key)? else {
            return Err(SeedError::VerificationFailed(format!(
                "Missing attachment bytes: {label}"
            )));
        };
        verify_seed_bytes(&*source, &att.bytes, &label)?;
        report.attachments_verified += 1;
        report.plaintext_bytes_verified += att.intent.byte_length;
    }
    Ok(())
}

/// Resolves a locally seeded fixture row, preferring server-ID lookup (which
/// second devices list under UUID `local_id`) and accepting both synced
/// (`document_id == Some(expected_doc_id)`) and device-first (`document_id == None`)
/// rows while rejecting mismatched server IDs.
pub(super) fn resolve_local_fixture_row<S: StoragePort + ?Sized>(
    storage: &mut S,
    preferred_local_id: &str,
    expected_doc_id: &str,
    fixture_key: &str,
) -> Result<DocumentRecord, SeedError> {
    let doc_row = match find_document_by_server_id(storage, "documents", expected_doc_id)? {
        Some(doc) => Some(doc),
        None => get_document(storage, "documents", preferred_local_id)?,
    }
    .ok_or_else(|| SeedError::VerificationFailed(format!("Missing fixture: {fixture_key}")))?;
    let valid_doc_id =
        doc_row.document_id.as_deref() == Some(expected_doc_id) || doc_row.document_id.is_none();
    if !valid_doc_id {
        return Err(SeedError::VerificationFailed(format!(
            "Document ID mismatch: {fixture_key}"
        )));
    }
    Ok(doc_row)
}

pub(super) fn assert_local_seed_placement<S: StoragePort + ?Sized>(
    storage: &mut S,
    doc_row: &DocumentRecord,
    link_key: &str,
    expected_folder: &str,
    fixture_key: &str,
) -> Result<(), SeedError> {
    let proj = get_document_projection(storage, &doc_row.local_id)?.ok_or_else(|| {
        SeedError::VerificationFailed(format!("Missing projection: {fixture_key}"))
    })?;
    let discovered_in = proj.container_id.as_deref().unwrap_or("");
    let links = list_document_container_links(storage, link_key)?;
    let placement_ok = if doc_row.document_id.is_none() && links.is_empty() {
        discovered_in == expected_folder
    } else {
        super::verify::has_seed_placement(&links, discovered_in, expected_folder)
    };
    if !placement_ok {
        return Err(SeedError::VerificationFailed(format!(
            "Could not verify seed creator and placement: {fixture_key}"
        )));
    }
    Ok(())
}
