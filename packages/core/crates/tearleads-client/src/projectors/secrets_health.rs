//! Projectors for secrets and health trackers: `env_file`, `passcode`,
//! `blood_pressure`, `eyeglass_prescription`, `medication`, and `weight`.

use tearleads_core::canonical::StringMap;

use super::helpers::{
    add_date_only_format_issue, add_date_order_issue, concat2, concat3, extract_url_host,
    field_str, is_valid_blood_pressure_measurement, is_valid_datetime_local,
    is_valid_weight_measurement, push_row_issue, read_named_fields, read_string_field,
};
use super::search_order::canonical_field_order;
use super::{ProjectedDocumentState, ProjectorRow, RawFieldValue};

pub(super) fn row_cell<'a>(row: &'a ProjectorRow, key: &str) -> &'a str {
    field_str(&row.fields, key)
}

fn is_valid_env_key(key: &str) -> bool {
    let mut bytes = key.bytes();
    let Some(first) = bytes.next() else {
        return false;
    };
    (first.is_ascii_alphabetic() || first == b'_')
        && bytes.all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

#[inline(never)]
pub(super) fn project_env_file(
    text: &str,
    raw: &[(String, RawFieldValue)],
    rows: &[ProjectorRow],
) -> ProjectedDocumentState {
    let mut issues = Vec::new();
    let fields = read_named_fields(raw, &["fileName"], &mut issues);
    for (idx, row) in rows.iter().enumerate() {
        let key = row_cell(row, "key");
        if !key.is_empty() && !is_valid_env_key(key) {
            push_row_issue(
                &mut issues,
                idx,
                "key",
                "Expected an environment variable key like API_TOKEN.",
                key,
            );
        }
    }
    let file_name = field_str(&fields, "fileName").trim();
    let title = if file_name.is_empty() {
        "Untitled .env file".to_owned()
    } else {
        file_name.to_owned()
    };
    ProjectedDocumentState {
        document_kind: "env_file".to_owned(),
        title,
        text: text.to_owned(),
        structured_fields: fields,
        field_validation_issues: issues,
    }
}

#[inline(never)]
pub(super) fn project_passcode(
    text: &str,
    raw: &[(String, RawFieldValue)],
    rows: &[ProjectorRow],
) -> ProjectedDocumentState {
    let mut issues = Vec::new();
    let fields = read_named_fields(
        raw,
        &[
            "title",
            "username",
            "password",
            "url",
            "notes",
            "otp",
            "tags",
            "expirationDate",
            "sourceId",
            "sourceCreatedAt",
            "sourceModifiedAt",
        ],
        &mut issues,
    );
    add_date_only_format_issue(
        &mut issues,
        "expirationDate",
        field_str(&fields, "expirationDate"),
    );
    for (idx, row) in rows.iter().enumerate() {
        let flag = row_cell(row, "protected");
        if !flag.is_empty() && flag != "true" {
            push_row_issue(
                &mut issues,
                idx,
                "protected",
                "Expected \"true\" or blank.",
                flag,
            );
        }
    }
    let title_field = field_str(&fields, "title").trim();
    let host = extract_url_host(field_str(&fields, "url"));
    let username = field_str(&fields, "username").trim();
    let title = if !title_field.is_empty() {
        title_field.to_owned()
    } else if !host.is_empty() {
        host
    } else if !username.is_empty() {
        username.to_owned()
    } else {
        "Untitled passcode".to_owned()
    };
    ProjectedDocumentState {
        document_kind: "passcode".to_owned(),
        title,
        text: text.to_owned(),
        structured_fields: fields,
        field_validation_issues: issues,
    }
}

#[inline(never)]
pub(super) fn project_blood_pressure(
    text: &str,
    raw: &[(String, RawFieldValue)],
    rows: &[ProjectorRow],
) -> ProjectedDocumentState {
    let mut issues = Vec::new();
    let fields = read_named_fields(raw, canonical_field_order("blood_pressure"), &mut issues);
    for (idx, row) in rows.iter().enumerate() {
        for (field, msg) in [
            ("systolic", "Expected a systolic between 1 and 400."),
            ("diastolic", "Expected a diastolic between 1 and 400."),
            ("pulse", "Expected a pulse between 1 and 400."),
        ] {
            let val = row_cell(row, field);
            if !val.trim().is_empty() && !is_valid_blood_pressure_measurement(val) {
                push_row_issue(&mut issues, idx, field, msg, val);
            }
        }
    }
    let tracker_name = field_str(&fields, "trackerName").trim();
    let title = if tracker_name.is_empty() {
        "Blood Pressure Tracker".to_owned()
    } else {
        tracker_name.to_owned()
    };
    ProjectedDocumentState {
        document_kind: "blood_pressure".to_owned(),
        title,
        text: text.to_owned(),
        structured_fields: fields,
        field_validation_issues: issues,
    }
}

#[inline(never)]
pub(super) fn project_eyeglass_prescription(
    text: &str,
    raw: &[(String, RawFieldValue)],
) -> ProjectedDocumentState {
    let mut issues = Vec::new();
    let mut fields = StringMap::new();
    for &key in canonical_field_order("eyeglass_prescription") {
        let val = read_string_field(raw, key, &mut issues);
        if key == "issueDate" || key == "expirationDate" {
            add_date_only_format_issue(&mut issues, key, &val);
        }
        fields.insert(key.to_owned(), val);
    }
    add_date_order_issue(
        &mut issues,
        field_str(&fields, "issueDate"),
        field_str(&fields, "expirationDate"),
        "expirationDate",
        "Expected an expiration date on or after the issue date.",
    );
    let patient = field_str(&fields, "patientName").trim();
    let issue_date = field_str(&fields, "issueDate").trim();
    let detail = [patient, issue_date]
        .into_iter()
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(" \u{00b7} ");
    let title = if detail.is_empty() {
        "Untitled eyeglass prescription".to_owned()
    } else {
        concat2("Eyeglass Prescription ", &detail)
    };
    ProjectedDocumentState {
        document_kind: "eyeglass_prescription".to_owned(),
        title,
        text: text.to_owned(),
        structured_fields: fields,
        field_validation_issues: issues,
    }
}

#[inline(never)]
pub(super) fn project_medication(
    text: &str,
    raw: &[(String, RawFieldValue)],
    rows: &[ProjectorRow],
) -> ProjectedDocumentState {
    let mut issues = Vec::new();
    let fields = read_named_fields(raw, canonical_field_order("medication"), &mut issues);
    let start = field_str(&fields, "startDate");
    let end = field_str(&fields, "endDate");
    add_date_only_format_issue(&mut issues, "startDate", start);
    add_date_only_format_issue(&mut issues, "endDate", end);
    add_date_order_issue(
        &mut issues,
        start,
        end,
        "endDate",
        "Expected an end date on or after the start date.",
    );
    for (idx, row) in rows.iter().enumerate() {
        let taken_at = row_cell(row, "takenAt");
        let trimmed = taken_at.trim();
        if trimmed.is_empty() {
            push_row_issue(&mut issues, idx, "takenAt", "Expected a value.", taken_at);
        } else if !is_valid_datetime_local(trimmed) {
            push_row_issue(
                &mut issues,
                idx,
                "takenAt",
                "Expected a local date and time in YYYY-MM-DDTHH:MM format.",
                taken_at,
            );
        }
    }
    let name = field_str(&fields, "medicationName").trim();
    let strength = field_str(&fields, "strength").trim();
    let title = if name.is_empty() {
        "Untitled medication".to_owned()
    } else if strength.is_empty() {
        name.to_owned()
    } else {
        concat3(name, " ", strength)
    };
    ProjectedDocumentState {
        document_kind: "medication".to_owned(),
        title,
        text: text.to_owned(),
        structured_fields: fields,
        field_validation_issues: issues,
    }
}

#[inline(never)]
pub(super) fn project_weight(
    text: &str,
    raw: &[(String, RawFieldValue)],
    rows: &[ProjectorRow],
) -> ProjectedDocumentState {
    let mut issues = Vec::new();
    let fields = read_named_fields(raw, canonical_field_order("weight"), &mut issues);
    let unit = field_str(&fields, "unit");
    if !unit.trim().is_empty() && !matches!(unit.trim(), "lb" | "kg") {
        issues.push(super::helpers::DocumentFieldValidationIssue {
            field: "unit".to_owned(),
            message: "Expected one of lb, kg.".to_owned(),
            value: unit.to_owned(),
            is_non_string_value: false,
        });
    }
    for (idx, row) in rows.iter().enumerate() {
        let weight = row_cell(row, "weight");
        if !weight.trim().is_empty() && !is_valid_weight_measurement(weight) {
            push_row_issue(
                &mut issues,
                idx,
                "weight",
                "Expected a weight between 1 and 1500.",
                weight,
            );
        }
        let row_unit = row_cell(row, "unit");
        if !row_unit.trim().is_empty() && !matches!(row_unit.trim(), "lb" | "kg") {
            push_row_issue(
                &mut issues,
                idx,
                "unit",
                "Expected one of lb, kg.",
                row_unit,
            );
        }
    }
    let tracker_name = field_str(&fields, "trackerName").trim();
    let title = if tracker_name.is_empty() {
        "Weight Tracker".to_owned()
    } else {
        tracker_name.to_owned()
    };
    ProjectedDocumentState {
        document_kind: "weight".to_owned(),
        title,
        text: text.to_owned(),
        structured_fields: fields,
        field_validation_issues: issues,
    }
}
