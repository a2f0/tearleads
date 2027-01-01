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
use super::spec_decode_folders::{decode_external_share, decode_folder};
use super::spec_fields::{
    is_true, list, number, optional, required_text, text, text_or_empty, texts,
};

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

pub(super) fn decode_rows(value: &OrderedJson) -> Result<Vec<OrderedFields>, SeedError> {
    let rows = value
        .as_array()
        .ok_or_else(|| SeedError::InvalidSpec("rows must be an array".to_owned()))?;
    rows.iter().map(decode_ordered_fields).collect()
}

pub(super) fn decode_attachment(value: &OrderedJson) -> Result<SeedAttachment, SeedError> {
    Ok(SeedAttachment {
        file: required_text(value, "file", "attachment missing file")?,
        mime_type: required_text(value, "mimeType", "attachment missing mimeType")?,
        slot: text(value, "slot"),
        avatar: is_true(value, "avatar"),
    })
}

pub(super) fn decode_note(value: &OrderedJson) -> Result<SeedNote, SeedError> {
    Ok(SeedNote {
        id: text(value, "id"),
        text: text_or_empty(value, "text"),
        attachments: list(value, "attachments", decode_attachment)?,
        favorite: is_true(value, "favorite"),
    })
}

fn decode_picture(value: &OrderedJson) -> SeedContactAvatar {
    SeedContactAvatar {
        file: text_or_empty(value, "file"),
        mime_type: text_or_empty(value, "mimeType"),
    }
}

fn decode_contact(value: &OrderedJson) -> Result<SeedContact, SeedError> {
    let id = required_text(value, "id", "contact missing id")?;
    let fields = value
        .get("fields")
        .ok_or_else(|| SeedError::InvalidSpec("contact missing fields".to_owned()))?;
    Ok(SeedContact {
        id,
        avatar: value.get("avatar").map(decode_picture),
        photos: list(value, "photos", |photo| Ok(decode_picture(photo)))?,
        fields: decode_ordered_fields(fields)?,
        rows: optional(value, "rows", decode_rows)?,
    })
}

pub(super) fn decode_file(value: &OrderedJson) -> Result<SeedFile, SeedError> {
    let kind = required_text(value, "kind", "file missing kind")?;
    let fields = optional(value, "fields", decode_ordered_fields)?;
    if value
        .get("attachments")
        .and_then(OrderedJson::as_array)
        .is_none()
    {
        return Err(SeedError::InvalidSpec(
            "file missing attachments".to_owned(),
        ));
    }
    Ok(SeedFile {
        id: text(value, "id"),
        kind,
        fields,
        attachments: list(value, "attachments", decode_attachment)?,
        rows: optional(value, "rows", decode_rows)?,
        text: text(value, "text"),
        favorite: is_true(value, "favorite"),
    })
}

fn decode_date_spec(value: &OrderedJson) -> Result<SeedCalendarDateSpec, SeedError> {
    let invalid = |reason: &str| SeedError::InvalidSpec(reason.to_owned());
    let kind = required_text(value, "kind", "calendar date spec missing kind")?;
    let month_offset = number(value, "monthOffset");
    match kind.as_str() {
        "offsetDays" => Ok(SeedCalendarDateSpec::OffsetDays {
            days: number(value, "days").ok_or_else(|| invalid("invalid offsetDays.days"))?,
        }),
        "monthDay" => Ok(SeedCalendarDateSpec::MonthDay {
            day: number(value, "day").ok_or_else(|| invalid("invalid monthDay.day"))?,
            month_offset,
        }),
        "firstWeekdayOfMonth" => Ok(SeedCalendarDateSpec::FirstWeekdayOfMonth {
            weekday: number(value, "weekday")
                .ok_or_else(|| invalid("invalid firstWeekdayOfMonth.weekday"))?,
            month_offset,
        }),
        other => Err(SeedError::InvalidSpec(format!(
            "unsupported calendar date spec kind: {other}"
        ))),
    }
}

fn decode_calendar_event(value: &OrderedJson) -> Result<SeedCalendarEvent, SeedError> {
    let title = required_text(value, "title", "calendar event missing title")?;
    let start = value
        .get("start")
        .ok_or_else(|| SeedError::InvalidSpec("calendar event missing start".to_owned()))?;
    Ok(SeedCalendarEvent {
        title,
        start: decode_date_spec(start)?,
        duration_days: number(value, "durationDays"),
        all_day: value.get("allDay").and_then(OrderedJson::as_bool),
        start_time: text(value, "startTime"),
        end_time: text(value, "endTime"),
        location: text(value, "location"),
        notes: text(value, "notes"),
        repeat: text(value, "repeat"),
        repeat_interval: number(value, "repeatInterval"),
        exdates: list(value, "exdates", decode_date_spec)?,
        repeat_until: optional(value, "repeatUntil", decode_date_spec)?,
        raw_json: value.clone(),
    })
}

fn decode_calendar_addition(value: &OrderedJson) -> Result<SeedCalendarAddition, SeedError> {
    Ok(SeedCalendarAddition {
        author: text_or_empty(value, "author"),
        events: list(value, "events", decode_calendar_event)?,
    })
}

pub(super) fn decode_calendar(value: &OrderedJson) -> Result<SeedCalendar, SeedError> {
    Ok(SeedCalendar {
        name: text_or_empty(value, "name"),
        description: text(value, "description"),
        color: text_or_empty(value, "color"),
        time_zone: text_or_empty(value, "timeZone"),
        events: list(value, "events", decode_calendar_event)?,
        additions: list(value, "additions", decode_calendar_addition)?,
    })
}

fn decode_group(value: &OrderedJson) -> SeedGroup {
    SeedGroup {
        name: text_or_empty(value, "name"),
        members: texts(value, "members"),
    }
}

fn decode_trash(value: &OrderedJson) -> Result<SeedTrash, SeedError> {
    Ok(SeedTrash {
        notes: list(value, "notes", decode_note)?,
        files: list(value, "files", decode_file)?,
    })
}

pub(super) fn decode_seed_spec(root: &OrderedJson) -> Result<SeedSpec, SeedError> {
    let phrase = required_text(root, "identitySeedPhrase", "missing identitySeedPhrase")?;
    Ok(SeedSpec {
        schema_version: CONTINUITY_SCHEMA_VERSION,
        identity_seed_phrase: Zeroizing::new(phrase),
        organization_name: text(root, "organizationName"),
        owner: optional(root, "owner", decode_contact)?,
        contacts: list(root, "contacts", decode_contact)?,
        notes: list(root, "notes", decode_note)?,
        files: list(root, "files", decode_file)?,
        groups: list(root, "groups", |group| Ok(decode_group(group)))?,
        admins: texts(root, "admins"),
        folders: list(root, "folders", decode_folder)?,
        trash: optional(root, "trash", decode_trash)?,
        external_shares: list(root, "externalShares", decode_external_share)?,
    })
}

fn decode_manifest_entry(value: &OrderedJson) -> Result<SeedManifestEntry, SeedError> {
    if value.as_object().is_none() {
        return Err(invalid_file_list());
    }
    Ok(SeedManifestEntry {
        path: text_or_empty(value, "path"),
        bytes: number(value, "bytes").unwrap_or(u64::MAX),
        sha256: text_or_empty(value, "sha256"),
    })
}

fn invalid_file_list() -> SeedError {
    SeedError::Asset("Invalid Continuity manifest file list".to_owned())
}

pub(super) fn parse_manifest_entries(
    manifest: &OrderedJson,
) -> Result<Vec<SeedManifestEntry>, SeedError> {
    let files = manifest.get("files").and_then(OrderedJson::as_array);
    let files = files.ok_or_else(invalid_file_list)?;
    files.iter().map(decode_manifest_entry).collect()
}
