//! Continuity v9 `todo_list` symbolic row ID, subtask parent, assignee, and
//! relative `dueOffsetDays` resolution.

use tearleads_client::persistence::calendar::is_valid_iso_calendar_date;

use super::SeedError;
use super::calendar_resolve::add_days_iso;
use super::deterministic::derive_stable_document_id;
use super::ordered_json::OrderedFields;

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
