#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeSet;

use serde_json::Value;
use tearleads_client::persistence::calendar::{
    NormalizedCalendarItem, NormalizedCalendarProjection,
};
use tearleads_client::persistence::projections::NormalizedDocumentSearchProjection;
use tearleads_core::canonical::StringMap;

use crate::crdt::document_shape::RawFieldValue;
use crate::projectors::helpers::{IANA_TIME_ZONES_TEXT, is_valid_iana_time_zone};
use crate::projectors::{
    ALL_REGISTERED_DOCUMENT_KINDS, DocumentFieldValidationIssue, ProjectorRow,
    extract_document_calendar_projection, extract_document_search_projection,
    project_document_state,
};

fn parse_raw_field_value(value: &Value) -> RawFieldValue {
    match value {
        Value::Null => RawFieldValue::Null,
        Value::String(s) => RawFieldValue::String(s.clone()),
        Value::Bool(b) => RawFieldValue::Bool(*b),
        Value::Number(n) => n
            .as_i64()
            .map(RawFieldValue::Integer)
            .or_else(|| n.as_f64().map(RawFieldValue::Float))
            .unwrap_or(RawFieldValue::Other),
        Value::Array(_) | Value::Object(_) => RawFieldValue::Other,
    }
}

fn parse_raw_fields(obj: &serde_json::Map<String, Value>) -> StringMap<RawFieldValue> {
    obj.iter()
        .map(|(k, v)| (k.clone(), parse_raw_field_value(v)))
        .collect()
}

fn parse_rows(arr: &[Value]) -> Vec<ProjectorRow> {
    arr.iter()
        .map(|row| {
            let id = row["id"].as_str().unwrap().to_owned();
            let fields = row["fields"]
                .as_object()
                .unwrap()
                .iter()
                .map(|(k, v)| (k.clone(), v.as_str().unwrap().to_owned()))
                .collect();
            ProjectorRow { id, fields }
        })
        .collect()
}

fn assert_calendar_item_matches(
    case_name: &str,
    actual: &NormalizedCalendarItem,
    expected: &Value,
) {
    assert_eq!(
        actual.item_key,
        expected["itemKey"].as_str().unwrap(),
        "{case_name}: calendar itemKey"
    );
    assert_eq!(
        actual.category,
        expected["category"].as_str().unwrap(),
        "{case_name}: calendar category"
    );
    assert_eq!(
        actual.title,
        expected["title"].as_str().unwrap(),
        "{case_name}: calendar title"
    );
    assert_eq!(
        actual.all_day,
        expected["allDay"].as_bool().unwrap(),
        "{case_name}: calendar allDay"
    );
    assert_eq!(
        actual.start_date,
        expected["startDate"].as_str().unwrap(),
        "{case_name}: calendar startDate"
    );
    assert_eq!(
        actual.start_time.as_deref(),
        expected["startTime"].as_str(),
        "{case_name}: calendar startTime"
    );
    assert_eq!(
        actual.end_date,
        expected["endDate"].as_str().unwrap(),
        "{case_name}: calendar endDate"
    );
    assert_eq!(
        actual.end_time.as_deref(),
        expected["endTime"].as_str(),
        "{case_name}: calendar endTime"
    );
    assert_eq!(
        actual.time_zone.as_deref(),
        expected["timeZone"].as_str(),
        "{case_name}: calendar timeZone"
    );
    assert_eq!(
        actual.location,
        expected["location"].as_str().unwrap(),
        "{case_name}: calendar location"
    );
    assert_eq!(
        actual.notes,
        expected["notes"].as_str().unwrap(),
        "{case_name}: calendar notes"
    );
    assert_eq!(
        actual.repeat,
        expected["repeat"].as_str().unwrap(),
        "{case_name}: calendar repeat"
    );
    assert_eq!(
        i64::from(actual.repeat_interval),
        expected["repeatInterval"].as_i64().unwrap(),
        "{case_name}: calendar repeatInterval"
    );
    assert_eq!(
        actual.repeat_until.as_deref(),
        expected["repeatUntil"].as_str(),
        "{case_name}: calendar repeatUntil"
    );
    let expected_exdates: Vec<String> = expected["exdates"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap().to_owned())
        .collect();
    assert_eq!(
        actual.exdates, expected_exdates,
        "{case_name}: calendar exdates"
    );
    assert_eq!(
        actual.row_id.as_deref(),
        expected["rowId"].as_str(),
        "{case_name}: calendar rowId"
    );
}

fn assert_calendar_matches(
    case_name: &str,
    actual: Option<&NormalizedCalendarProjection>,
    expected: &Value,
) {
    if expected.is_null() {
        assert!(actual.is_none(), "{case_name}: expected null calendar");
        return;
    }
    let cal = actual.unwrap_or_else(|| panic!("{case_name}: expected calendar projection"));
    let exp_source = &expected["source"];
    if exp_source.is_null() {
        assert!(cal.source.is_none(), "{case_name}: expected null source");
    } else {
        let src = cal
            .source
            .as_ref()
            .unwrap_or_else(|| panic!("{case_name}: expected calendar source"));
        assert_eq!(src.color.as_deref(), exp_source["color"].as_str());
        assert_eq!(
            src.description.as_deref(),
            exp_source["description"].as_str()
        );
        assert_eq!(src.time_zone.as_deref(), exp_source["timeZone"].as_str());
    }
    let exp_items = expected["items"].as_array().unwrap();
    assert_eq!(
        cal.items.len(),
        exp_items.len(),
        "{case_name}: calendar item count"
    );
    for (item, exp) in cal.items.iter().zip(exp_items.iter()) {
        assert_calendar_item_matches(case_name, item, exp);
    }
}

fn check_search_parity(
    name: &str,
    actual: Option<&NormalizedDocumentSearchProjection>,
    expected: &Value,
    diffs: &mut Vec<String>,
) {
    if expected.is_null() {
        if actual.is_some() {
            diffs.push(format!("{name}: expected null search"));
        }
        return;
    }
    let Some(s) = actual else {
        diffs.push(format!("{name}: missing search"));
        return;
    };
    if s.title != expected["title"].as_str().unwrap() {
        diffs.push(format!(
            "{name}: search.title {:?} != {:?}",
            s.title, expected["title"]
        ));
    }
    if s.body_text != expected["bodyText"].as_str().unwrap() {
        diffs.push(format!(
            "{name}: search.bodyText {:?} != {:?}",
            s.body_text, expected["bodyText"]
        ));
    }
    let exp_structured = expected["structuredText"].as_str().unwrap();
    if s.structured_text != exp_structured {
        diffs.push(format!(
            "{name}: search.structuredText {:?} != {:?}",
            s.structured_text, exp_structured
        ));
    }
    if s.attachment_text != expected["attachmentText"].as_str().unwrap() {
        diffs.push(format!(
            "{name}: search.attachmentText {:?} != {:?}",
            s.attachment_text, expected["attachmentText"]
        ));
    }
    if s.type_text != expected["typeText"].as_str().unwrap() {
        diffs.push(format!(
            "{name}: search.typeText {:?} != {:?}",
            s.type_text, expected["typeText"]
        ));
    }
}

#[test]
fn all_26_document_projectors_match_typescript_golden_parity_vectors() {
    let fixtures = [
        include_str!("../fixtures/ts_projector_parity_identity.jsonl"),
        include_str!("../fixtures/ts_projector_parity_records.jsonl"),
    ];
    let mut covered_kinds = BTreeSet::new();
    let mut diffs = Vec::new();

    for line in fixtures
        .into_iter()
        .flat_map(str::lines)
        .filter(|l| !l.trim().is_empty())
    {
        let case: Value = serde_json::from_str(line).unwrap();
        let name = case["name"].as_str().unwrap();
        let kind = case["kind"].as_str().unwrap();
        covered_kinds.insert(kind.to_owned());

        let text = case["text"].as_str().unwrap();
        let raw_fields = parse_raw_fields(case["rawFields"].as_object().unwrap());
        let rows = parse_rows(case["rows"].as_array().unwrap());
        let attachments: Vec<String> = case["attachments"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap().to_owned())
            .collect();

        let expected = &case["expected"];
        let state = project_document_state(kind, text, &raw_fields, &rows);
        if state.title != expected["title"].as_str().unwrap() {
            diffs.push(format!(
                "{name}: title {:?} != {:?}",
                state.title, expected["title"]
            ));
        }

        let expected_fields: tearleads_core::canonical::StringMap<String> =
            expected["structuredFields"]
                .as_object()
                .unwrap()
                .iter()
                .map(|(k, v)| (k.clone(), v.as_str().unwrap().to_owned()))
                .collect();
        if state.structured_fields != expected_fields {
            diffs.push(format!(
                "{name}: fields {:?} != {:?}",
                state.structured_fields, expected_fields
            ));
        }

        let expected_issues: Vec<DocumentFieldValidationIssue> = expected["issues"]
            .as_array()
            .unwrap()
            .iter()
            .map(|i| {
                let message = i["message"].as_str().unwrap().to_owned();
                DocumentFieldValidationIssue {
                    is_non_string_value: message == "Expected a string value.",
                    field: i["field"].as_str().unwrap().to_owned(),
                    message,
                    value: i["value"].as_str().unwrap().to_owned(),
                }
            })
            .collect();
        if state.field_validation_issues != expected_issues {
            diffs.push(format!(
                "{name}: issues {:?} != {:?}",
                state.field_validation_issues, expected_issues
            ));
        }

        let search = extract_document_search_projection(&state, &attachments, &rows);
        check_search_parity(name, search.as_ref(), &expected["search"], &mut diffs);

        let calendar = extract_document_calendar_projection(&state, &rows);
        assert_calendar_matches(name, calendar.as_ref(), &expected["calendar"]);
    }
    assert_eq!(
        diffs,
        Vec::<String>::new(),
        "parity diffs:\n{}",
        diffs.join("\n")
    );

    for &kind in ALL_REGISTERED_DOCUMENT_KINDS {
        assert!(
            covered_kinds.contains(kind),
            "missing golden parity fixture for kind {kind}"
        );
    }
}

#[test]
fn iana_time_zone_validator_matches_real_tzdb_and_rejects_nonexistent_zones() {
    for valid in [
        "UTC",
        "GMT",
        "Etc/UTC",
        "Etc/GMT+5",
        "America/New_York",
        "america/new_york",
        "America/Argentina/Buenos_Aires",
        "Japan",
        "EST5EDT",
        "Singapore",
        "Zulu",
    ] {
        assert!(
            is_valid_iana_time_zone(valid),
            "expected valid IANA time zone: {valid}"
        );
    }
    for invalid in ["", "   ", "America/Nowhere", "Mars/Olympus", "Not/A/Zone"] {
        assert!(
            !is_valid_iana_time_zone(invalid),
            "expected invalid IANA time zone: {invalid}"
        );
    }

    // Exact 1-to-1 bijection between tearleads-client's prefix-packed IANA table and jiff-tzdb.
    let jiff_zones: BTreeSet<String> = jiff_tzdb::available().map(str::to_owned).collect();
    let mut table_zones = BTreeSet::new();
    for line in IANA_TIME_ZONES_TEXT.lines() {
        let (prefix, leaves) = match line.rsplit_once('/') {
            Some((p, rest)) => (Some(p), rest),
            None => (None, line),
        };
        for leaf in leaves.split(',') {
            let full = match prefix {
                Some(p) => format!("{p}/{leaf}"),
                None => leaf.to_owned(),
            };
            assert!(table_zones.insert(full), "duplicate zone in table");
        }
    }
    assert_eq!(table_zones, jiff_zones);
    for zone in &jiff_zones {
        assert!(
            is_valid_iana_time_zone(zone),
            "missing jiff-tzdb zone: {zone}"
        );
        assert!(
            is_valid_iana_time_zone(&zone.to_ascii_lowercase()),
            "case-insensitive lookup failed for {zone}"
        );
    }
}
