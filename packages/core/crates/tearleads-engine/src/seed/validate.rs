//! Strict Continuity schema v8 specification validator matching
//! `validateSeedSpec.ts` and `validateSeedFolders.ts` rule-for-rule.

use std::collections::BTreeSet;

use tearleads_client::projectors::ALL_REGISTERED_DOCUMENT_KINDS;

use super::SeedError;
use super::ordered_json::OrderedJson;
use super::validate_calendar::valid_seed_calendars;

/// Document kinds allowed to carry structured `rows` in a Continuity seed spec.
pub(crate) const ROW_KINDS: &[&str] = &[
    "weight",
    "blood_pressure",
    "passcode",
    "calendar",
    "todo_list",
    "env_file",
    "medication",
    "vehicle",
];

/// Document kinds allowed to carry plain `text` in a Continuity `SeedFile`.
pub(crate) const TEXT_KINDS: &[&str] = &["json_file"];

/// Checks whether `name` matches `/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/`.
#[must_use]
pub fn is_valid_asset_name(name: &str) -> bool {
    let mut bytes = name.bytes();
    let Some(first) = bytes.next() else {
        return false;
    };
    first.is_ascii_alphanumeric()
        && bytes.all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

/// Returns the photo-gallery slot ID for kinds that support an avatar photo,
/// matching `APP_DOCUMENT_TYPE_PROJECTOR_DEFINITIONS[kind].photos?.slotId`.
#[must_use]
pub fn photo_gallery_slot_id(kind: &str) -> Option<&'static str> {
    match kind {
        "contact" => Some("contact-photos"),
        "tool" | "appliance" => Some("equipment-photos"),
        "vehicle" => Some("vehicle-photos"),
        _ => None,
    }
}

/// Validates a parsed [`OrderedJson`] value against the Continuity schema v8
/// specification.
///
/// # Errors
/// Returns [`SeedError::InvalidSpec`] on the first failed check.
pub fn validate_seed_spec_json(value: &OrderedJson) -> Result<(), SeedError> {
    if value.as_object().is_none() {
        return Err(SeedError::InvalidSpec(
            "Invalid Continuity seed object".to_owned(),
        ));
    }
    let schema_ok = value
        .get("schemaVersion")
        .and_then(OrderedJson::as_exact_i64)
        == Some(8);
    let phrase_ok = value
        .get("identitySeedPhrase")
        .is_some_and(is_non_empty_string);
    if !schema_ok || !phrase_ok {
        return Err(SeedError::InvalidSpec(
            "Unsupported or invalid Continuity seed: expected schemaVersion 8 and an identity seed phrase"
                .to_owned(),
        ));
    }

    let contacts = value.get("contacts");
    let notes = value.get("notes");
    if !optional_array(contacts, valid_contact) || !optional_array(notes, valid_note) {
        return Err(SeedError::InvalidSpec(
            "Invalid seed contacts or notes".to_owned(),
        ));
    }
    if !optional_array(value.get("files"), valid_seed_file) {
        return Err(SeedError::InvalidSpec(
            "Invalid seed document, attachment, or tracker rows".to_owned(),
        ));
    }

    let contact_list = contacts.and_then(OrderedJson::as_array).unwrap_or(&[]);
    let mut seen_contact_ids: BTreeSet<String> = BTreeSet::new();
    let mut named_contact_ids: BTreeSet<String> = BTreeSet::new();
    for contact in contact_list {
        let Some(id) = contact.get("id").and_then(OrderedJson::as_str) else {
            return Err(SeedError::InvalidSpec(
                "Invalid seed contact ids or groups".to_owned(),
            ));
        };
        if !seen_contact_ids.insert(id.to_owned()) {
            return Err(SeedError::InvalidSpec(
                "Invalid seed contact ids or groups".to_owned(),
            ));
        }
        let first_ok = contact
            .get("fields")
            .and_then(|f| f.get("firstName"))
            .is_some_and(is_non_empty_string);
        let last_ok = contact
            .get("fields")
            .and_then(|f| f.get("lastName"))
            .is_some_and(is_non_empty_string);
        if first_ok && last_ok {
            named_contact_ids.insert(id.to_owned());
        }
    }

    let groups_val = value.get("groups");
    if !valid_groups(groups_val, &named_contact_ids) {
        return Err(SeedError::InvalidSpec(
            "Invalid seed contact ids or groups".to_owned(),
        ));
    }
    let groups_slice = groups_val.and_then(OrderedJson::as_array).unwrap_or(&[]);
    if !valid_seed_folders(value.get("folders"), groups_slice) {
        return Err(SeedError::InvalidSpec(
            "Invalid seed folders, grants, files, calendars, or notes".to_owned(),
        ));
    }
    Ok(())
}

pub(super) fn is_non_empty_string(val: &OrderedJson) -> bool {
    val.as_str().is_some_and(|s| !s.is_empty())
}

fn is_string_record(val: &OrderedJson) -> bool {
    val.as_object()
        .is_some_and(|entries| entries.iter().all(|(_, v)| v.as_str().is_some()))
}

fn optional_array(val: Option<&OrderedJson>, predicate: impl Fn(&OrderedJson) -> bool) -> bool {
    match val {
        None => true,
        Some(v) => v
            .as_array()
            .is_some_and(|items| items.iter().all(predicate)),
    }
}

fn valid_attachment(val: &OrderedJson) -> bool {
    if val.as_object().is_none() {
        return false;
    }
    let file_ok = val
        .get("file")
        .and_then(OrderedJson::as_str)
        .is_some_and(is_valid_asset_name);
    let mime_ok = val.get("mimeType").is_some_and(is_non_empty_string);
    let slot_ok = val.get("slot").is_none_or(is_non_empty_string);
    let avatar_ok = val.get("avatar").is_none_or(|v| v.as_bool() == Some(true));
    file_ok && mime_ok && slot_ok && avatar_ok
}

fn valid_avatar(kind: &str, attachments: &[OrderedJson]) -> bool {
    let mut avatar_slot_and_mime: Option<(Option<&str>, Option<&str>)> = None;
    let mut avatar_count = 0_usize;
    for item in attachments {
        if item.get("avatar").and_then(OrderedJson::as_bool) == Some(true) {
            avatar_count += 1;
            avatar_slot_and_mime = Some((
                item.get("slot").and_then(OrderedJson::as_str),
                item.get("mimeType").and_then(OrderedJson::as_str),
            ));
        }
    }
    if avatar_count == 0 {
        return true;
    }
    let Some(gallery_slot) = photo_gallery_slot_id(kind) else {
        return false;
    };
    let Some((slot, mime)) = avatar_slot_and_mime else {
        return false;
    };
    avatar_count == 1 && slot == Some(gallery_slot) && mime.is_some_and(|m| m.starts_with("image/"))
}

fn valid_contact(val: &OrderedJson) -> bool {
    if val.as_object().is_none() {
        return false;
    }
    let id_ok = val.get("id").is_some_and(is_non_empty_string);
    let fields_ok = val.get("fields").is_some_and(is_string_record);
    let avatar_ok = val.get("avatar").is_none_or(valid_attachment);
    let rows_ok = optional_array(val.get("rows"), |row| {
        is_string_record(row) && row.get("recordType").is_some_and(is_non_empty_string)
    });
    id_ok && fields_ok && avatar_ok && rows_ok
}

fn valid_note(val: &OrderedJson) -> bool {
    val.as_object().is_some() && val.get("text").is_some_and(is_non_empty_string)
}

fn valid_seed_file(val: &OrderedJson) -> bool {
    if val.as_object().is_none() {
        return false;
    }
    let Some(kind) = val.get("kind").and_then(OrderedJson::as_str) else {
        return false;
    };
    if kind == "note" || !ALL_REGISTERED_DOCUMENT_KINDS.contains(&kind) {
        return false;
    }
    let fields_ok = val.get("fields").is_none_or(is_string_record);
    let Some(attachments) = val.get("attachments").and_then(OrderedJson::as_array) else {
        return false;
    };
    let attachments_ok =
        attachments.iter().all(valid_attachment) && valid_avatar(kind, attachments);
    let rows_val = val.get("rows");
    let rows_ok = optional_array(rows_val, is_string_record)
        && (rows_val.is_none() || ROW_KINDS.contains(&kind));
    let text_ok = match val.get("text") {
        None => true,
        Some(t) => t.as_str().is_some() && TEXT_KINDS.contains(&kind),
    };
    fields_ok && attachments_ok && rows_ok && text_ok
}

fn valid_groups(groups: Option<&OrderedJson>, named_contact_ids: &BTreeSet<String>) -> bool {
    let Some(groups_val) = groups else {
        return true;
    };
    let Some(arr) = groups_val.as_array() else {
        return false;
    };
    let mut seen_names: BTreeSet<String> = BTreeSet::new();
    for item in arr {
        if item.as_object().is_none() {
            return false;
        }
        let Some(name) = item.get("name").and_then(OrderedJson::as_str) else {
            return false;
        };
        let lower = name.trim().to_ascii_lowercase();
        if lower.is_empty()
            || lower == "admins"
            || lower == "members"
            || !seen_names.insert(name.to_owned())
        {
            return false;
        }
        let Some(members) = item.get("members").and_then(OrderedJson::as_array) else {
            return false;
        };
        let mut seen_members: BTreeSet<String> = BTreeSet::new();
        for member in members {
            let Some(cid) = member.as_str() else {
                return false;
            };
            if !seen_members.insert(cid.to_owned()) || !named_contact_ids.contains(cid) {
                return false;
            }
        }
    }
    true
}

fn valid_seed_folders(folders: Option<&OrderedJson>, groups: &[OrderedJson]) -> bool {
    let mut group_names: BTreeSet<String> = BTreeSet::new();
    for g in groups {
        if let Some(name) = g.get("name").and_then(OrderedJson::as_str) {
            group_names.insert(name.to_owned());
        }
    }
    valid_folder_level(folders, groups, &group_names, &BTreeSet::new())
}

fn folder_writers(grants: &[OrderedJson], groups: &[OrderedJson]) -> BTreeSet<String> {
    let mut writing_groups: BTreeSet<String> = BTreeSet::new();
    for grant in grants {
        if grant.get("access").and_then(OrderedJson::as_str) == Some("write")
            && let Some(gname) = grant.get("group").and_then(OrderedJson::as_str)
        {
            writing_groups.insert(gname.to_owned());
        }
    }
    let mut authors: BTreeSet<String> = BTreeSet::new();
    for group in groups {
        if let Some(name) = group.get("name").and_then(OrderedJson::as_str)
            && writing_groups.contains(name)
            && let Some(members) = group.get("members").and_then(OrderedJson::as_array)
        {
            for member in members {
                if let Some(cid) = member.as_str() {
                    authors.insert(cid.to_owned());
                }
            }
        }
    }
    authors
}

fn valid_grants(grants: Option<&OrderedJson>, group_names: &BTreeSet<String>) -> bool {
    let Some(val) = grants else {
        return true;
    };
    let Some(arr) = val.as_array() else {
        return false;
    };
    let mut seen: BTreeSet<String> = BTreeSet::new();
    for grant in arr {
        let Some(group) = grant.get("group").and_then(OrderedJson::as_str) else {
            return false;
        };
        let Some(access) = grant.get("access").and_then(OrderedJson::as_str) else {
            return false;
        };
        if !group_names.contains(group)
            || !matches!(access, "read" | "write")
            || !seen.insert(group.to_owned())
        {
            return false;
        }
    }
    true
}

fn valid_folder_notes(notes: Option<&OrderedJson>, authors: &BTreeSet<String>) -> bool {
    optional_array(notes, |note| {
        if note.as_object().is_none() || !note.get("text").is_some_and(is_non_empty_string) {
            return false;
        }
        let Some(adds_val) = note.get("additions") else {
            return true;
        };
        let Some(adds) = adds_val.as_array() else {
            return false;
        };
        let mut added: BTreeSet<String> = BTreeSet::new();
        for addition in adds {
            let Some(author) = addition.get("author").and_then(OrderedJson::as_str) else {
                return false;
            };
            let Some(line) = addition.get("text").and_then(OrderedJson::as_str) else {
                return false;
            };
            if !added.insert(author.to_owned())
                || !authors.contains(author)
                || line.trim().is_empty()
            {
                return false;
            }
        }
        true
    })
}

fn take_fresh_fields(
    held: &mut tearleads_core::canonical::StringMap<BTreeSet<String>>,
    fields_opt: Option<&OrderedJson>,
) -> bool {
    let Some(entries) = fields_opt.and_then(OrderedJson::as_object) else {
        return true;
    };
    for (k, v) in entries {
        let Some(s) = v.as_str() else {
            return false;
        };
        if !held
            .get_or_insert_default(k)
            .is_some_and(|set| set.insert(s.to_owned()))
        {
            return false;
        }
    }
    true
}

fn fresh_field_values(owner_fields: Option<&OrderedJson>, additions: &[OrderedJson]) -> bool {
    let mut held: tearleads_core::canonical::StringMap<BTreeSet<String>> =
        tearleads_core::canonical::StringMap::new();
    take_fresh_fields(&mut held, owner_fields)
        && additions
            .iter()
            .all(|add| take_fresh_fields(&mut held, add.get("fields")))
}

fn valid_folder_files(files: Option<&OrderedJson>, authors: &BTreeSet<String>) -> bool {
    optional_array(files, |file| {
        if !valid_seed_file(file) {
            return false;
        }
        let kind = file
            .get("kind")
            .and_then(OrderedJson::as_str)
            .unwrap_or_default();
        if let Some(adds) = file.get("additions").and_then(OrderedJson::as_array)
            && !fresh_field_values(file.get("fields"), adds)
        {
            return false;
        }
        optional_array(file.get("additions"), |addition| {
            let Some(author) = addition.get("author").and_then(OrderedJson::as_str) else {
                return false;
            };
            let fields = addition.get("fields");
            let rows = addition.get("rows");
            let fields_ok = fields.is_none_or(is_string_record);
            let rows_allowed = rows.is_none() || ROW_KINDS.contains(&kind);
            let rows_ok = optional_array(rows, |row| {
                is_string_record(row) && row.as_object().is_some_and(|e| !e.is_empty())
            });
            let has_fields = fields
                .and_then(OrderedJson::as_object)
                .is_some_and(|e| !e.is_empty());
            let has_rows = rows
                .and_then(OrderedJson::as_array)
                .is_some_and(|items| !items.is_empty());
            authors.contains(author)
                && fields_ok
                && rows_allowed
                && rows_ok
                && (has_fields || has_rows)
        })
    })
}

fn valid_folder_level(
    folders: Option<&OrderedJson>,
    groups: &[OrderedJson],
    group_names: &BTreeSet<String>,
    inherited_authors: &BTreeSet<String>,
) -> bool {
    let Some(val) = folders else {
        return true;
    };
    let Some(arr) = val.as_array() else {
        return false;
    };
    let mut seen_names: BTreeSet<String> = BTreeSet::new();
    for folder in arr {
        if folder.as_object().is_none() {
            return false;
        }
        let Some(name) = folder.get("name").and_then(OrderedJson::as_str) else {
            return false;
        };
        if name.is_empty()
            || name.trim() != name
            || name.contains('/')
            || !seen_names.insert(name.to_owned())
            || !valid_grants(folder.get("grants"), group_names)
        {
            return false;
        }
        let mut authors = inherited_authors.clone();
        if let Some(grants_arr) = folder.get("grants").and_then(OrderedJson::as_array) {
            for writer in folder_writers(grants_arr, groups) {
                authors.insert(writer);
            }
        }
        if !valid_folder_notes(folder.get("notes"), &authors)
            || !valid_folder_files(folder.get("files"), &authors)
            || !valid_seed_calendars(folder.get("calendars"))
            || !valid_folder_level(folder.get("folders"), groups, group_names, &authors)
        {
            return false;
        }
    }
    true
}
