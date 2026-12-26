//! Continuity v9 document projection helpers: contact/note/owner/Trash
//! projections and account-specific `todo_list` row resolution.

use super::SeedError;
use super::calendar_resolve::resolve_seed_todo_rows;
use super::documents::{
    AVATAR_PHOTO_FIELD, CONTACT_PHOTOS_SLOT_ID, CONTACT_PORTRAIT_SLOT_ID, OWNER_SEED_DOCUMENT_KEY,
    SeedDocument, SeedDocumentAttachment, seed_file_document,
};
use super::spec::{SeedAttachment, SeedContact, SeedFileAddition, SeedNote, SeedSpec};

/// Converts unslotted note attachments into [`SeedDocumentAttachment`] entries.
#[must_use]
pub fn unslotted_seed_attachments(attachments: &[SeedAttachment]) -> Vec<SeedDocumentAttachment> {
    attachments
        .iter()
        .map(|att| SeedDocumentAttachment {
            file: att.file.clone(),
            mime_type: att.mime_type.clone(),
            slot: None,
            avatar: att.avatar,
            multiple: None,
        })
        .collect()
}

/// Converts a [`SeedNote`] into a [`SeedDocument`] with key `key`.
#[must_use]
pub fn seed_note_document(note: &SeedNote, key: &str) -> SeedDocument {
    SeedDocument {
        id: note.id.clone(),
        key: key.to_owned(),
        kind: "note".to_owned(),
        text: Some(note.text.clone()),
        fields: None,
        rows: None,
        row_ids: Vec::new(),
        attachments: unslotted_seed_attachments(&note.attachments),
        favorite: note.favorite,
        relative_dates: None,
    }
}

/// Converts a [`SeedContact`] into a [`SeedDocument`] with avatar portrait,
/// optional gallery `photos` (`contact-photos`), and optional `extra_fields`.
#[must_use]
pub fn seed_contact_document(
    contact: &SeedContact,
    key: &str,
    extra_fields: &[(&str, String)],
) -> SeedDocument {
    let mut fields = contact.fields.clone();
    for (k, v) in extra_fields {
        fields.insert((*k).to_owned(), v.clone());
    }
    let mut attachments =
        Vec::with_capacity(usize::from(contact.avatar.is_some()) + contact.photos.len());
    if let Some(ref avatar) = contact.avatar {
        fields.insert(
            AVATAR_PHOTO_FIELD.to_owned(),
            CONTACT_PORTRAIT_SLOT_ID.to_owned(),
        );
        attachments.push(SeedDocumentAttachment {
            file: avatar.file.clone(),
            mime_type: avatar.mime_type.clone(),
            slot: Some(CONTACT_PORTRAIT_SLOT_ID.to_owned()),
            avatar: false,
            multiple: None,
        });
    }
    for photo in &contact.photos {
        attachments.push(SeedDocumentAttachment {
            file: photo.file.clone(),
            mime_type: photo.mime_type.clone(),
            slot: Some(CONTACT_PHOTOS_SLOT_ID.to_owned()),
            avatar: false,
            multiple: Some(true),
        });
    }
    SeedDocument {
        id: Some(contact.id.clone()),
        key: key.to_owned(),
        kind: "contact".to_owned(),
        text: None,
        fields: Some(fields),
        rows: contact.rows.clone(),
        row_ids: Vec::new(),
        attachments,
        favorite: false,
        relative_dates: None,
    }
}

/// Builds the owner's self-contact [`SeedDocument`] (`isSelf: "1"`) when
/// `spec.owner` is present.
#[must_use]
pub fn owner_seed_document(
    spec: &SeedSpec,
    writer_user_id: Option<&str>,
    encapsulation_public_key_b64: Option<&str>,
) -> Option<SeedDocument> {
    let owner = spec.owner.as_ref()?;
    let mut extra = vec![("isSelf", "1".to_owned())];
    if let Some(uid) = writer_user_id.filter(|s| !s.trim().is_empty()) {
        extra.push(("userId", uid.to_owned()));
    }
    if let Some(pk) = encapsulation_public_key_b64.filter(|s| !s.trim().is_empty()) {
        extra.push(("encapsulationPublicKey", pk.to_owned()));
    }
    Some(seed_contact_document(
        owner,
        OWNER_SEED_DOCUMENT_KEY,
        &extra,
    ))
}

/// Converts `spec.trash` notes and files into positional [`SeedDocument`] entries.
///
/// # Errors
/// Returns [`SeedError::InvalidSpec`] if any trashed file has invalid slots or tracker rows.
pub fn trash_seed_documents(spec: &SeedSpec) -> Result<Vec<SeedDocument>, SeedError> {
    let Some(ref trash) = spec.trash else {
        return Ok(Vec::new());
    };
    let mut docs = Vec::with_capacity(trash.notes.len() + trash.files.len());
    for (idx, note) in trash.notes.iter().enumerate() {
        docs.push(seed_note_document(note, &format!("trash/note/{idx}")));
    }
    for (idx, file) in trash.files.iter().enumerate() {
        docs.push(seed_file_document(file, &format!("trash/file/{idx}"))?);
    }
    Ok(docs)
}

/// Resolves account-specific `todo_list` row metadata (`id`, `parentRef`,
/// `assigneeContact`, `dueOffsetDays`) on `doc`. Non-`todo_list` documents
/// are returned unchanged.
///
/// # Errors
/// Returns [`SeedError::InvalidSpec`] if any relative date fails to resolve.
pub fn resolve_seed_document_for_account(
    doc: &SeedDocument,
    document_id: &str,
    reference_date: &str,
    resolve_assignee: &dyn Fn(&str) -> Option<String>,
) -> Result<SeedDocument, SeedError> {
    if doc.kind != "todo_list" {
        return Ok(doc.clone());
    }
    let Some(ref raw_rows) = doc.rows else {
        return Ok(doc.clone());
    };
    let (resolved_rows, row_ids) =
        resolve_seed_todo_rows(raw_rows, document_id, reference_date, resolve_assignee)?;
    let mut next = doc.clone();
    next.rows = Some(resolved_rows);
    next.row_ids = row_ids;
    Ok(next)
}

/// Resolves account-specific `todo_list` row metadata on a [`SeedFileAddition`].
/// Non-`todo_list` additions are returned with empty explicit row IDs.
///
/// # Errors
/// Returns [`SeedError::InvalidSpec`] if any relative date fails to resolve.
pub fn resolve_file_addition_for_account(
    kind: &str,
    addition: &SeedFileAddition,
    document_id: &str,
    reference_date: &str,
    resolve_assignee: &dyn Fn(&str) -> Option<String>,
) -> Result<(SeedFileAddition, Vec<Option<String>>), SeedError> {
    if kind != "todo_list" {
        return Ok((addition.clone(), Vec::new()));
    }
    let Some(ref raw_rows) = addition.rows else {
        return Ok((addition.clone(), Vec::new()));
    };
    let (resolved_rows, row_ids) =
        resolve_seed_todo_rows(raw_rows, document_id, reference_date, resolve_assignee)?;
    Ok((
        SeedFileAddition {
            author: addition.author.clone(),
            fields: addition.fields.clone(),
            rows: Some(resolved_rows),
        },
        row_ids,
    ))
}
