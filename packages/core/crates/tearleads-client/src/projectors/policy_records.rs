//! Projectors for `insurance_policy`, `license`, and `organization_profile`,
//! plus shared calendar extraction for identity/policy record kinds.

use tearleads_core::canonical::StringMap;

use crate::persistence::calendar::{
    NormalizedCalendarProjection, normalize_document_calendar_projection,
};

use super::helpers::{
    DocumentFieldValidationIssue, FieldOption, add_format_issue, build_birthday_calendar_item,
    build_expiration_calendar_item, concat2, field_str, get_option_label, identifier_ending,
    read_named_fields, read_string_field, validate_date_range_fields,
};
use super::identity_records::extract_contact_calendar;
use super::search_order::canonical_field_order;
use super::{ProjectedDocumentState, RawFieldValue};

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

#[inline(never)]
pub(super) fn project_insurance_policy(
    text: &str,
    raw: &[(String, RawFieldValue)],
) -> ProjectedDocumentState {
    let mut issues = Vec::new();
    let fields = read_named_fields(raw, canonical_field_order("insurance_policy"), &mut issues);
    validate_date_range_fields(
        &fields,
        "effectiveDate",
        "expirationDate",
        "Expected an expiration date on or after the effective date.",
        &mut issues,
    );
    let rx_bin_raw = field_str(&fields, "rxBin");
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

    let policy_type = field_str(&fields, "policyType").trim();
    let type_label = if policy_type == "other" {
        String::new()
    } else {
        get_option_label(INSURANCE_POLICY_TYPE_OPTIONS, policy_type)
    };
    let insurer = field_str(&fields, "insurer").trim();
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
            field_str(&fields, "policyNumber"),
            field_str(&fields, "memberId"),
        ]);
        if ending.is_empty() {
            "Untitled insurance policy".to_owned()
        } else {
            concat2("Insurance Policy ending ", &ending)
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

#[inline(never)]
pub(super) fn project_license(
    text: &str,
    raw: &[(String, RawFieldValue)],
) -> ProjectedDocumentState {
    let mut issues = Vec::new();
    let fields = read_named_fields(raw, canonical_field_order("license"), &mut issues);
    validate_date_range_fields(
        &fields,
        "issueDate",
        "expirationDate",
        "Expected an expiration date on or after the issue date.",
        &mut issues,
    );

    let license_type = field_str(&fields, "licenseType").trim();
    let type_label = if license_type == "other" {
        String::new()
    } else {
        get_option_label(LICENSE_TYPE_OPTIONS, license_type)
    };
    let jurisdiction = field_str(&fields, "jurisdiction").trim();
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
            field_str(&fields, "licenseNumber"),
            field_str(&fields, "customerId"),
        ]);
        if ending.is_empty() {
            "Untitled license".to_owned()
        } else {
            concat2("License ending ", &ending)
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

#[inline(never)]
pub(super) fn project_organization_profile(
    text: &str,
    raw: &[(String, RawFieldValue)],
) -> ProjectedDocumentState {
    let mut issues: Vec<DocumentFieldValidationIssue> = Vec::new();
    let mut fields = StringMap::new();
    for (key, _) in raw {
        if !fields.contains_key(key) {
            fields.insert(key.clone(), read_string_field(raw, key, &mut issues));
        }
    }
    let name = field_str(&fields, "name").trim();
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

#[inline(never)]
pub(super) fn extract_identity_calendar(
    kind: &str,
    title: &str,
    fields: &StringMap<String>,
) -> Option<NormalizedCalendarProjection> {
    match kind {
        "contact" => Some(extract_contact_calendar(fields)),
        "birth_certificate" => {
            let subject = field_str(fields, "fullName").trim();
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
