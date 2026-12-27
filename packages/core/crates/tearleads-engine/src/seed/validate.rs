//! Strict Continuity schema v10 specification validator matching
//! `validateSeedSpec.ts` and `validateSeedFolders.ts` rule-for-rule.

use tearleads_client::projectors::{ALL_REGISTERED_DOCUMENT_KINDS, avatar_gallery_slot};
use tearleads_core::canonical::StringSet;

use super::SeedError;
use super::ordered_json::OrderedJson;
use super::todo_resolve::valid_todo_list_file_rows;
use super::validate_calendar::valid_seed_calendars;
use super::validate_folders::{
    FolderValidationScope, collect_grouped_contact_ids, collect_string_array, valid_admins,
    valid_seed_folders,
};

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
/// delegating to the projector's single Rust definition.
#[must_use]
pub fn photo_gallery_slot_id(kind: &str) -> Option<&'static str> {
    avatar_gallery_slot(kind)
}

/// Validates a parsed [`OrderedJson`] value against the Continuity schema v10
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
        == Some(10);
    let phrase_ok = value
        .get("identitySeedPhrase")
        .is_some_and(is_non_empty_string);
    if !schema_ok || !phrase_ok {
        return Err(SeedError::InvalidSpec(
            "Unsupported or invalid Continuity seed: expected schemaVersion 10 and an identity seed phrase"
                .to_owned(),
        ));
    }
    if value
        .get("organizationName")
        .is_some_and(|v| v.as_str().is_none_or(|s| s.trim().is_empty()))
    {
        return Err(SeedError::InvalidSpec(
            "Invalid Continuity seed organizationName".to_owned(),
        ));
    }

    let owner = value.get("owner");
    let contacts = value.get("contacts");
    let notes = value.get("notes");
    if owner.is_some_and(|v| !valid_contact(v))
        || !optional_array(contacts, valid_contact)
        || !optional_array(notes, valid_note)
    {
        return Err(SeedError::InvalidSpec(
            "Invalid seed contacts or notes".to_owned(),
        ));
    }
    let (named_contact_ids, known_assignee_ids) = collect_contact_id_sets(contacts, owner)?;
    if !optional_array(value.get("files"), |file| {
        valid_seed_file_with_assignees(file, &known_assignee_ids)
    }) {
        return Err(SeedError::InvalidSpec(
            "Invalid seed document, attachment, or tracker rows".to_owned(),
        ));
    }

    let owner_id = owner
        .and_then(|o| o.get("id"))
        .and_then(OrderedJson::as_str)
        .filter(|s| !s.is_empty());
    let groups_val = value.get("groups");
    let admins_val = value.get("admins");
    if !valid_groups(groups_val, &named_contact_ids)
        || !valid_admins(admins_val, &named_contact_ids, owner_id)
    {
        return Err(SeedError::InvalidSpec(
            "Invalid seed contact ids, groups, or admins".to_owned(),
        ));
    }
    let groups_slice = groups_val.and_then(OrderedJson::as_array).unwrap_or(&[]);
    let admin_ids = collect_string_array(admins_val);
    let Some(linkable_ids) = collect_linkable_ids(value) else {
        return Err(SeedError::InvalidSpec(
            "Duplicate Continuity seed symbolic document id".to_owned(),
        ));
    };
    let folder_scope = FolderValidationScope {
        groups: groups_slice,
        named_contact_ids: &named_contact_ids,
        owner_id,
        admin_ids: &admin_ids,
        linkable_ids: &linkable_ids,
        known_assignee_ids: &known_assignee_ids,
    };
    if !valid_seed_folders(value.get("folders"), &folder_scope) {
        return Err(SeedError::InvalidSpec(
            "Invalid seed folders, grants, files, calendars, or notes".to_owned(),
        ));
    }
    let grouped_contact_ids = collect_grouped_contact_ids(groups_slice);
    if !valid_trash(value.get("trash"), &known_assignee_ids)
        || !valid_external_shares(value.get("externalShares"), &grouped_contact_ids)
    {
        return Err(SeedError::InvalidSpec(
            "Invalid seed trash or external shares".to_owned(),
        ));
    }
    Ok(())
}

fn collect_contact_id_sets(
    contacts: Option<&OrderedJson>,
    owner: Option<&OrderedJson>,
) -> Result<(StringSet, StringSet), SeedError> {
    let contact_list = contacts.and_then(OrderedJson::as_array).unwrap_or(&[]);
    let mut seen_contact_ids: StringSet = StringSet::new();
    let mut named_contact_ids: StringSet = StringSet::new();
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
    if let Some(owner_id) = owner
        .and_then(|o| o.get("id"))
        .and_then(OrderedJson::as_str)
        .filter(|s| !s.is_empty())
    {
        seen_contact_ids.insert(owner_id.to_owned());
    }
    Ok((named_contact_ids, seen_contact_ids))
}

pub(super) fn is_non_empty_string(val: &OrderedJson) -> bool {
    val.as_str().is_some_and(|s| !s.is_empty())
}

pub(super) fn is_string_record(val: &OrderedJson) -> bool {
    val.as_object()
        .is_some_and(|entries| entries.iter().all(|(_, v)| v.as_str().is_some()))
}

pub(super) fn optional_array(
    val: Option<&OrderedJson>,
    predicate: impl Fn(&OrderedJson) -> bool,
) -> bool {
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
    let photos_ok = optional_array(val.get("photos"), valid_attachment);
    let rows_ok = optional_array(val.get("rows"), |row| {
        is_string_record(row) && row.get("recordType").is_some_and(is_non_empty_string)
    });
    id_ok && fields_ok && avatar_ok && photos_ok && rows_ok
}

pub(super) fn valid_note(val: &OrderedJson) -> bool {
    val.as_object().is_some()
        && val.get("id").is_none_or(is_non_empty_string)
        && val
            .get("favorite")
            .is_none_or(|v| v.as_bool() == Some(true))
        && optional_array(val.get("attachments"), valid_attachment)
        && val.get("text").is_some_and(is_non_empty_string)
}

pub(super) fn valid_seed_file(val: &OrderedJson) -> bool {
    if val.as_object().is_none() {
        return false;
    }
    let id_ok = val.get("id").is_none_or(is_non_empty_string);
    let fav_ok = val
        .get("favorite")
        .is_none_or(|v| v.as_bool() == Some(true));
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
    id_ok && fav_ok && fields_ok && attachments_ok && rows_ok && text_ok
}

pub(super) fn valid_folder_icon(val: Option<&OrderedJson>) -> bool {
    val.is_none_or(|v| {
        v.as_str().is_some_and(|s| {
            s.starts_with("theme:")
                && crate::editing::normalize_icon_id(Some(s)).as_deref() == Some(s)
        })
    })
}

pub(super) fn valid_seed_file_with_assignees(
    val: &OrderedJson,
    known_assignee_ids: &StringSet,
) -> bool {
    if !valid_seed_file(val) {
        return false;
    }
    if val.get("kind").and_then(OrderedJson::as_str) == Some("todo_list") {
        return valid_todo_list_file_rows(val.get("rows"), None, known_assignee_ids);
    }
    true
}

fn valid_trash(trash: Option<&OrderedJson>, known_assignee_ids: &StringSet) -> bool {
    let Some(val) = trash else {
        return true;
    };
    if val.as_object().is_none() {
        return false;
    }
    optional_array(val.get("notes"), valid_note)
        && optional_array(val.get("files"), |file| {
            valid_seed_file_with_assignees(file, known_assignee_ids)
        })
}

fn valid_external_shares(shares: Option<&OrderedJson>, grouped_contact_ids: &StringSet) -> bool {
    let Some(val) = shares else {
        return true;
    };
    let Some(arr) = val.as_array() else {
        return false;
    };
    let empty_authors = StringSet::new();
    let empty_assignees = StringSet::new();
    let mut seen_owners = StringSet::new();
    let mut seen_orgs = StringSet::new();
    for share in arr {
        if share.as_object().is_none() {
            return false;
        }
        let Some(owner) = share.get("owner").and_then(OrderedJson::as_str) else {
            return false;
        };
        let Some(org_name) = share.get("organizationName").and_then(OrderedJson::as_str) else {
            return false;
        };
        if !grouped_contact_ids.contains(owner)
            || org_name.trim().is_empty()
            || !seen_owners.insert(owner.to_owned())
            || !seen_orgs.insert(org_name.to_owned())
        {
            return false;
        }
        let Some(folders) = share.get("folders").and_then(OrderedJson::as_array) else {
            return false;
        };
        if folders.is_empty() {
            return false;
        }
        let mut seen_folders = StringSet::new();
        for folder in folders {
            if folder.as_object().is_none() {
                return false;
            }
            let Some(name) = folder.get("name").and_then(OrderedJson::as_str) else {
                return false;
            };
            let Some(access) = folder.get("access").and_then(OrderedJson::as_str) else {
                return false;
            };
            if name.is_empty()
                || name.trim() != name
                || name.contains('/')
                || !seen_folders.insert(name.to_owned())
                || !matches!(access, "read" | "write")
                || !valid_folder_icon(folder.get("icon"))
                || !optional_array(folder.get("notes"), valid_note)
                || !optional_array(folder.get("files"), |file| {
                    valid_seed_file_with_assignees(file, &empty_assignees)
                })
                || !valid_seed_calendars(folder.get("calendars"), &empty_authors)
            {
                return false;
            }
        }
    }
    true
}

fn valid_groups(groups: Option<&OrderedJson>, named_contact_ids: &StringSet) -> bool {
    let Some(groups_val) = groups else {
        return true;
    };
    let Some(arr) = groups_val.as_array() else {
        return false;
    };
    let mut seen_names: StringSet = StringSet::new();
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
        let mut seen_members: StringSet = StringSet::new();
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

fn collect_folder_linkable_ids(folders: Option<&OrderedJson>, out: &mut StringSet) -> bool {
    let Some(arr) = folders.and_then(OrderedJson::as_array) else {
        return true;
    };
    for folder in arr {
        for list_key in ["notes", "files"] {
            if let Some(items) = folder.get(list_key).and_then(OrderedJson::as_array) {
                for item in items {
                    if let Some(id) = item.get("id").and_then(OrderedJson::as_str)
                        && !id.is_empty()
                        && !out.insert(id.to_owned())
                    {
                        return false;
                    }
                }
            }
        }
        if !collect_folder_linkable_ids(folder.get("folders"), out) {
            return false;
        }
    }
    true
}

fn collect_linkable_ids(spec: &OrderedJson) -> Option<StringSet> {
    let mut out = StringSet::new();
    if let Some(id) = spec
        .get("owner")
        .and_then(|o| o.get("id"))
        .and_then(OrderedJson::as_str)
        && !id.is_empty()
    {
        out.insert(id.to_owned());
    }
    for list_key in ["contacts", "notes", "files"] {
        if let Some(items) = spec.get(list_key).and_then(OrderedJson::as_array) {
            for item in items {
                if let Some(id) = item.get("id").and_then(OrderedJson::as_str)
                    && !id.is_empty()
                    && !out.insert(id.to_owned())
                {
                    return None;
                }
            }
        }
    }
    if !collect_folder_linkable_ids(spec.get("folders"), &mut out) {
        return None;
    }
    Some(out)
}
