//! Folder, grant, collaborative addition, and linked/primary document
//! validation for Continuity schema v10 (`validateSeedFolders.ts`).

use tearleads_core::canonical::{StringMap, StringSet};

use super::ordered_json::OrderedJson;
use super::todo_resolve::valid_todo_list_file_rows;
use super::validate::{
    ROW_KINDS, is_string_record, optional_array, valid_folder_icon, valid_note, valid_seed_file,
};
use super::validate_calendar::valid_seed_calendars;

pub(super) struct FolderValidationScope<'a> {
    pub(super) groups: &'a [OrderedJson],
    pub(super) named_contact_ids: &'a StringSet,
    pub(super) owner_id: Option<&'a str>,
    pub(super) admin_ids: &'a StringSet,
    pub(super) linkable_ids: &'a StringSet,
    pub(super) known_assignee_ids: &'a StringSet,
}

pub(super) fn collect_string_array(val: Option<&OrderedJson>) -> StringSet {
    let mut set = StringSet::new();
    if let Some(arr) = val.and_then(OrderedJson::as_array) {
        for item in arr {
            if let Some(s) = item.as_str() {
                set.insert(s.to_owned());
            }
        }
    }
    set
}

pub(super) fn collect_grouped_contact_ids(groups_slice: &[OrderedJson]) -> StringSet {
    let mut ids = StringSet::new();
    for group in groups_slice {
        for cid in collect_string_array(group.get("members")) {
            ids.insert(cid);
        }
    }
    ids
}

pub(super) fn valid_admins(
    admins: Option<&OrderedJson>,
    named_contact_ids: &StringSet,
    owner_id: Option<&str>,
) -> bool {
    let Some(val) = admins else {
        return true;
    };
    let Some(arr) = val.as_array() else {
        return false;
    };
    if arr.is_empty() {
        return false;
    }
    let mut seen = StringSet::new();
    for item in arr {
        let Some(cid) = item.as_str() else {
            return false;
        };
        if owner_id == Some(cid) || !named_contact_ids.contains(cid) || !seen.insert(cid.to_owned())
        {
            return false;
        }
    }
    true
}

pub(super) fn valid_seed_folders(
    folders: Option<&OrderedJson>,
    scope: &FolderValidationScope<'_>,
) -> bool {
    let mut group_names: StringSet = StringSet::new();
    for g in scope.groups {
        if let Some(name) = g.get("name").and_then(OrderedJson::as_str) {
            group_names.insert(name.to_owned());
        }
    }
    valid_folder_level(folders, scope, &group_names, &StringSet::new())
}

fn folder_writers(grants: &[OrderedJson], groups: &[OrderedJson]) -> StringSet {
    let mut writing_groups: StringSet = StringSet::new();
    let mut authors: StringSet = StringSet::new();
    for grant in grants {
        if grant.get("access").and_then(OrderedJson::as_str) != Some("write") {
            continue;
        }
        if let Some(gname) = grant.get("group").and_then(OrderedJson::as_str) {
            writing_groups.insert(gname.to_owned());
        } else if let Some(user_id) = grant.get("user").and_then(OrderedJson::as_str) {
            authors.insert(user_id.to_owned());
        }
    }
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

fn valid_grants(
    grants: Option<&OrderedJson>,
    group_names: &StringSet,
    scope: &FolderValidationScope<'_>,
) -> bool {
    let Some(val) = grants else {
        return true;
    };
    let Some(arr) = val.as_array() else {
        return false;
    };
    let mut seen_groups: StringSet = StringSet::new();
    let mut seen_users: StringSet = StringSet::new();
    for grant in arr {
        if grant.as_object().is_none() {
            return false;
        }
        let Some(access) = grant.get("access").and_then(OrderedJson::as_str) else {
            return false;
        };
        if !matches!(access, "read" | "write") {
            return false;
        }
        let has_group = grant.get("group").is_some();
        let has_user = grant.get("user").is_some();
        if has_group == has_user {
            return false;
        }
        if has_group {
            let Some(group) = grant.get("group").and_then(OrderedJson::as_str) else {
                return false;
            };
            if !group_names.contains(group) || !seen_groups.insert(group.to_owned()) {
                return false;
            }
        } else {
            let Some(user) = grant.get("user").and_then(OrderedJson::as_str) else {
                return false;
            };
            if scope.owner_id == Some(user)
                || !scope.named_contact_ids.contains(user)
                || !seen_users.insert(user.to_owned())
            {
                return false;
            }
        }
        if let Some(granted_by_val) = grant.get("grantedBy") {
            let Some(admin_id) = granted_by_val.as_str() else {
                return false;
            };
            if !scope.admin_ids.contains(admin_id) {
                return false;
            }
        }
    }
    true
}

fn valid_folder_notes(notes: Option<&OrderedJson>, authors: &StringSet) -> bool {
    optional_array(notes, |note| {
        if !valid_note(note) {
            return false;
        }
        let Some(adds_val) = note.get("additions") else {
            return true;
        };
        let Some(adds) = adds_val.as_array() else {
            return false;
        };
        let mut added: StringSet = StringSet::new();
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

fn take_fresh_fields(held: &mut StringMap<StringSet>, fields_opt: Option<&OrderedJson>) -> bool {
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
    let mut held: StringMap<StringSet> = StringMap::new();
    take_fresh_fields(&mut held, owner_fields)
        && additions
            .iter()
            .all(|add| take_fresh_fields(&mut held, add.get("fields")))
}

fn valid_folder_files(
    files: Option<&OrderedJson>,
    authors: &StringSet,
    known_assignee_ids: &StringSet,
) -> bool {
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
        let additions_ok = optional_array(file.get("additions"), |addition| {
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
        });
        if !additions_ok {
            return false;
        }
        if kind == "todo_list" {
            return valid_todo_list_file_rows(
                file.get("rows"),
                file.get("additions"),
                known_assignee_ids,
            );
        }
        true
    })
}

fn valid_folder_level(
    folders: Option<&OrderedJson>,
    scope: &FolderValidationScope<'_>,
    group_names: &StringSet,
    inherited_authors: &StringSet,
) -> bool {
    let Some(val) = folders else {
        return true;
    };
    let Some(arr) = val.as_array() else {
        return false;
    };
    let mut seen_names: StringSet = StringSet::new();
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
            || !valid_folder_icon(folder.get("icon"))
            || folder
                .get("favorite")
                .is_some_and(|v| v.as_bool() != Some(true))
            || !valid_linked_and_primary_documents(
                folder.get("linkedDocuments"),
                folder.get("primaryDocument"),
                scope.linkable_ids,
            )
            || !valid_grants(folder.get("grants"), group_names, scope)
        {
            return false;
        }
        let mut authors = inherited_authors.clone();
        if let Some(grants_arr) = folder.get("grants").and_then(OrderedJson::as_array) {
            for writer in folder_writers(grants_arr, scope.groups) {
                authors.insert(writer);
            }
        }
        if !valid_folder_notes(folder.get("notes"), &authors)
            || !valid_folder_files(folder.get("files"), &authors, scope.known_assignee_ids)
            || !valid_seed_calendars(folder.get("calendars"), &authors)
            || !valid_folder_level(folder.get("folders"), scope, group_names, &authors)
        {
            return false;
        }
    }
    true
}

fn valid_linked_and_primary_documents(
    linked: Option<&OrderedJson>,
    primary: Option<&OrderedJson>,
    linkable_ids: &StringSet,
) -> bool {
    let mut seen = StringSet::new();
    if let Some(links) = linked {
        let Some(arr) = links.as_array() else {
            return false;
        };
        if arr.is_empty() {
            return false;
        }
        for item in arr {
            let Some(id) = item.as_str() else {
                return false;
            };
            if id.is_empty() || !linkable_ids.contains(id) || !seen.insert(id.to_owned()) {
                return false;
            }
        }
    }
    if let Some(primary_val) = primary {
        let Some(primary_id) = primary_val.as_str() else {
            return false;
        };
        if primary_id.is_empty() || !seen.contains(primary_id) {
            return false;
        }
    }
    true
}
