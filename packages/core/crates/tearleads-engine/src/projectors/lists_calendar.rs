//! Projectors and custom search extractors for `todo_list`, `calendar`, and
//! secret-filtering kinds (`env_file`, `passcode`).

use std::collections::BTreeMap;

use tearleads_client::persistence::calendar::{
    is_valid_calendar_clock_time, is_valid_iso_calendar_date,
};
use tearleads_client::persistence::projections::{
    DOCUMENT_SEARCH_MAX_ATTACHMENT_CHARS, DOCUMENT_SEARCH_MAX_STRUCTURED_CHARS,
    NormalizedDocumentSearchProjection,
};
use tearleads_viewmodels::documents::todo::is_valid_order_key;

use crate::crdt::document_shape::{DocumentRow, RawFieldValue};

use super::ProjectedDocumentState;
use super::helpers::{
    DocumentFieldValidationIssue, add_date_only_format_issue, add_date_order_issue,
    add_format_issue, cap_search_projection, is_valid_iana_time_zone, join_search_parts,
    read_string_field,
};
use super::secrets_health::row_cell;

pub(super) const CALENDAR_COLORS: &[&str] = &[
    "blue", "green", "amber", "red", "purple", "teal", "pink", "slate",
];
pub(super) const RECURRENCES: &[&str] = &["", "daily", "weekdays", "weekly", "monthly", "yearly"];

pub(super) fn project_todo_list(
    text: &str,
    raw: &BTreeMap<String, RawFieldValue>,
    rows: &[DocumentRow],
) -> ProjectedDocumentState {
    let mut issues = Vec::new();
    let description = read_string_field(raw, "description", &mut issues);
    let list_name = read_string_field(raw, "listName", &mut issues);
    for (idx, row) in rows.iter().enumerate() {
        let due = row_cell(row, "dueDate");
        add_date_only_format_issue(&mut issues, &format!("rows[{idx}].dueDate"), due);
        let priority = row_cell(row, "priority");
        if !matches!(priority, "" | "low" | "medium" | "high") {
            add_format_issue(
                &mut issues,
                &format!("rows[{idx}].priority"),
                priority,
                "Expected a priority of low, medium, or high.",
            );
        }
        let repeat = row_cell(row, "repeat");
        if !RECURRENCES.contains(&repeat) {
            add_format_issue(
                &mut issues,
                &format!("rows[{idx}].repeat"),
                repeat,
                "Expected a repeat of daily, weekdays, weekly, monthly, or yearly.",
            );
        }
        let order = row_cell(row, "order");
        if !order.is_empty() && !is_valid_order_key(order) {
            add_format_issue(
                &mut issues,
                &format!("rows[{idx}].order"),
                order,
                "Expected a base-62 order key.",
            );
        }
    }
    let title = if list_name.trim().is_empty() {
        "Untitled to-do list".to_owned()
    } else {
        list_name.trim().to_owned()
    };
    let mut fields = BTreeMap::new();
    fields.insert("description".to_owned(), description);
    fields.insert("listName".to_owned(), list_name);
    ProjectedDocumentState {
        document_kind: "todo_list".to_owned(),
        title,
        text: text.to_owned(),
        structured_fields: fields,
        field_validation_issues: issues,
    }
}

pub(super) fn project_calendar(
    text: &str,
    raw: &BTreeMap<String, RawFieldValue>,
    rows: &[DocumentRow],
) -> ProjectedDocumentState {
    let mut issues = Vec::new();
    let calendar_name = read_string_field(raw, "calendarName", &mut issues);
    let color = read_string_field(raw, "color", &mut issues);
    let description = read_string_field(raw, "description", &mut issues);
    let time_zone = read_string_field(raw, "timeZone", &mut issues);
    if !color.trim().is_empty() && !CALENDAR_COLORS.contains(&color.trim()) {
        add_format_issue(
            &mut issues,
            "color",
            &color,
            "Expected a supported calendar color token.",
        );
    }
    if !time_zone.trim().is_empty() && !is_valid_iana_time_zone(time_zone.trim()) {
        add_format_issue(
            &mut issues,
            "timeZone",
            &time_zone,
            "Expected a valid IANA time zone identifier.",
        );
    }
    validate_calendar_rows(rows, &mut issues);
    let title = if calendar_name.trim().is_empty() {
        "Untitled calendar".to_owned()
    } else {
        calendar_name.trim().to_owned()
    };
    let mut fields = BTreeMap::new();
    fields.insert("calendarName".to_owned(), calendar_name);
    fields.insert("color".to_owned(), color);
    fields.insert("description".to_owned(), description);
    fields.insert("timeZone".to_owned(), time_zone);
    ProjectedDocumentState {
        document_kind: "calendar".to_owned(),
        title,
        text: text.to_owned(),
        structured_fields: fields,
        field_validation_issues: issues,
    }
}

fn validate_calendar_rows(rows: &[DocumentRow], issues: &mut Vec<DocumentFieldValidationIssue>) {
    for (idx, row) in rows.iter().enumerate() {
        let start = row_cell(row, "startDate");
        if start.trim().is_empty() {
            issues.push(DocumentFieldValidationIssue {
                field: format!("rows[{idx}].startDate"),
                message: "Expected a start date in YYYY-MM-DD format.".to_owned(),
                value: start.to_owned(),
            });
        } else {
            add_date_only_format_issue(issues, &format!("rows[{idx}].startDate"), start);
        }
        let end = row_cell(row, "endDate");
        add_date_only_format_issue(issues, &format!("rows[{idx}].endDate"), end);
        add_date_order_issue(
            issues,
            start,
            end,
            &format!("rows[{idx}].endDate"),
            "Expected an end date on or after the start date.",
        );
        for key in ["startTime", "endTime"] {
            let val = row_cell(row, key);
            if !val.trim().is_empty() && !is_valid_calendar_clock_time(val.trim()) {
                add_format_issue(
                    issues,
                    &format!("rows[{idx}].{key}"),
                    val,
                    "Expected a 24-hour time in HH:MM format.",
                );
            }
        }
        let repeat = row_cell(row, "repeat");
        if !RECURRENCES.contains(&repeat.trim()) {
            add_format_issue(
                issues,
                &format!("rows[{idx}].repeat"),
                repeat,
                "Expected a repeat of daily, weekdays, weekly, monthly, or yearly.",
            );
        }
        let interval = row_cell(row, "repeatInterval");
        let iv_trimmed = interval.trim();
        let interval_ok = iv_trimmed.is_empty()
            || (iv_trimmed.bytes().all(|b| b.is_ascii_digit())
                && iv_trimmed
                    .parse::<u32>()
                    .is_ok_and(|n| (1..=999).contains(&n)));
        if !interval_ok {
            add_format_issue(
                issues,
                &format!("rows[{idx}].repeatInterval"),
                interval,
                "Expected a whole repeat interval between 1 and 999.",
            );
        }
        add_date_only_format_issue(
            issues,
            &format!("rows[{idx}].repeatUntil"),
            row_cell(row, "repeatUntil"),
        );
        let exdates = row_cell(row, "exdates");
        if !exdates.trim().is_empty()
            && exdates
                .split(',')
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .any(|s| !is_valid_iso_calendar_date(s))
        {
            add_format_issue(
                issues,
                &format!("rows[{idx}].exdates"),
                exdates,
                "Expected comma-separated YYYY-MM-DD dates.",
            );
        }
    }
}

pub(super) fn extract_custom_tracker_search(
    kind: &str,
    title: &str,
    text: &str,
    attachments: &[String],
    fields: &BTreeMap<String, String>,
    rows: &[DocumentRow],
) -> Option<NormalizedDocumentSearchProjection> {
    let attachment_text = join_search_parts(attachments, DOCUMENT_SEARCH_MAX_ATTACHMENT_CHARS);
    match kind {
        "env_file" => {
            let mut parts: Vec<&str> = vec![fields.get("fileName").map_or("", String::as_str)];
            for row in rows {
                parts.push(row_cell(row, "key"));
            }
            let structured = join_search_parts(&parts, DOCUMENT_SEARCH_MAX_STRUCTURED_CHARS);
            Some(cap_search_projection(
                title,
                "",
                &structured,
                &attachment_text,
            ))
        }
        "passcode" => {
            let mut parts: Vec<&str> = vec![
                fields.get("title").map_or("", String::as_str),
                fields.get("username").map_or("", String::as_str),
                fields.get("url").map_or("", String::as_str),
                fields.get("tags").map_or("", String::as_str),
                fields.get("notes").map_or("", String::as_str),
                fields.get("expirationDate").map_or("", String::as_str),
            ];
            for row in rows {
                parts.push(row_cell(row, "name"));
                if row_cell(row, "protected") != "true" {
                    parts.push(row_cell(row, "value"));
                }
            }
            let structured = join_search_parts(&parts, DOCUMENT_SEARCH_MAX_STRUCTURED_CHARS);
            Some(cap_search_projection(
                title,
                text,
                &structured,
                &attachment_text,
            ))
        }
        "todo_list" => {
            let mut parts: Vec<&str> = vec![
                fields.get("listName").map_or("", String::as_str),
                fields.get("description").map_or("", String::as_str),
            ];
            for row in rows {
                parts.push(row_cell(row, "text"));
                parts.push(row_cell(row, "notes"));
            }
            let structured = join_search_parts(&parts, DOCUMENT_SEARCH_MAX_STRUCTURED_CHARS);
            Some(cap_search_projection(
                title,
                "",
                &structured,
                &attachment_text,
            ))
        }
        "calendar" => {
            let mut parts: Vec<&str> = vec![
                fields.get("calendarName").map_or("", String::as_str),
                fields.get("description").map_or("", String::as_str),
            ];
            for row in rows {
                parts.push(row_cell(row, "title"));
                parts.push(row_cell(row, "location"));
                parts.push(row_cell(row, "notes"));
            }
            let structured = join_search_parts(&parts, DOCUMENT_SEARCH_MAX_STRUCTURED_CHARS);
            Some(cap_search_projection(
                title,
                "",
                &structured,
                &attachment_text,
            ))
        }
        _ => None,
    }
}
