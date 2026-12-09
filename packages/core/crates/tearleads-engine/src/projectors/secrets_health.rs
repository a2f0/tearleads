//! Projectors for secrets and health trackers: `env_file`, `passcode`,
//! `blood_pressure`, `eyeglass_prescription`, `medication`, and `weight`.

use std::collections::BTreeMap;

use crate::crdt::document_shape::{DocumentRow, RawFieldValue};

use super::ProjectedDocumentState;
use super::helpers::{
    DocumentFieldValidationIssue, add_date_only_format_issue, add_date_order_issue,
    extract_url_host, is_valid_datetime_local, read_string_field,
};

pub(super) fn row_cell<'a>(row: &'a DocumentRow, key: &str) -> &'a str {
    row.fields.get(key).map_or("", String::as_str)
}

fn is_valid_env_key(key: &str) -> bool {
    let mut bytes = key.bytes();
    let Some(first) = bytes.next() else {
        return false;
    };
    (first.is_ascii_alphabetic() || first == b'_')
        && bytes.all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

pub(super) fn project_env_file(
    text: &str,
    raw: &BTreeMap<String, RawFieldValue>,
    rows: &[DocumentRow],
) -> ProjectedDocumentState {
    let mut issues = Vec::new();
    let file_name = read_string_field(raw, "fileName", &mut issues);
    for (idx, row) in rows.iter().enumerate() {
        let key = row_cell(row, "key");
        if !key.is_empty() && !is_valid_env_key(key) {
            issues.push(DocumentFieldValidationIssue {
                field: format!("rows[{idx}].key"),
                message: "Expected an environment variable key like API_TOKEN.".to_owned(),
                value: key.to_owned(),
            });
        }
    }
    let title = if file_name.trim().is_empty() {
        "Untitled .env file".to_owned()
    } else {
        file_name.trim().to_owned()
    };
    let mut fields = BTreeMap::new();
    fields.insert("fileName".to_owned(), file_name);
    ProjectedDocumentState {
        document_kind: "env_file".to_owned(),
        title,
        text: text.to_owned(),
        structured_fields: fields,
        field_validation_issues: issues,
    }
}

pub(super) fn project_passcode(
    text: &str,
    raw: &BTreeMap<String, RawFieldValue>,
    rows: &[DocumentRow],
) -> ProjectedDocumentState {
    let mut issues = Vec::new();
    let keys = [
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
    ];
    let mut fields = BTreeMap::new();
    for key in keys {
        fields.insert(key.to_owned(), read_string_field(raw, key, &mut issues));
    }
    add_date_only_format_issue(
        &mut issues,
        "expirationDate",
        fields.get("expirationDate").map_or("", String::as_str),
    );
    for (idx, row) in rows.iter().enumerate() {
        let flag = row_cell(row, "protected");
        if !flag.is_empty() && flag != "true" {
            issues.push(DocumentFieldValidationIssue {
                field: format!("rows[{idx}].protected"),
                message: "Expected \"true\" or blank.".to_owned(),
                value: flag.to_owned(),
            });
        }
    }
    let title_field = fields.get("title").map_or("", String::as_str).trim();
    let host = extract_url_host(fields.get("url").map_or("", String::as_str));
    let username = fields.get("username").map_or("", String::as_str).trim();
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

pub(super) fn project_blood_pressure(
    text: &str,
    raw: &BTreeMap<String, RawFieldValue>,
    rows: &[DocumentRow],
) -> ProjectedDocumentState {
    let mut issues = Vec::new();
    let tracker_name = read_string_field(raw, "trackerName", &mut issues);
    for (idx, row) in rows.iter().enumerate() {
        for (field, label) in [
            ("systolic", "a systolic"),
            ("diastolic", "a diastolic"),
            ("pulse", "a pulse"),
        ] {
            let val = row_cell(row, field);
            let trimmed = val.trim();
            if trimmed.is_empty() {
                continue;
            }
            let valid = trimmed.bytes().all(|b| b.is_ascii_digit())
                && trimmed.parse::<u32>().is_ok_and(|n| (1..=400).contains(&n));
            if !valid {
                issues.push(DocumentFieldValidationIssue {
                    field: format!("rows[{idx}].{field}"),
                    message: format!("Expected {label} between 1 and 400."),
                    value: val.to_owned(),
                });
            }
        }
    }
    let title = if tracker_name.trim().is_empty() {
        "Blood Pressure Tracker".to_owned()
    } else {
        tracker_name.trim().to_owned()
    };
    let mut fields = BTreeMap::new();
    fields.insert("trackerName".to_owned(), tracker_name);
    ProjectedDocumentState {
        document_kind: "blood_pressure".to_owned(),
        title,
        text: text.to_owned(),
        structured_fields: fields,
        field_validation_issues: issues,
    }
}

pub(super) fn project_eyeglass_prescription(
    text: &str,
    raw: &BTreeMap<String, RawFieldValue>,
) -> ProjectedDocumentState {
    let mut issues = Vec::new();
    let keys = [
        "patientName",
        "prescriber",
        "issueDate",
        "expirationDate",
        "rightSphere",
        "rightCylinder",
        "rightAxis",
        "rightAdd",
        "rightPrism",
        "leftSphere",
        "leftCylinder",
        "leftAxis",
        "leftAdd",
        "leftPrism",
        "pupillaryDistance",
    ];
    let mut fields = BTreeMap::new();
    for key in keys {
        let val = read_string_field(raw, key, &mut issues);
        if key == "issueDate" || key == "expirationDate" {
            add_date_only_format_issue(&mut issues, key, &val);
        }
        fields.insert(key.to_owned(), val);
    }
    add_date_order_issue(
        &mut issues,
        fields.get("issueDate").map_or("", String::as_str),
        fields.get("expirationDate").map_or("", String::as_str),
        "expirationDate",
        "Expected an expiration date on or after the issue date.",
    );
    let patient = fields.get("patientName").map_or("", String::as_str).trim();
    let issue_date = fields.get("issueDate").map_or("", String::as_str).trim();
    let detail = [patient, issue_date]
        .into_iter()
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(" \u{00b7} ");
    let title = if detail.is_empty() {
        "Untitled eyeglass prescription".to_owned()
    } else {
        format!("Eyeglass Prescription {detail}")
    };
    ProjectedDocumentState {
        document_kind: "eyeglass_prescription".to_owned(),
        title,
        text: text.to_owned(),
        structured_fields: fields,
        field_validation_issues: issues,
    }
}

pub(super) fn project_medication(
    text: &str,
    raw: &BTreeMap<String, RawFieldValue>,
    rows: &[DocumentRow],
) -> ProjectedDocumentState {
    let mut issues = Vec::new();
    let keys = [
        "medicationName",
        "strength",
        "dosageForm",
        "directions",
        "patientName",
        "prescriber",
        "pharmacy",
        "prescriptionNumber",
        "startDate",
        "endDate",
    ];
    let mut fields = BTreeMap::new();
    for key in keys {
        fields.insert(key.to_owned(), read_string_field(raw, key, &mut issues));
    }
    let start = fields.get("startDate").map_or("", String::as_str);
    let end = fields.get("endDate").map_or("", String::as_str);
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
            issues.push(DocumentFieldValidationIssue {
                field: format!("rows[{idx}].takenAt"),
                message: "Expected a value.".to_owned(),
                value: taken_at.to_owned(),
            });
        } else if !is_valid_datetime_local(trimmed) {
            issues.push(DocumentFieldValidationIssue {
                field: format!("rows[{idx}].takenAt"),
                message: "Expected a local date and time in YYYY-MM-DDTHH:MM format.".to_owned(),
                value: taken_at.to_owned(),
            });
        }
    }
    let name = fields
        .get("medicationName")
        .map_or("", String::as_str)
        .trim();
    let strength = fields.get("strength").map_or("", String::as_str).trim();
    let title = if name.is_empty() {
        "Untitled medication".to_owned()
    } else if strength.is_empty() {
        name.to_owned()
    } else {
        format!("{name} {strength}")
    };
    ProjectedDocumentState {
        document_kind: "medication".to_owned(),
        title,
        text: text.to_owned(),
        structured_fields: fields,
        field_validation_issues: issues,
    }
}

fn is_valid_weight_value(trimmed: &str) -> bool {
    let mut parts = trimmed.split('.');
    let Some(int_part) = parts.next() else {
        return false;
    };
    let frac = parts.next();
    if parts.next().is_some()
        || int_part.is_empty()
        || !int_part.bytes().all(|b| b.is_ascii_digit())
    {
        return false;
    }
    if let Some(f) = frac
        && (!(1..=2).contains(&f.len()) || !f.bytes().all(|b| b.is_ascii_digit()))
    {
        return false;
    }
    trimmed
        .parse::<f64>()
        .is_ok_and(|v| (1.0..=1500.0).contains(&v))
}

pub(super) fn project_weight(
    text: &str,
    raw: &BTreeMap<String, RawFieldValue>,
    rows: &[DocumentRow],
) -> ProjectedDocumentState {
    let mut issues = Vec::new();
    let tracker_name = read_string_field(raw, "trackerName", &mut issues);
    let unit = read_string_field(raw, "unit", &mut issues);
    if !unit.trim().is_empty() && !matches!(unit.trim(), "lb" | "kg") {
        issues.push(DocumentFieldValidationIssue {
            field: "unit".to_owned(),
            message: "Expected one of lb, kg.".to_owned(),
            value: unit.clone(),
        });
    }
    for (idx, row) in rows.iter().enumerate() {
        let weight = row_cell(row, "weight");
        if !weight.trim().is_empty() && !is_valid_weight_value(weight.trim()) {
            issues.push(DocumentFieldValidationIssue {
                field: format!("rows[{idx}].weight"),
                message: "Expected a weight between 1 and 1500.".to_owned(),
                value: weight.to_owned(),
            });
        }
        let row_unit = row_cell(row, "unit");
        if !row_unit.trim().is_empty() && !matches!(row_unit.trim(), "lb" | "kg") {
            issues.push(DocumentFieldValidationIssue {
                field: format!("rows[{idx}].unit"),
                message: "Expected one of lb, kg.".to_owned(),
                value: row_unit.to_owned(),
            });
        }
    }
    let title = if tracker_name.trim().is_empty() {
        "Weight Tracker".to_owned()
    } else {
        tracker_name.trim().to_owned()
    };
    let mut fields = BTreeMap::new();
    fields.insert("trackerName".to_owned(), tracker_name);
    fields.insert("unit".to_owned(), unit);
    ProjectedDocumentState {
        document_kind: "weight".to_owned(),
        title,
        text: text.to_owned(),
        structured_fields: fields,
        field_validation_issues: issues,
    }
}
