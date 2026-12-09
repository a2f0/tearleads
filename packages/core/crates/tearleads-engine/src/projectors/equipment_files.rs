//! Projectors for equipment, vehicles, and file-backed document kinds:
//! `tool`, `appliance`, `vehicle`, `json_file`, `image`, `audio`, `video`,
//! `pdf`, and `generic_file`.

use std::collections::BTreeMap;

use crate::crdt::document_shape::{DocumentRow, RawFieldValue};

use super::ProjectedDocumentState;
use super::helpers::{
    DocumentFieldValidationIssue, FieldOption, add_date_only_format_issue, add_date_order_issue,
    add_format_issue, get_option_label, is_valid_amount, is_valid_currency_code,
    is_valid_date_only, is_valid_reading, passthrough_avatar_photo_slot, read_string_field,
};
use super::secrets_health::row_cell;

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

pub(super) fn project_equipment(
    kind: &str,
    text: &str,
    raw: &BTreeMap<String, RawFieldValue>,
) -> ProjectedDocumentState {
    let mut issues = Vec::new();
    let keys = [
        "equipmentType",
        "make",
        "model",
        "purchaseDate",
        "serialNumber",
        "warrantyExpirationDate",
    ];
    let mut fields = BTreeMap::new();
    for key in keys {
        fields.insert(key.to_owned(), read_string_field(raw, key, &mut issues));
    }
    let purchase = fields.get("purchaseDate").map_or("", String::as_str);
    let warranty = fields
        .get("warrantyExpirationDate")
        .map_or("", String::as_str);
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
    let type_label = get_option_label(
        options,
        fields.get("equipmentType").map_or("", String::as_str),
    );
    let make = fields.get("make").map_or("", String::as_str).trim();
    let model = fields.get("model").map_or("", String::as_str).trim();
    let descriptor = [type_label.as_str(), make, model]
        .into_iter()
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    let serial = fields.get("serialNumber").map_or("", String::as_str).trim();
    let title = if !descriptor.is_empty() {
        descriptor
    } else if !serial.is_empty() {
        format!("{prefix} {serial}")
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

pub(super) fn project_vehicle(
    text: &str,
    raw: &BTreeMap<String, RawFieldValue>,
    rows: &[DocumentRow],
) -> ProjectedDocumentState {
    let mut issues = Vec::new();
    let keys = [
        "year",
        "make",
        "model",
        "vin",
        "licensePlate",
        "registrationRegion",
        "expirationDate",
        "purchaseDate",
        "purchasePrice",
        "purchaseCurrency",
        "seller",
    ];
    let mut fields = BTreeMap::new();
    for key in keys {
        fields.insert(key.to_owned(), read_string_field(raw, key, &mut issues));
    }
    validate_vehicle_fields(&fields, &mut issues);
    passthrough_avatar_photo_slot(raw, &mut fields, &mut issues);
    validate_vehicle_rows(rows, &mut issues);

    let descriptor = ["year", "make", "model"]
        .into_iter()
        .map(|k| fields.get(k).map_or("", String::as_str).trim())
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    let plate = fields.get("licensePlate").map_or("", String::as_str).trim();
    let title = if !descriptor.is_empty() {
        descriptor
    } else if !plate.is_empty() {
        format!("Vehicle {plate}")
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
    let year_raw = fields.get("year").map_or("", String::as_str);
    let year_t = year_raw.trim();
    let year_ok = year_t.is_empty()
        || (year_t.len() == 4
            && year_t.bytes().all(|b| b.is_ascii_digit())
            && year_t.parse::<u32>().is_ok_and(|y| y >= 1886));
    if !year_ok {
        add_format_issue(issues, "year", year_raw, "Expected a four-digit year.");
    }
    let vin_raw = fields.get("vin").map_or("", String::as_str);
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
        fields.get("expirationDate").map_or("", String::as_str),
    );
    add_date_only_format_issue(
        issues,
        "purchaseDate",
        fields.get("purchaseDate").map_or("", String::as_str),
    );
    let price = fields.get("purchasePrice").map_or("", String::as_str);
    if !price.trim().is_empty() && !is_valid_amount(price) {
        add_format_issue(
            issues,
            "purchasePrice",
            price,
            "Expected an amount like 1234.56.",
        );
    }
    let currency = fields.get("purchaseCurrency").map_or("", String::as_str);
    if !currency.trim().is_empty() && !is_valid_currency_code(currency) {
        add_format_issue(
            issues,
            "purchaseCurrency",
            currency,
            "Expected a three-letter currency code like USD.",
        );
    }
}

fn validate_vehicle_rows(rows: &[DocumentRow], issues: &mut Vec<DocumentFieldValidationIssue>) {
    for (idx, row) in rows.iter().enumerate() {
        let sdate = row_cell(row, "serviceDate");
        if !sdate.trim().is_empty() && !is_valid_date_only(sdate.trim()) {
            issues.push(DocumentFieldValidationIssue {
                field: format!("rows[{idx}].serviceDate"),
                message: "Expected a calendar date in YYYY-MM-DD format.".to_owned(),
                value: sdate.to_owned(),
            });
        }
        let odo = row_cell(row, "odometer");
        if !odo.trim().is_empty() && !is_valid_reading(odo) {
            issues.push(DocumentFieldValidationIssue {
                field: format!("rows[{idx}].odometer"),
                message: "Expected a number like 45120.".to_owned(),
                value: odo.to_owned(),
            });
        }
        let unit = row_cell(row, "odometerUnit");
        if !unit.trim().is_empty() && !matches!(unit.trim(), "mi" | "km") {
            issues.push(DocumentFieldValidationIssue {
                field: format!("rows[{idx}].odometerUnit"),
                message: "Expected one of mi, km.".to_owned(),
                value: unit.to_owned(),
            });
        }
        let work = row_cell(row, "work");
        if work.trim().is_empty() {
            issues.push(DocumentFieldValidationIssue {
                field: format!("rows[{idx}].work"),
                message: "Expected a value.".to_owned(),
                value: work.to_owned(),
            });
        }
        let cost = row_cell(row, "cost");
        if !cost.trim().is_empty() && !is_valid_amount(cost) {
            issues.push(DocumentFieldValidationIssue {
                field: format!("rows[{idx}].cost"),
                message: "Expected an amount like 1234.56.".to_owned(),
                value: cost.to_owned(),
            });
        }
        let currency = row_cell(row, "currency");
        if !currency.trim().is_empty() && !is_valid_currency_code(currency) {
            issues.push(DocumentFieldValidationIssue {
                field: format!("rows[{idx}].currency"),
                message: "Expected a three-letter currency code like USD.".to_owned(),
                value: currency.to_owned(),
            });
        }
    }
}

pub(super) fn project_file_kind(
    kind: &str,
    text: &str,
    raw: &BTreeMap<String, RawFieldValue>,
    extra_keys: &[&str],
    untitled: &str,
) -> ProjectedDocumentState {
    let mut issues = Vec::new();
    let mut fields = BTreeMap::new();
    if kind == "json_file" {
        let file_name = read_string_field(raw, "fileName", &mut issues);
        let title = if file_name.trim().is_empty() {
            untitled.to_owned()
        } else {
            file_name.trim().to_owned()
        };
        fields.insert("fileName".to_owned(), file_name);
        return ProjectedDocumentState {
            document_kind: kind.to_owned(),
            title,
            text: text.to_owned(),
            structured_fields: fields,
            field_validation_issues: issues,
        };
    }
    for key in ["byteLength", "fileName", "mimeType", "sourceLastModified"] {
        fields.insert(key.to_owned(), read_string_field(raw, key, &mut issues));
    }
    for &key in extra_keys {
        fields.insert(key.to_owned(), read_string_field(raw, key, &mut issues));
    }
    let file_name = fields.get("fileName").map_or("", String::as_str).trim();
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
