//! Folder and external-share decoders for Continuity `seed.json`.

use super::SeedError;
use super::ordered_json::OrderedJson;
use super::spec::{
    SeedExternalShare, SeedExternalShareFolder, SeedFileAddition, SeedFolder, SeedFolderAccess,
    SeedFolderFile, SeedFolderGrant, SeedFolderGrantSubject, SeedFolderNote, SeedNoteAddition,
};
use super::spec_decode::{
    decode_attachments_opt, decode_calendars_opt, decode_file, decode_note, decode_optional_rows,
    decode_ordered_fields,
};

fn decode_folder_notes(value: Option<&OrderedJson>) -> Result<Vec<SeedFolderNote>, SeedError> {
    let mut notes = Vec::new();
    let Some(arr) = value.and_then(OrderedJson::as_array) else {
        return Ok(notes);
    };
    for n in arr {
        let text = n
            .get("text")
            .and_then(OrderedJson::as_str)
            .ok_or_else(|| SeedError::InvalidSpec("folder note missing text".to_owned()))?
            .to_owned();
        let mut additions = Vec::new();
        if let Some(adds) = n.get("additions").and_then(OrderedJson::as_array) {
            for add in adds {
                additions.push(SeedNoteAddition {
                    author: add
                        .get("author")
                        .and_then(OrderedJson::as_str)
                        .unwrap_or_default()
                        .to_owned(),
                    text: add
                        .get("text")
                        .and_then(OrderedJson::as_str)
                        .unwrap_or_default()
                        .to_owned(),
                });
            }
        }
        notes.push(SeedFolderNote {
            id: n.get("id").and_then(OrderedJson::as_str).map(str::to_owned),
            text,
            additions,
            attachments: decode_attachments_opt(n.get("attachments"))?,
            favorite: n.get("favorite").and_then(OrderedJson::as_bool) == Some(true),
        });
    }
    Ok(notes)
}

fn decode_folder_files(value: Option<&OrderedJson>) -> Result<Vec<SeedFolderFile>, SeedError> {
    let mut files = Vec::new();
    let Some(arr) = value.and_then(OrderedJson::as_array) else {
        return Ok(files);
    };
    for f in arr {
        let file = decode_file(f)?;
        let mut additions = Vec::new();
        if let Some(adds) = f.get("additions").and_then(OrderedJson::as_array) {
            for add in adds {
                additions.push(SeedFileAddition {
                    author: add
                        .get("author")
                        .and_then(OrderedJson::as_str)
                        .unwrap_or_default()
                        .to_owned(),
                    fields: match add.get("fields") {
                        Some(fld) => Some(decode_ordered_fields(fld)?),
                        None => None,
                    },
                    rows: decode_optional_rows(add.get("rows"))?,
                });
            }
        }
        files.push(SeedFolderFile { file, additions });
    }
    Ok(files)
}

pub(super) fn decode_folder(value: &OrderedJson) -> Result<SeedFolder, SeedError> {
    let name = value
        .get("name")
        .and_then(OrderedJson::as_str)
        .ok_or_else(|| SeedError::InvalidSpec("folder missing name".to_owned()))?
        .to_owned();
    let mut grants = Vec::new();
    if let Some(arr) = value.get("grants").and_then(OrderedJson::as_array) {
        for g in arr {
            let subject = match (
                g.get("group").and_then(OrderedJson::as_str),
                g.get("user").and_then(OrderedJson::as_str),
            ) {
                (Some(group), None) => SeedFolderGrantSubject::Group(group.to_owned()),
                (None, Some(user)) => SeedFolderGrantSubject::User(user.to_owned()),
                _ => {
                    return Err(SeedError::InvalidSpec(
                        "folder grant must specify exactly one of group or user".to_owned(),
                    ));
                }
            };
            let access = match g.get("access").and_then(OrderedJson::as_str) {
                Some("read") => SeedFolderAccess::Read,
                Some("write") => SeedFolderAccess::Write,
                _ => {
                    return Err(SeedError::InvalidSpec(
                        "invalid folder grant access".to_owned(),
                    ));
                }
            };
            let granted_by = g
                .get("grantedBy")
                .and_then(OrderedJson::as_str)
                .map(str::to_owned);
            grants.push(SeedFolderGrant {
                subject,
                access,
                granted_by,
            });
        }
    }
    let notes = decode_folder_notes(value.get("notes"))?;
    let files = decode_folder_files(value.get("files"))?;
    let calendars = decode_calendars_opt(value.get("calendars"))?;
    let linked_documents = value
        .get("linkedDocuments")
        .and_then(OrderedJson::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(OrderedJson::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    let mut folders = Vec::new();
    if let Some(arr) = value.get("folders").and_then(OrderedJson::as_array) {
        for child in arr {
            folders.push(decode_folder(child)?);
        }
    }
    Ok(SeedFolder {
        name,
        icon: value
            .get("icon")
            .and_then(OrderedJson::as_str)
            .map(str::to_owned),
        favorite: value.get("favorite").and_then(OrderedJson::as_bool) == Some(true),
        grants,
        notes,
        files,
        calendars,
        linked_documents,
        primary_document: value
            .get("primaryDocument")
            .and_then(OrderedJson::as_str)
            .map(str::to_owned),
        folders,
    })
}

pub(super) fn decode_external_shares(
    value: Option<&OrderedJson>,
) -> Result<Vec<SeedExternalShare>, SeedError> {
    let mut shares = Vec::new();
    let Some(arr) = value.and_then(OrderedJson::as_array) else {
        return Ok(shares);
    };
    for share in arr {
        let mut folders = Vec::new();
        if let Some(f_arr) = share.get("folders").and_then(OrderedJson::as_array) {
            for f in f_arr {
                let access = match f.get("access").and_then(OrderedJson::as_str) {
                    Some("read") => SeedFolderAccess::Read,
                    Some("write") => SeedFolderAccess::Write,
                    _ => {
                        return Err(SeedError::InvalidSpec(
                            "invalid external share folder access".to_owned(),
                        ));
                    }
                };
                let mut notes = Vec::new();
                if let Some(n_arr) = f.get("notes").and_then(OrderedJson::as_array) {
                    for n in n_arr {
                        notes.push(decode_note(n)?);
                    }
                }
                let mut files = Vec::new();
                if let Some(fi_arr) = f.get("files").and_then(OrderedJson::as_array) {
                    for fi in fi_arr {
                        files.push(decode_file(fi)?);
                    }
                }
                folders.push(SeedExternalShareFolder {
                    name: f
                        .get("name")
                        .and_then(OrderedJson::as_str)
                        .unwrap_or_default()
                        .to_owned(),
                    icon: f
                        .get("icon")
                        .and_then(OrderedJson::as_str)
                        .map(str::to_owned),
                    access,
                    notes,
                    files,
                    calendars: decode_calendars_opt(f.get("calendars"))?,
                });
            }
        }
        shares.push(SeedExternalShare {
            owner: share
                .get("owner")
                .and_then(OrderedJson::as_str)
                .unwrap_or_default()
                .to_owned(),
            organization_name: share
                .get("organizationName")
                .and_then(OrderedJson::as_str)
                .unwrap_or_default()
                .to_owned(),
            folders,
        });
    }
    Ok(shares)
}
