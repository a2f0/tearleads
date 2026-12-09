//! Projectors for `insurance_policy`, `license`, and `organization_profile`,
//! plus shared calendar extraction for identity/policy record kinds.

use std::collections::BTreeMap;

use tearleads_client::persistence::calendar::{
    NormalizedCalendarProjection, normalize_document_calendar_projection,
};

use crate::crdt::document_shape::RawFieldValue;

use super::ProjectedDocumentState;
use super::helpers::{
    DocumentFieldValidationIssue, FieldOption, add_date_only_format_issue, add_date_order_issue,
    add_format_issue, build_birthday_calendar_item, build_expiration_calendar_item,
    get_option_label, identifier_ending, read_string_field,
};
use super::identity_records::extract_contact_calendar;

const INSURANCE_POLICY_TYPE_OPTIONS: &[FieldOption] = &[
    FieldOption {
        value: "health",
        label: "Health",
    },
    FieldOption {
        value: "dental",
        label: "Dental",
    },
    FieldOption {
        value: "vision",
        label: "Vision",
    },
    FieldOption {
        value: "auto",
        label: "Auto",
    },
    FieldOption {
        value: "home",
        label: "Home",
    },
    FieldOption {
        value: "renters",
        label: "Renters",
    },
    FieldOption {
        value: "life",
        label: "Life",
    },
    FieldOption {
        value: "other",
        label: "Other",
    },
];

const LICENSE_TYPE_OPTIONS: &[FieldOption] = &[
    FieldOption {
        value: "hunting",
        label: "Hunting License",
    },
    FieldOption {
        value: "fishing",
        label: "Fishing License",
    },
    FieldOption {
        value: "hunting_fishing",
        label: "Hunting and Fishing License",
    },
    FieldOption {
        value: "trapping",
        label: "Trapping License",
    },
    FieldOption {
        value: "hunter_education",
        label: "Hunter Education Certificate",
    },
    FieldOption {
        value: "firearm",
        label: "Firearm License",
    },
    FieldOption {
        value: "concealed_carry",
        label: "Concealed Carry Permit",
    },
    FieldOption {
        value: "boating",
        label: "Boating License",
    },
    FieldOption {
        value: "other",
        label: "Other",
    },
];

pub(super) fn project_insurance_policy(
    text: &str,
    raw: &BTreeMap<String, RawFieldValue>,
) -> ProjectedDocumentState {
    let mut issues = Vec::new();
    let keys = [
        "policyType",
        "insurer",
        "planName",
        "policyNumber",
        "memberId",
        "groupNumber",
        "rxBin",
        "rxPcn",
        "rxGroup",
        "policyholder",
        "insured",
        "effectiveDate",
        "expirationDate",
        "agentName",
        "agentPhone",
    ];
    let mut fields = BTreeMap::new();
    for key in keys {
        fields.insert(key.to_owned(), read_string_field(raw, key, &mut issues));
    }
    let eff = fields.get("effectiveDate").map_or("", String::as_str);
    let exp = fields.get("expirationDate").map_or("", String::as_str);
    add_date_only_format_issue(&mut issues, "effectiveDate", eff);
    add_date_only_format_issue(&mut issues, "expirationDate", exp);
    add_date_order_issue(
        &mut issues,
        eff,
        exp,
        "expirationDate",
        "Expected an expiration date on or after the effective date.",
    );
    let rx_bin_raw = fields.get("rxBin").map_or("", String::as_str);
    let rx_bin = rx_bin_raw.trim();
    let rx_ok =
        rx_bin.is_empty() || (rx_bin.len() == 6 && rx_bin.bytes().all(|b| b.is_ascii_digit()));
    if !rx_ok {
        add_format_issue(
            &mut issues,
            "rxBin",
            rx_bin_raw,
            "Expected a 6-digit Rx BIN.",
        );
    }

    let policy_type = fields.get("policyType").map_or("", String::as_str).trim();
    let type_label = if policy_type == "other" {
        String::new()
    } else {
        get_option_label(INSURANCE_POLICY_TYPE_OPTIONS, policy_type)
    };
    let insurer = fields.get("insurer").map_or("", String::as_str).trim();
    let title = if !insurer.is_empty() || !type_label.is_empty() {
        let mut parts = Vec::new();
        if !insurer.is_empty() {
            parts.push(insurer);
        }
        if !type_label.is_empty() {
            parts.push(type_label.as_str());
        }
        parts.push("Insurance");
        parts.join(" ")
    } else {
        let ending = identifier_ending(&[
            fields.get("policyNumber").map_or("", String::as_str),
            fields.get("memberId").map_or("", String::as_str),
        ]);
        if ending.is_empty() {
            "Untitled insurance policy".to_owned()
        } else {
            format!("Insurance Policy ending {ending}")
        }
    };
    ProjectedDocumentState {
        document_kind: "insurance_policy".to_owned(),
        title,
        text: text.to_owned(),
        structured_fields: fields,
        field_validation_issues: issues,
    }
}

pub(super) fn project_license(
    text: &str,
    raw: &BTreeMap<String, RawFieldValue>,
) -> ProjectedDocumentState {
    let mut issues = Vec::new();
    let keys = [
        "licenseType",
        "holderName",
        "jurisdiction",
        "issuer",
        "licenseNumber",
        "customerId",
        "residency",
        "privileges",
        "restrictions",
        "issueDate",
        "expirationDate",
    ];
    let mut fields = BTreeMap::new();
    for key in keys {
        fields.insert(key.to_owned(), read_string_field(raw, key, &mut issues));
    }
    let issue_date = fields.get("issueDate").map_or("", String::as_str);
    let exp_date = fields.get("expirationDate").map_or("", String::as_str);
    add_date_only_format_issue(&mut issues, "issueDate", issue_date);
    add_date_only_format_issue(&mut issues, "expirationDate", exp_date);
    add_date_order_issue(
        &mut issues,
        issue_date,
        exp_date,
        "expirationDate",
        "Expected an expiration date on or after the issue date.",
    );

    let license_type = fields.get("licenseType").map_or("", String::as_str).trim();
    let type_label = if license_type == "other" {
        String::new()
    } else {
        get_option_label(LICENSE_TYPE_OPTIONS, license_type)
    };
    let jurisdiction = fields.get("jurisdiction").map_or("", String::as_str).trim();
    let title = if !type_label.is_empty() || !jurisdiction.is_empty() {
        let mut parts = Vec::new();
        if !jurisdiction.is_empty() {
            parts.push(jurisdiction);
        }
        parts.push(if type_label.is_empty() {
            "License"
        } else {
            type_label.as_str()
        });
        parts.join(" ")
    } else {
        let ending = identifier_ending(&[
            fields.get("licenseNumber").map_or("", String::as_str),
            fields.get("customerId").map_or("", String::as_str),
        ]);
        if ending.is_empty() {
            "Untitled license".to_owned()
        } else {
            format!("License ending {ending}")
        }
    };
    ProjectedDocumentState {
        document_kind: "license".to_owned(),
        title,
        text: text.to_owned(),
        structured_fields: fields,
        field_validation_issues: issues,
    }
}

pub(super) fn project_organization_profile(
    text: &str,
    raw: &BTreeMap<String, RawFieldValue>,
) -> ProjectedDocumentState {
    let mut issues: Vec<DocumentFieldValidationIssue> = Vec::new();
    let mut fields = BTreeMap::new();
    for key in raw.keys() {
        fields.insert(key.clone(), read_string_field(raw, key, &mut issues));
    }
    let name = fields.get("name").map_or("", String::as_str).trim();
    let title = if name.is_empty() {
        "Organization Profile".to_owned()
    } else {
        name.to_owned()
    };
    ProjectedDocumentState {
        document_kind: "organization_profile".to_owned(),
        title,
        text: text.to_owned(),
        structured_fields: fields,
        field_validation_issues: issues,
    }
}

pub(super) fn extract_identity_calendar(
    kind: &str,
    title: &str,
    fields: &BTreeMap<String, String>,
) -> Option<NormalizedCalendarProjection> {
    match kind {
        "contact" => Some(extract_contact_calendar(fields)),
        "birth_certificate" => {
            let subject = fields.get("fullName").map_or("", String::as_str).trim();
            let items = build_birthday_calendar_item(fields, "dateOfBirth", subject);
            Some(normalize_document_calendar_projection(&items, None))
        }
        "credit_card" => {
            let items =
                build_expiration_calendar_item(fields, "expirationDate", true, title, " expires");
            Some(normalize_document_calendar_projection(&items, None))
        }
        "drivers_license" | "passport" | "insurance_policy" | "license" => {
            let items =
                build_expiration_calendar_item(fields, "expirationDate", false, title, " expires");
            Some(normalize_document_calendar_projection(&items, None))
        }
        _ => None,
    }
}
