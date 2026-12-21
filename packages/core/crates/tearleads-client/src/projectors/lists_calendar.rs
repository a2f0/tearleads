//! Projectors and custom search extractors for `todo_list`, `calendar`, and
//! secret-filtering kinds (`env_file`, `passcode`).

use tearleads_core::canonical::StringMap;

use crate::persistence::calendar::{is_valid_calendar_clock_time, is_valid_iso_calendar_date};
use crate::persistence::projections::{
    DOCUMENT_SEARCH_MAX_ATTACHMENT_CHARS, DOCUMENT_SEARCH_MAX_STRUCTURED_CHARS,
    NormalizedDocumentSearchProjection,
};

use super::helpers::{
    DocumentFieldValidationIssue, add_date_only_format_issue, add_date_order_issue,
    add_format_issue, add_row_format_issue, cap_search_projection, field_str,
    is_valid_iana_time_zone, is_valid_order_key, join_search_parts, push_row_issue,
    read_named_fields, row_field_path,
};
use super::secrets_health::row_cell;
use super::{ProjectedDocumentState, ProjectorRow, RawFieldValue};

pub(super) const CALENDAR_COLORS: &[&str] = &[
    "blue", "green", "amber", "red", "purple", "teal", "pink", "slate",
];
pub(super) const RECURRENCES: &[&str] = &["", "daily", "weekdays", "weekly", "monthly", "yearly"];

#[inline(never)]
pub(super) fn project_todo_list(
    text: &str,
    raw: &[(String, RawFieldValue)],
    rows: &[ProjectorRow],
) -> ProjectedDocumentState {
    let mut issues = Vec::new();
    let fields = read_named_fields(raw, &["description", "listName"], &mut issues);
    for (idx, row) in rows.iter().enumerate() {
        add_date_only_format_issue(
            &mut issues,
            &row_field_path(idx, "dueDate"),
            row_cell(row, "dueDate"),
        );
        let priority = row_cell(row, "priority");
        if !matches!(priority, "" | "low" | "medium" | "high") {
            add_row_format_issue(
                &mut issues,
                idx,
                "priority",
                priority,
                "Expected a priority of low, medium, or high.",
            );
        }
        let repeat = row_cell(row, "repeat");
        if !RECURRENCES.contains(&repeat) {
            add_row_format_issue(
                &mut issues,
                idx,
                "repeat",
                repeat,
                "Expected a repeat of daily, weekdays, weekly, monthly, or yearly.",
            );
        }
        let order = row_cell(row, "order");
        if !order.is_empty() && !is_valid_order_key(order) {
            add_row_format_issue(
                &mut issues,
                idx,
                "order",
                order,
                "Expected a base-62 order key.",
            );
        }
    }
    let list_name = field_str(&fields, "listName").trim();
    let title = if list_name.is_empty() {
        "Untitled to-do list".to_owned()
    } else {
        list_name.to_owned()
    };
    ProjectedDocumentState {
        document_kind: "todo_list".to_owned(),
        title,
        text: text.to_owned(),
        structured_fields: fields,
        field_validation_issues: issues,
    }
}

#[inline(never)]
pub(super) fn project_calendar(
    text: &str,
    raw: &[(String, RawFieldValue)],
    rows: &[ProjectorRow],
) -> ProjectedDocumentState {
    let mut issues = Vec::new();
    let fields = read_named_fields(
        raw,
        &["calendarName", "color", "description", "timeZone"],
        &mut issues,
    );
    let color = field_str(&fields, "color");
    if !color.trim().is_empty() && !CALENDAR_COLORS.contains(&color.trim()) {
        add_format_issue(
            &mut issues,
            "color",
            color,
            "Expected a supported calendar color token.",
        );
    }
    let time_zone = field_str(&fields, "timeZone");
    if !time_zone.trim().is_empty() && !is_valid_iana_time_zone(time_zone.trim()) {
        add_format_issue(
            &mut issues,
            "timeZone",
            time_zone,
            "Expected a valid IANA time zone identifier.",
        );
    }
    validate_calendar_rows(rows, &mut issues);
    let calendar_name = field_str(&fields, "calendarName").trim();
    let title = if calendar_name.is_empty() {
        "Untitled calendar".to_owned()
    } else {
        calendar_name.to_owned()
    };
    ProjectedDocumentState {
        document_kind: "calendar".to_owned(),
        title,
        text: text.to_owned(),
        structured_fields: fields,
        field_validation_issues: issues,
    }
}

fn validate_calendar_rows(rows: &[ProjectorRow], issues: &mut Vec<DocumentFieldValidationIssue>) {
    for (idx, row) in rows.iter().enumerate() {
        let start = row_cell(row, "startDate");
        if start.trim().is_empty() {
            push_row_issue(
                issues,
                idx,
                "startDate",
                "Expected a start date in YYYY-MM-DD format.",
                start,
            );
        } else {
            add_date_only_format_issue(issues, &row_field_path(idx, "startDate"), start);
        }
        let end = row_cell(row, "endDate");
        let end_path = row_field_path(idx, "endDate");
        add_date_only_format_issue(issues, &end_path, end);
        add_date_order_issue(
            issues,
            start,
            end,
            &end_path,
            "Expected an end date on or after the start date.",
        );
        for key in ["startTime", "endTime"] {
            let val = row_cell(row, key);
            if !val.trim().is_empty() && !is_valid_calendar_clock_time(val.trim()) {
                add_row_format_issue(
                    issues,
                    idx,
                    key,
                    val,
                    "Expected a 24-hour time in HH:MM format.",
                );
            }
        }
        let repeat = row_cell(row, "repeat");
        if !RECURRENCES.contains(&repeat.trim()) {
            add_row_format_issue(
                issues,
                idx,
                "repeat",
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
            add_row_format_issue(
                issues,
                idx,
                "repeatInterval",
                interval,
                "Expected a whole repeat interval between 1 and 999.",
            );
        }
        add_date_only_format_issue(
            issues,
            &row_field_path(idx, "repeatUntil"),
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
            add_row_format_issue(
                issues,
                idx,
                "exdates",
                exdates,
                "Expected comma-separated YYYY-MM-DD dates.",
            );
        }
    }
}

#[inline(never)]
pub(super) fn extract_custom_tracker_search(
    kind: &str,
    title: &str,
    text: &str,
    attachments: &[String],
    fields: &StringMap<String>,
    rows: &[ProjectorRow],
) -> Option<NormalizedDocumentSearchProjection> {
    let attachment_text = join_search_parts(attachments, DOCUMENT_SEARCH_MAX_ATTACHMENT_CHARS);
    match kind {
        "env_file" => {
            let mut parts: Vec<&str> = vec![field_str(fields, "fileName")];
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
                field_str(fields, "title"),
                field_str(fields, "username"),
                field_str(fields, "url"),
                field_str(fields, "tags"),
                field_str(fields, "notes"),
                field_str(fields, "expirationDate"),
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
                field_str(fields, "listName"),
                field_str(fields, "description"),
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
                field_str(fields, "calendarName"),
                field_str(fields, "description"),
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
