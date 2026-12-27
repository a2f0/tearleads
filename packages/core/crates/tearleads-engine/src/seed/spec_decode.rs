//! Decoders turning validated [`OrderedJson`] trees into strongly-typed
//! [`super::spec::SeedSpec`] structs.

use zeroize::Zeroizing;

use super::SeedError;
use super::ordered_json::{OrderedFields, OrderedJson};
use super::spec::{
    CONTINUITY_SCHEMA_VERSION, SeedAttachment, SeedCalendar, SeedCalendarAddition,
    SeedCalendarDateSpec, SeedCalendarEvent, SeedContact, SeedContactAvatar, SeedFile, SeedGroup,
    SeedManifestEntry, SeedNote, SeedSpec, SeedTrash,
};
use super::spec_decode_folders::{decode_external_shares, decode_folder};

pub(super) fn decode_ordered_fields(value: &OrderedJson) -> Result<OrderedFields, SeedError> {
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

pub(super) fn decode_optional_rows(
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

pub(super) fn decode_attachments_opt(
    value: Option<&OrderedJson>,
) -> Result<Vec<SeedAttachment>, SeedError> {
    let Some(att_arr) = value.and_then(OrderedJson::as_array) else {
        return Ok(Vec::new());
    };
    let mut attachments = Vec::with_capacity(att_arr.len());
    for att in att_arr {
        attachments.push(decode_attachment(att)?);
    }
    Ok(attachments)
}

pub(super) fn decode_note(value: &OrderedJson) -> Result<SeedNote, SeedError> {
    Ok(SeedNote {
        id: value
            .get("id")
            .and_then(OrderedJson::as_str)
            .map(str::to_owned),
        text: value
            .get("text")
            .and_then(OrderedJson::as_str)
            .unwrap_or_default()
            .to_owned(),
        attachments: decode_attachments_opt(value.get("attachments"))?,
        favorite: value.get("favorite").and_then(OrderedJson::as_bool) == Some(true),
    })
}

fn decode_contact(c: &OrderedJson) -> Result<SeedContact, SeedError> {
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
    let mut photos = Vec::new();
    if let Some(arr) = c.get("photos").and_then(OrderedJson::as_array) {
        for ph in arr {
            photos.push(SeedContactAvatar {
                file: ph
                    .get("file")
                    .and_then(OrderedJson::as_str)
                    .unwrap_or_default()
                    .to_owned(),
                mime_type: ph
                    .get("mimeType")
                    .and_then(OrderedJson::as_str)
                    .unwrap_or_default()
                    .to_owned(),
            });
        }
    }
    let fields = decode_ordered_fields(
        c.get("fields")
            .ok_or_else(|| SeedError::InvalidSpec("contact missing fields".to_owned()))?,
    )?;
    let rows = decode_optional_rows(c.get("rows"))?;
    Ok(SeedContact {
        id,
        avatar,
        photos,
        fields,
        rows,
    })
}

pub(super) fn decode_file(value: &OrderedJson) -> Result<SeedFile, SeedError> {
    let id = value
        .get("id")
        .and_then(OrderedJson::as_str)
        .map(str::to_owned);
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
    let favorite = value.get("favorite").and_then(OrderedJson::as_bool) == Some(true);
    Ok(SeedFile {
        id,
        kind,
        fields,
        attachments,
        rows,
        text,
        favorite,
    })
}

fn decode_date_spec(spec_obj: &OrderedJson) -> Result<SeedCalendarDateSpec, SeedError> {
    let spec_kind = spec_obj
        .get("kind")
        .and_then(OrderedJson::as_str)
        .ok_or_else(|| SeedError::InvalidSpec("calendar date spec missing kind".to_owned()))?;
    let opt_month_offset = spec_obj
        .get("monthOffset")
        .and_then(OrderedJson::as_exact_i64)
        .and_then(|n| i32::try_from(n).ok());
    match spec_kind {
        "offsetDays" => {
            let days = spec_obj
                .get("days")
                .and_then(OrderedJson::as_exact_i64)
                .and_then(|n| i32::try_from(n).ok())
                .ok_or_else(|| SeedError::InvalidSpec("invalid offsetDays.days".to_owned()))?;
            Ok(SeedCalendarDateSpec::OffsetDays { days })
        }
        "monthDay" => {
            let day = spec_obj
                .get("day")
                .and_then(OrderedJson::as_exact_i64)
                .and_then(|n| u32::try_from(n).ok())
                .ok_or_else(|| SeedError::InvalidSpec("invalid monthDay.day".to_owned()))?;
            Ok(SeedCalendarDateSpec::MonthDay {
                day,
                month_offset: opt_month_offset,
            })
        }
        "firstWeekdayOfMonth" => {
            let weekday = spec_obj
                .get("weekday")
                .and_then(OrderedJson::as_exact_i64)
                .and_then(|n| u32::try_from(n).ok())
                .ok_or_else(|| {
                    SeedError::InvalidSpec("invalid firstWeekdayOfMonth.weekday".to_owned())
                })?;
            Ok(SeedCalendarDateSpec::FirstWeekdayOfMonth {
                weekday,
                month_offset: opt_month_offset,
            })
        }
        other => Err(SeedError::InvalidSpec(format!(
            "unsupported calendar date spec kind: {other}"
        ))),
    }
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
    let start = decode_date_spec(start_obj)?;
    let mut exdates = Vec::new();
    if let Some(ex_arr) = value.get("exdates").and_then(OrderedJson::as_array) {
        for ex in ex_arr {
            exdates.push(decode_date_spec(ex)?);
        }
    }
    let repeat_until = match value.get("repeatUntil") {
        Some(u) => Some(decode_date_spec(u)?),
        None => None,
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
        exdates,
        repeat_until,
        raw_json: value.clone(),
    })
}

pub(super) fn decode_calendars_opt(
    value: Option<&OrderedJson>,
) -> Result<Vec<SeedCalendar>, SeedError> {
    let mut calendars = Vec::new();
    let Some(arr) = value.and_then(OrderedJson::as_array) else {
        return Ok(calendars);
    };
    for c in arr {
        let mut events = Vec::new();
        if let Some(ev_arr) = c.get("events").and_then(OrderedJson::as_array) {
            for ev in ev_arr {
                events.push(decode_calendar_event(ev)?);
            }
        }
        let mut additions = Vec::new();
        if let Some(add_arr) = c.get("additions").and_then(OrderedJson::as_array) {
            for add in add_arr {
                let mut add_events = Vec::new();
                if let Some(ev_arr) = add.get("events").and_then(OrderedJson::as_array) {
                    for ev in ev_arr {
                        add_events.push(decode_calendar_event(ev)?);
                    }
                }
                additions.push(SeedCalendarAddition {
                    author: add
                        .get("author")
                        .and_then(OrderedJson::as_str)
                        .unwrap_or_default()
                        .to_owned(),
                    events: add_events,
                });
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
            additions,
        });
    }
    Ok(calendars)
}

pub(super) fn decode_seed_spec(root: &OrderedJson) -> Result<SeedSpec, SeedError> {
    let identity_seed_phrase = root
        .get("identitySeedPhrase")
        .and_then(OrderedJson::as_str)
        .ok_or_else(|| SeedError::InvalidSpec("missing identitySeedPhrase".to_owned()))?
        .to_owned();
    let organization_name = root
        .get("organizationName")
        .and_then(OrderedJson::as_str)
        .map(str::to_owned);
    let owner = match root.get("owner") {
        Some(o) => Some(decode_contact(o)?),
        None => None,
    };
    let mut contacts = Vec::new();
    if let Some(arr) = root.get("contacts").and_then(OrderedJson::as_array) {
        for c in arr {
            contacts.push(decode_contact(c)?);
        }
    }
    let mut notes = Vec::new();
    if let Some(arr) = root.get("notes").and_then(OrderedJson::as_array) {
        for n in arr {
            notes.push(decode_note(n)?);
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
    let admins = root
        .get("admins")
        .and_then(OrderedJson::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(OrderedJson::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    let mut folders = Vec::new();
    if let Some(arr) = root.get("folders").and_then(OrderedJson::as_array) {
        for folder in arr {
            folders.push(decode_folder(folder)?);
        }
    }
    let trash = decode_trash_opt(root.get("trash"))?;
    let external_shares = decode_external_shares(root.get("externalShares"))?;
    Ok(SeedSpec {
        schema_version: CONTINUITY_SCHEMA_VERSION,
        identity_seed_phrase: Zeroizing::new(identity_seed_phrase),
        organization_name,
        owner,
        contacts,
        notes,
        files,
        groups,
        admins,
        folders,
        trash,
        external_shares,
    })
}

fn decode_trash_opt(value: Option<&OrderedJson>) -> Result<Option<SeedTrash>, SeedError> {
    let Some(t) = value else {
        return Ok(None);
    };
    let mut notes = Vec::new();
    if let Some(n_arr) = t.get("notes").and_then(OrderedJson::as_array) {
        for n in n_arr {
            notes.push(decode_note(n)?);
        }
    }
    let mut files = Vec::new();
    if let Some(f_arr) = t.get("files").and_then(OrderedJson::as_array) {
        for f in f_arr {
            files.push(decode_file(f)?);
        }
    }
    Ok(Some(SeedTrash { notes, files }))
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
