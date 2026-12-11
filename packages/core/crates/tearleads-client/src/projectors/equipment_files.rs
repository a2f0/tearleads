//! Projectors for equipment, vehicles, and file-backed document kinds:
//! `tool`, `appliance`, `vehicle`, `json_file`, `image`, `audio`, `video`,
//! `pdf`, and `generic_file`.

use std::collections::BTreeMap;

use super::helpers::{
    DocumentFieldValidationIssue, FieldOption, add_date_only_format_issue, add_date_order_issue,
    add_format_issue, concat2, concat3, field_str, get_option_label, is_valid_amount,
    is_valid_currency_code, is_valid_date_only, is_valid_reading, passthrough_avatar_photo_slot,
    push_row_issue, read_named_fields,
};
use super::search_order::canonical_field_order;
use super::secrets_health::row_cell;
use super::{ProjectedDocumentState, ProjectorRow, RawFieldValue};

const TOOL_TYPE_OPTIONS: &[FieldOption] = &[
    FieldOption {
        value: "chainsaw",
        label: "Chainsaw",
    },
    FieldOption {
        value: "circular_saw",
        label: "Circular Saw",
    },
    FieldOption {
        value: "drill",
        label: "Drill",
    },
    FieldOption {
        value: "hedge_trimmer",
        label: "Hedge Trimmer",
    },
    FieldOption {
        value: "impact_driver",
        label: "Impact Driver",
    },
    FieldOption {
        value: "lawn_mower",
        label: "Lawn Mower",
    },
    FieldOption {
        value: "leaf_blower",
        label: "Leaf Blower",
    },
    FieldOption {
        value: "pressure_washer",
        label: "Pressure Washer",
    },
    FieldOption {
        value: "sander",
        label: "Sander",
    },
    FieldOption {
        value: "snow_blower",
        label: "Snow Blower",
    },
    FieldOption {
        value: "weed_wacker",
        label: "Weed Wacker",
    },
];

const APPLIANCE_TYPE_OPTIONS: &[FieldOption] = &[
    FieldOption {
        value: "air_conditioner",
        label: "Air Conditioner",
    },
    FieldOption {
        value: "dishwasher",
        label: "Dishwasher",
    },
    FieldOption {
        value: "dryer",
        label: "Dryer",
    },
    FieldOption {
        value: "freezer",
        label: "Freezer",
    },
    FieldOption {
        value: "microwave",
        label: "Microwave",
    },
    FieldOption {
        value: "oven",
        label: "Oven",
    },
    FieldOption {
        value: "range",
        label: "Range",
    },
    FieldOption {
        value: "refrigerator",
        label: "Refrigerator",
    },
    FieldOption {
        value: "washing_machine",
        label: "Washing Machine",
    },
    FieldOption {
        value: "water_heater",
        label: "Water Heater",
    },
];

#[inline(never)]
pub(super) fn project_equipment(
    kind: &str,
    text: &str,
    raw: &[(String, RawFieldValue)],
) -> ProjectedDocumentState {
    let mut issues = Vec::new();
    let mut fields = read_named_fields(raw, canonical_field_order(kind), &mut issues);
    let purchase = field_str(&fields, "purchaseDate");
    let warranty = field_str(&fields, "warrantyExpirationDate");
    add_date_only_format_issue(&mut issues, "purchaseDate", purchase);
    add_date_only_format_issue(&mut issues, "warrantyExpirationDate", warranty);
    add_date_order_issue(
        &mut issues,
        purchase,
        warranty,
        "warrantyExpirationDate",
        "Expected a warranty expiration date on or after the purchase date.",
    );
    passthrough_avatar_photo_slot(raw, &mut fields, &mut issues);

    let (options, prefix, untitled) = if kind == "appliance" {
        (APPLIANCE_TYPE_OPTIONS, "Appliance", "Untitled appliance")
    } else {
        (TOOL_TYPE_OPTIONS, "Tool", "Untitled tool")
    };
    let type_label = get_option_label(options, field_str(&fields, "equipmentType"));
    let make = field_str(&fields, "make").trim();
    let model = field_str(&fields, "model").trim();
    let descriptor = [type_label.as_str(), make, model]
        .into_iter()
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    let serial = field_str(&fields, "serialNumber").trim();
    let title = if !descriptor.is_empty() {
        descriptor
    } else if !serial.is_empty() {
        concat3(prefix, " ", serial)
    } else {
        untitled.to_owned()
    };
    ProjectedDocumentState {
        document_kind: kind.to_owned(),
        title,
        text: text.to_owned(),
        structured_fields: fields,
        field_validation_issues: issues,
    }
}

#[inline(never)]
pub(super) fn project_vehicle(
    text: &str,
    raw: &[(String, RawFieldValue)],
    rows: &[ProjectorRow],
) -> ProjectedDocumentState {
    let mut issues = Vec::new();
    let mut fields = read_named_fields(raw, canonical_field_order("vehicle"), &mut issues);
    validate_vehicle_fields(&fields, &mut issues);
    passthrough_avatar_photo_slot(raw, &mut fields, &mut issues);
    validate_vehicle_rows(rows, &mut issues);

    let descriptor = ["year", "make", "model"]
        .into_iter()
        .map(|k| field_str(&fields, k).trim())
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    let plate = field_str(&fields, "licensePlate").trim();
    let title = if !descriptor.is_empty() {
        descriptor
    } else if !plate.is_empty() {
        concat2("Vehicle ", plate)
    } else {
        "Untitled vehicle".to_owned()
    };
    ProjectedDocumentState {
        document_kind: "vehicle".to_owned(),
        title,
        text: text.to_owned(),
        structured_fields: fields,
        field_validation_issues: issues,
    }
}

fn validate_vehicle_fields(
    fields: &BTreeMap<String, String>,
    issues: &mut Vec<DocumentFieldValidationIssue>,
) {
    let year_raw = field_str(fields, "year");
    let year_t = year_raw.trim();
    let year_ok = year_t.is_empty()
        || (year_t.len() == 4
            && year_t.bytes().all(|b| b.is_ascii_digit())
            && year_t.parse::<u32>().is_ok_and(|y| y >= 1886));
    if !year_ok {
        add_format_issue(issues, "year", year_raw, "Expected a four-digit year.");
    }
    let vin_raw = field_str(fields, "vin");
    let vin_t = vin_raw.trim();
    let vin_ok =
        vin_t.is_empty() || (vin_t.len() <= 17 && vin_t.bytes().all(|b| b.is_ascii_alphanumeric()));
    if !vin_ok {
        add_format_issue(
            issues,
            "vin",
            vin_raw,
            "Expected up to 17 letters and digits.",
        );
    }
    add_date_only_format_issue(
        issues,
        "expirationDate",
        field_str(fields, "expirationDate"),
    );
    add_date_only_format_issue(issues, "purchaseDate", field_str(fields, "purchaseDate"));
    let price = field_str(fields, "purchasePrice");
    if !price.trim().is_empty() && !is_valid_amount(price) {
        add_format_issue(
            issues,
            "purchasePrice",
            price,
            "Expected an amount like 1234.56.",
        );
    }
    let currency = field_str(fields, "purchaseCurrency");
    if !currency.trim().is_empty() && !is_valid_currency_code(currency) {
        add_format_issue(
            issues,
            "purchaseCurrency",
            currency,
            "Expected a three-letter currency code like USD.",
        );
    }
}

fn validate_vehicle_rows(rows: &[ProjectorRow], issues: &mut Vec<DocumentFieldValidationIssue>) {
    for (idx, row) in rows.iter().enumerate() {
        let sdate = row_cell(row, "serviceDate");
        if !sdate.trim().is_empty() && !is_valid_date_only(sdate.trim()) {
            push_row_issue(
                issues,
                idx,
                "serviceDate",
                "Expected a calendar date in YYYY-MM-DD format.",
                sdate,
            );
        }
        let odo = row_cell(row, "odometer");
        if !odo.trim().is_empty() && !is_valid_reading(odo) {
            push_row_issue(
                issues,
                idx,
                "odometer",
                "Expected a number like 45120.",
                odo,
            );
        }
        let unit = row_cell(row, "odometerUnit");
        if !unit.trim().is_empty() && !matches!(unit.trim(), "mi" | "km") {
            push_row_issue(issues, idx, "odometerUnit", "Expected one of mi, km.", unit);
        }
        let work = row_cell(row, "work");
        if work.trim().is_empty() {
            push_row_issue(issues, idx, "work", "Expected a value.", work);
        }
        let cost = row_cell(row, "cost");
        if !cost.trim().is_empty() && !is_valid_amount(cost) {
            push_row_issue(
                issues,
                idx,
                "cost",
                "Expected an amount like 1234.56.",
                cost,
            );
        }
        let currency = row_cell(row, "currency");
        if !currency.trim().is_empty() && !is_valid_currency_code(currency) {
            push_row_issue(
                issues,
                idx,
                "currency",
                "Expected a three-letter currency code like USD.",
                currency,
            );
        }
    }
}

#[inline(never)]
pub(super) fn project_file_kind(
    kind: &str,
    text: &str,
    raw: &[(String, RawFieldValue)],
    untitled: &str,
) -> ProjectedDocumentState {
    let mut issues = Vec::new();
    let fields = read_named_fields(raw, canonical_field_order(kind), &mut issues);
    let file_name = field_str(&fields, "fileName").trim();
    let title = if file_name.is_empty() {
        untitled.to_owned()
    } else {
        file_name.to_owned()
    };
    ProjectedDocumentState {
        document_kind: kind.to_owned(),
        title,
        text: text.to_owned(),
        structured_fields: fields,
        field_validation_issues: issues,
    }
}
