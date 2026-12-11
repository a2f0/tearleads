//! Decoders turning validated [`OrderedJson`] trees into strongly-typed
//! [`super::spec::SeedSpec`] structs.

use zeroize::Zeroizing;

use super::SeedError;
use super::ordered_json::{OrderedFields, OrderedJson};
use super::spec::{
    CONTINUITY_SCHEMA_VERSION, SeedAttachment, SeedCalendar, SeedCalendarDateSpec,
    SeedCalendarEvent, SeedContact, SeedContactAvatar, SeedFile, SeedFileAddition, SeedFolder,
    SeedFolderAccess, SeedFolderFile, SeedFolderGrant, SeedFolderNote, SeedGroup,
    SeedManifestEntry, SeedNote, SeedNoteAddition, SeedSpec,
};

fn decode_ordered_fields(value: &OrderedJson) -> Result<OrderedFields, SeedError> {
    let entries = value
        .as_object()
        .ok_or_else(|| SeedError::InvalidSpec("expected string map object".to_owned()))?;
    let mut out = OrderedFields::new();
    for (k, v) in entries {
        let s = v
            .as_str()
            .ok_or_else(|| SeedError::InvalidSpec(format!("field '{k}' must be string")))?;
        out.insert(k.clone(), s.to_owned());
    }
    Ok(out)
}

fn decode_optional_rows(
    value: Option<&OrderedJson>,
) -> Result<Option<Vec<OrderedFields>>, SeedError> {
    let Some(arr_val) = value else {
        return Ok(None);
    };
    let arr = arr_val
        .as_array()
        .ok_or_else(|| SeedError::InvalidSpec("rows must be an array".to_owned()))?;
    let mut rows = Vec::with_capacity(arr.len());
    for row in arr {
        rows.push(decode_ordered_fields(row)?);
    }
    Ok(Some(rows))
}

fn decode_attachment(value: &OrderedJson) -> Result<SeedAttachment, SeedError> {
    let file = value
        .get("file")
        .and_then(OrderedJson::as_str)
        .ok_or_else(|| SeedError::InvalidSpec("attachment missing file".to_owned()))?
        .to_owned();
    let mime_type = value
        .get("mimeType")
        .and_then(OrderedJson::as_str)
        .ok_or_else(|| SeedError::InvalidSpec("attachment missing mimeType".to_owned()))?
        .to_owned();
    let slot = value
        .get("slot")
        .and_then(OrderedJson::as_str)
        .map(str::to_owned);
    let avatar = value.get("avatar").and_then(OrderedJson::as_bool) == Some(true);
    Ok(SeedAttachment {
        file,
        mime_type,
        slot,
        avatar,
    })
}

fn decode_file(value: &OrderedJson) -> Result<SeedFile, SeedError> {
    let kind = value
        .get("kind")
        .and_then(OrderedJson::as_str)
        .ok_or_else(|| SeedError::InvalidSpec("file missing kind".to_owned()))?
        .to_owned();
    let fields = match value.get("fields") {
        Some(f) => Some(decode_ordered_fields(f)?),
        None => None,
    };
    let att_arr = value
        .get("attachments")
        .and_then(OrderedJson::as_array)
        .ok_or_else(|| SeedError::InvalidSpec("file missing attachments".to_owned()))?;
    let mut attachments = Vec::with_capacity(att_arr.len());
    for att in att_arr {
        attachments.push(decode_attachment(att)?);
    }
    let rows = decode_optional_rows(value.get("rows"))?;
    let text = value
        .get("text")
        .and_then(OrderedJson::as_str)
        .map(str::to_owned);
    Ok(SeedFile {
        kind,
        fields,
        attachments,
        rows,
        text,
    })
}

fn decode_calendar_event(value: &OrderedJson) -> Result<SeedCalendarEvent, SeedError> {
    let title = value
        .get("title")
        .and_then(OrderedJson::as_str)
        .ok_or_else(|| SeedError::InvalidSpec("calendar event missing title".to_owned()))?
        .to_owned();
    let start_obj = value
        .get("start")
        .ok_or_else(|| SeedError::InvalidSpec("calendar event missing start".to_owned()))?;
    let start_kind = start_obj
        .get("kind")
        .and_then(OrderedJson::as_str)
        .ok_or_else(|| SeedError::InvalidSpec("calendar start missing kind".to_owned()))?;
    let opt_month_offset = start_obj
        .get("monthOffset")
        .and_then(OrderedJson::as_exact_i64)
        .and_then(|n| i32::try_from(n).ok());
    let start = match start_kind {
        "offsetDays" => {
            let days = start_obj
                .get("days")
                .and_then(OrderedJson::as_exact_i64)
                .and_then(|n| i32::try_from(n).ok())
                .ok_or_else(|| SeedError::InvalidSpec("invalid offsetDays.days".to_owned()))?;
            SeedCalendarDateSpec::OffsetDays { days }
        }
        "monthDay" => {
            let day = start_obj
                .get("day")
                .and_then(OrderedJson::as_exact_i64)
                .and_then(|n| u32::try_from(n).ok())
                .ok_or_else(|| SeedError::InvalidSpec("invalid monthDay.day".to_owned()))?;
            SeedCalendarDateSpec::MonthDay {
                day,
                month_offset: opt_month_offset,
            }
        }
        "firstWeekdayOfMonth" => {
            let weekday = start_obj
                .get("weekday")
                .and_then(OrderedJson::as_exact_i64)
                .and_then(|n| u32::try_from(n).ok())
                .ok_or_else(|| {
                    SeedError::InvalidSpec("invalid firstWeekdayOfMonth.weekday".to_owned())
                })?;
            SeedCalendarDateSpec::FirstWeekdayOfMonth {
                weekday,
                month_offset: opt_month_offset,
            }
        }
        other => {
            return Err(SeedError::InvalidSpec(format!(
                "unsupported calendar start kind: {other}"
            )));
        }
    };
    Ok(SeedCalendarEvent {
        title,
        start,
        duration_days: value
            .get("durationDays")
            .and_then(OrderedJson::as_exact_i64)
            .and_then(|n| u32::try_from(n).ok()),
        all_day: value.get("allDay").and_then(OrderedJson::as_bool),
        start_time: value
            .get("startTime")
            .and_then(OrderedJson::as_str)
            .map(str::to_owned),
        end_time: value
            .get("endTime")
            .and_then(OrderedJson::as_str)
            .map(str::to_owned),
        location: value
            .get("location")
            .and_then(OrderedJson::as_str)
            .map(str::to_owned),
        notes: value
            .get("notes")
            .and_then(OrderedJson::as_str)
            .map(str::to_owned),
        repeat: value
            .get("repeat")
            .and_then(OrderedJson::as_str)
            .map(str::to_owned),
        repeat_interval: value
            .get("repeatInterval")
            .and_then(OrderedJson::as_exact_i64)
            .and_then(|n| u32::try_from(n).ok()),
        raw_json: value.clone(),
    })
}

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
        notes.push(SeedFolderNote { text, additions });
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

fn decode_folder(value: &OrderedJson) -> Result<SeedFolder, SeedError> {
    let name = value
        .get("name")
        .and_then(OrderedJson::as_str)
        .ok_or_else(|| SeedError::InvalidSpec("folder missing name".to_owned()))?
        .to_owned();
    let mut grants = Vec::new();
    if let Some(arr) = value.get("grants").and_then(OrderedJson::as_array) {
        for g in arr {
            let group = g
                .get("group")
                .and_then(OrderedJson::as_str)
                .ok_or_else(|| SeedError::InvalidSpec("grant missing group".to_owned()))?
                .to_owned();
            let access = match g.get("access").and_then(OrderedJson::as_str) {
                Some("read") => SeedFolderAccess::Read,
                Some("write") => SeedFolderAccess::Write,
                _ => {
                    return Err(SeedError::InvalidSpec(
                        "invalid folder grant access".to_owned(),
                    ));
                }
            };
            grants.push(SeedFolderGrant { group, access });
        }
    }
    let notes = decode_folder_notes(value.get("notes"))?;
    let files = decode_folder_files(value.get("files"))?;
    let mut calendars = Vec::new();
    if let Some(arr) = value.get("calendars").and_then(OrderedJson::as_array) {
        for c in arr {
            let mut events = Vec::new();
            if let Some(ev_arr) = c.get("events").and_then(OrderedJson::as_array) {
                for ev in ev_arr {
                    events.push(decode_calendar_event(ev)?);
                }
            }
            calendars.push(SeedCalendar {
                name: c
                    .get("name")
                    .and_then(OrderedJson::as_str)
                    .unwrap_or_default()
                    .to_owned(),
                description: c
                    .get("description")
                    .and_then(OrderedJson::as_str)
                    .map(str::to_owned),
                color: c
                    .get("color")
                    .and_then(OrderedJson::as_str)
                    .unwrap_or_default()
                    .to_owned(),
                time_zone: c
                    .get("timeZone")
                    .and_then(OrderedJson::as_str)
                    .unwrap_or_default()
                    .to_owned(),
                events,
            });
        }
    }
    let mut folders = Vec::new();
    if let Some(arr) = value.get("folders").and_then(OrderedJson::as_array) {
        for child in arr {
            folders.push(decode_folder(child)?);
        }
    }
    Ok(SeedFolder {
        name,
        grants,
        notes,
        files,
        calendars,
        folders,
    })
}

pub(super) fn decode_seed_spec(root: &OrderedJson) -> Result<SeedSpec, SeedError> {
    let identity_seed_phrase = root
        .get("identitySeedPhrase")
        .and_then(OrderedJson::as_str)
        .ok_or_else(|| SeedError::InvalidSpec("missing identitySeedPhrase".to_owned()))?
        .to_owned();
    let mut contacts = Vec::new();
    if let Some(arr) = root.get("contacts").and_then(OrderedJson::as_array) {
        for c in arr {
            let id = c
                .get("id")
                .and_then(OrderedJson::as_str)
                .ok_or_else(|| SeedError::InvalidSpec("contact missing id".to_owned()))?
                .to_owned();
            let avatar = c.get("avatar").map(|av| SeedContactAvatar {
                file: av
                    .get("file")
                    .and_then(OrderedJson::as_str)
                    .unwrap_or_default()
                    .to_owned(),
                mime_type: av
                    .get("mimeType")
                    .and_then(OrderedJson::as_str)
                    .unwrap_or_default()
                    .to_owned(),
            });
            let fields = decode_ordered_fields(
                c.get("fields")
                    .ok_or_else(|| SeedError::InvalidSpec("contact missing fields".to_owned()))?,
            )?;
            let rows = decode_optional_rows(c.get("rows"))?;
            contacts.push(SeedContact {
                id,
                avatar,
                fields,
                rows,
            });
        }
    }
    let mut notes = Vec::new();
    if let Some(arr) = root.get("notes").and_then(OrderedJson::as_array) {
        for n in arr {
            notes.push(SeedNote {
                text: n
                    .get("text")
                    .and_then(OrderedJson::as_str)
                    .unwrap_or_default()
                    .to_owned(),
            });
        }
    }
    let mut files = Vec::new();
    if let Some(arr) = root.get("files").and_then(OrderedJson::as_array) {
        for f in arr {
            files.push(decode_file(f)?);
        }
    }
    let mut groups = Vec::new();
    if let Some(arr) = root.get("groups").and_then(OrderedJson::as_array) {
        for g in arr {
            let members = g
                .get("members")
                .and_then(OrderedJson::as_array)
                .map(|m| {
                    m.iter()
                        .filter_map(OrderedJson::as_str)
                        .map(str::to_owned)
                        .collect()
                })
                .unwrap_or_default();
            groups.push(SeedGroup {
                name: g
                    .get("name")
                    .and_then(OrderedJson::as_str)
                    .unwrap_or_default()
                    .to_owned(),
                members,
            });
        }
    }
    let mut folders = Vec::new();
    if let Some(arr) = root.get("folders").and_then(OrderedJson::as_array) {
        for folder in arr {
            folders.push(decode_folder(folder)?);
        }
    }
    Ok(SeedSpec {
        schema_version: CONTINUITY_SCHEMA_VERSION,
        identity_seed_phrase: Zeroizing::new(identity_seed_phrase),
        contacts,
        notes,
        files,
        groups,
        folders,
    })
}

pub(super) fn parse_manifest_entries(
    manifest: &OrderedJson,
) -> Result<Vec<SeedManifestEntry>, SeedError> {
    let files = manifest
        .get("files")
        .and_then(OrderedJson::as_array)
        .ok_or_else(|| SeedError::Asset("Invalid Continuity manifest file list".to_owned()))?;
    let mut entries = Vec::with_capacity(files.len());
    for item in files {
        if item.as_object().is_none() {
            return Err(SeedError::Asset(
                "Invalid Continuity manifest file list".to_owned(),
            ));
        }
        entries.push(SeedManifestEntry {
            path: item
                .get("path")
                .and_then(OrderedJson::as_str)
                .unwrap_or_default()
                .to_owned(),
            bytes: item
                .get("bytes")
                .and_then(OrderedJson::as_exact_i64)
                .and_then(|n| u64::try_from(n).ok())
                .unwrap_or(u64::MAX),
            sha256: item
                .get("sha256")
                .and_then(OrderedJson::as_str)
                .unwrap_or_default()
                .to_owned(),
        });
    }
    Ok(entries)
}
