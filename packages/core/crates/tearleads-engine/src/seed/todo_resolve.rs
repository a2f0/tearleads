//! Continuity v9 `todo_list` symbolic row ID, subtask parent, assignee, and
//! relative `dueOffsetDays` resolution.

use tearleads_client::persistence::calendar::is_valid_iso_calendar_date;
use tearleads_core::canonical::StringSet;

use super::SeedError;
use super::calendar_resolve::add_days_iso;
use super::deterministic::derive_stable_document_id;
use super::ordered_json::{OrderedFields, OrderedJson};

/// Checks whether `raw` is a canonical decimal integer offset (`^-?(0|[1-9][0-9]*)$`)
/// within `[-36500, 36500]` days.
fn is_valid_todo_due_offset(raw: &str) -> bool {
    let bytes = raw.as_bytes();
    let digits = if let Some(rest) = bytes.strip_prefix(b"-") {
        rest
    } else {
        bytes
    };
    if digits.is_empty() || !digits.iter().all(u8::is_ascii_digit) {
        return false;
    }
    if digits.len() > 1 && digits.first() == Some(&b'0') {
        return false;
    }
    raw.parse::<i64>()
        .is_ok_and(|days| (-36_500..=36_500).contains(&days))
}

fn valid_todo_row_entry(
    row: &OrderedJson,
    declared_ids: &mut StringSet,
    known_assignee_ids: &StringSet,
) -> bool {
    if let Some(offset_val) = row.get("dueOffsetDays")
        && !offset_val.as_str().is_some_and(is_valid_todo_due_offset)
    {
        return false;
    }
    if let Some(assignee_val) = row.get("assigneeContact")
        && !assignee_val
            .as_str()
            .is_some_and(|cid| known_assignee_ids.contains(cid))
    {
        return false;
    }
    let parent_ref = match row.get("parentRef") {
        None => None,
        Some(val) => {
            let Some(parent) = val.as_str() else {
                return false;
            };
            if !declared_ids.contains(parent) {
                return false;
            }
            Some(parent)
        }
    };
    if let Some(id_val) = row.get("id") {
        let Some(id) = id_val.as_str() else {
            return false;
        };
        if id.trim().is_empty() || Some(id) == parent_ref || !declared_ids.insert(id.to_owned()) {
            return false;
        }
    }
    true
}

/// Validates `todo_list` row metadata (`id`, `parentRef`, `assigneeContact`,
/// `dueOffsetDays`) across founding rows and optional collaborative additions.
pub(super) fn valid_todo_list_file_rows(
    rows: Option<&OrderedJson>,
    additions: Option<&OrderedJson>,
    known_assignee_ids: &StringSet,
) -> bool {
    let mut declared_ids = StringSet::new();
    let mut check_rows = |candidate: Option<&OrderedJson>| -> bool {
        let Some(val) = candidate else {
            return true;
        };
        let Some(arr) = val.as_array() else {
            return false;
        };
        arr.iter()
            .all(|row| valid_todo_row_entry(row, &mut declared_ids, known_assignee_ids))
    };
    if !check_rows(rows) {
        return false;
    }
    let Some(add_val) = additions else {
        return true;
    };
    let Some(add_arr) = add_val.as_array() else {
        return false;
    };
    add_arr
        .iter()
        .all(|addition| check_rows(addition.get("rows")))
}

/// Derives a deterministic Loro `@id` UUID for a symbolic `todo_list` row `id`
/// without requiring any private signing key (so both owner seeding and member
/// addition replay compute identical `parentId` references).
#[must_use]
pub fn resolve_seed_todo_row_id(document_id: &str, symbolic_id: &str) -> String {
    derive_stable_document_id(&format!("{document_id}/row-id/{symbolic_id}"))
}

/// Resolves Continuity v9 `todo_list` row metadata (`id`, `parentRef`,
/// `assigneeContact`, `dueOffsetDays`) into stored Tearleads row fields and
/// optional explicit row `@id`s.
///
/// # Errors
/// Returns [`SeedError::InvalidSpec`] if `reference_date` or `dueOffsetDays` is invalid.
pub fn resolve_seed_todo_rows(
    rows: &[OrderedFields],
    document_id: &str,
    reference_date: &str,
    resolve_assignee: &dyn Fn(&str) -> Option<String>,
) -> Result<(Vec<OrderedFields>, Vec<Option<String>>), SeedError> {
    let mut resolved_rows = Vec::with_capacity(rows.len());
    let mut row_ids = Vec::with_capacity(rows.len());
    for row in rows {
        let mut out = OrderedFields::new();
        let mut explicit_id: Option<String> = None;
        for (key, value) in row.iter() {
            match key {
                "id" => {
                    if !value.trim().is_empty() {
                        explicit_id = Some(resolve_seed_todo_row_id(document_id, value.trim()));
                    }
                }
                "parentRef" => {
                    if !value.trim().is_empty() {
                        out.insert(
                            "parentId".to_owned(),
                            resolve_seed_todo_row_id(document_id, value.trim()),
                        );
                    }
                }
                "assigneeContact" => {
                    if let Some(uid) = resolve_assignee(value.trim()) {
                        out.insert("assignee".to_owned(), uid);
                    }
                }
                "dueOffsetDays" => {
                    if !is_valid_iso_calendar_date(reference_date) {
                        return Err(SeedError::InvalidSpec(format!(
                            "Invalid todo seed referenceDate: {reference_date}"
                        )));
                    }
                    let offset: i64 = value.trim().parse().map_err(|_| {
                        SeedError::InvalidSpec(format!("Invalid todo dueOffsetDays: {value}"))
                    })?;
                    out.insert("dueDate".to_owned(), add_days_iso(reference_date, offset));
                }
                other => {
                    out.insert(other.to_owned(), value.to_owned());
                }
            }
        }
        resolved_rows.push(out);
        row_ids.push(explicit_id);
    }
    Ok((resolved_rows, row_ids))
}
