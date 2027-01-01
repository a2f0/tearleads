//! Folder and external-share decoders for Continuity `seed.json`.

use super::SeedError;
use super::ordered_json::OrderedJson;
use super::spec::{
    SeedExternalShare, SeedExternalShareFolder, SeedFileAddition, SeedFolder, SeedFolderFile,
    SeedFolderGrant, SeedFolderGrantSubject, SeedFolderNote, SeedNoteAddition,
};
use super::spec_decode::{
    decode_attachment, decode_calendar, decode_file, decode_note, decode_ordered_fields,
    decode_rows,
};
use super::spec_fields::{
    folder_access, is_true, list, optional, required_text, text, text_or_empty, texts,
};

fn decode_note_addition(value: &OrderedJson) -> SeedNoteAddition {
    SeedNoteAddition {
        author: text_or_empty(value, "author"),
        text: text_or_empty(value, "text"),
    }
}

fn decode_folder_note(value: &OrderedJson) -> Result<SeedFolderNote, SeedError> {
    Ok(SeedFolderNote {
        id: text(value, "id"),
        text: required_text(value, "text", "folder note missing text")?,
        additions: list(value, "additions", |added| Ok(decode_note_addition(added)))?,
        attachments: list(value, "attachments", decode_attachment)?,
        favorite: is_true(value, "favorite"),
    })
}

fn decode_file_addition(value: &OrderedJson) -> Result<SeedFileAddition, SeedError> {
    Ok(SeedFileAddition {
        author: text_or_empty(value, "author"),
        fields: optional(value, "fields", decode_ordered_fields)?,
        rows: optional(value, "rows", decode_rows)?,
    })
}

fn decode_folder_file(value: &OrderedJson) -> Result<SeedFolderFile, SeedError> {
    Ok(SeedFolderFile {
        file: decode_file(value)?,
        additions: list(value, "additions", decode_file_addition)?,
    })
}

fn decode_grant(value: &OrderedJson) -> Result<SeedFolderGrant, SeedError> {
    let subject = match (text(value, "group"), text(value, "user")) {
        (Some(group), None) => SeedFolderGrantSubject::Group(group),
        (None, Some(user)) => SeedFolderGrantSubject::User(user),
        _ => {
            return Err(SeedError::InvalidSpec(
                "folder grant must specify exactly one of group or user".to_owned(),
            ));
        }
    };
    Ok(SeedFolderGrant {
        subject,
        access: folder_access(value, "invalid folder grant access")?,
        granted_by: text(value, "grantedBy"),
    })
}

pub(super) fn decode_folder(value: &OrderedJson) -> Result<SeedFolder, SeedError> {
    Ok(SeedFolder {
        name: required_text(value, "name", "folder missing name")?,
        icon: text(value, "icon"),
        favorite: is_true(value, "favorite"),
        grants: list(value, "grants", decode_grant)?,
        notes: list(value, "notes", decode_folder_note)?,
        files: list(value, "files", decode_folder_file)?,
        calendars: list(value, "calendars", decode_calendar)?,
        linked_documents: texts(value, "linkedDocuments"),
        primary_document: text(value, "primaryDocument"),
        folders: list(value, "folders", decode_folder)?,
    })
}

fn decode_shared_folder(value: &OrderedJson) -> Result<SeedExternalShareFolder, SeedError> {
    Ok(SeedExternalShareFolder {
        name: text_or_empty(value, "name"),
        icon: text(value, "icon"),
        access: folder_access(value, "invalid external share folder access")?,
        notes: list(value, "notes", decode_note)?,
        files: list(value, "files", decode_file)?,
        calendars: list(value, "calendars", decode_calendar)?,
    })
}

pub(super) fn decode_external_share(value: &OrderedJson) -> Result<SeedExternalShare, SeedError> {
    Ok(SeedExternalShare {
        owner: text_or_empty(value, "owner"),
        organization_name: text_or_empty(value, "organizationName"),
        folders: list(value, "folders", decode_shared_folder)?,
    })
}
