//! Projectors for `note`, `contact`, `drivers_license`, `credit_card`,
//! `passport`, and `birth_certificate`.

use std::collections::BTreeMap;

use crate::persistence::calendar::{
    NormalizedCalendarProjection, normalize_document_calendar_projection,
};
use crate::persistence::projections::{
    DOCUMENT_SEARCH_MAX_ATTACHMENT_CHARS, DOCUMENT_SEARCH_MAX_STRUCTURED_CHARS,
    NormalizedDocumentSearchProjection,
};

use super::helpers::{
    add_date_only_format_issue, add_format_issue, build_birthday_calendar_item,
    cap_search_projection, concat2, concat3, field_str, is_valid_year_month, join_search_parts,
    passthrough_avatar_photo_slot, read_named_fields,
};
use super::search_order::canonical_field_order;
use super::{ProjectedDocumentState, ProjectorRow, RawFieldValue};

#[inline(never)]
pub(super) fn project_note(text: &str) -> ProjectedDocumentState {
    let title = text
        .split('\n')
        .map(str::trim)
        .find(|line| !line.is_empty())
        .map_or_else(|| "Untitled note".to_owned(), str::to_owned);
    ProjectedDocumentState {
        document_kind: "note".to_owned(),
        title,
        text: text.to_owned(),
        structured_fields: BTreeMap::new(),
        field_validation_issues: Vec::new(),
    }
}

#[inline(never)]
pub(super) fn project_contact(
    text: &str,
    raw: &[(String, RawFieldValue)],
) -> ProjectedDocumentState {
    let mut issues = Vec::new();
    let mut fields = read_named_fields(
        raw,
        &[
            "birthday",
            "encapsulationPublicKey",
            "firstName",
            "isSelf",
            "lastName",
            "nickname",
            "userId",
        ],
        &mut issues,
    );
    add_date_only_format_issue(&mut issues, "birthday", field_str(&fields, "birthday"));
    passthrough_avatar_photo_slot(raw, &mut fields, &mut issues);

    let nickname = field_str(&fields, "nickname").trim();
    let title = if nickname.is_empty() {
        let full = concat3(
            field_str(&fields, "firstName"),
            " ",
            field_str(&fields, "lastName"),
        );
        let trimmed = full.trim();
        if trimmed.is_empty() {
            "Untitled contact".to_owned()
        } else {
            trimmed.to_owned()
        }
    } else {
        nickname.to_owned()
    };

    ProjectedDocumentState {
        document_kind: "contact".to_owned(),
        title,
        text: text.to_owned(),
        structured_fields: fields,
        field_validation_issues: issues,
    }
}

#[inline(never)]
pub(super) fn extract_contact_search(
    title: &str,
    text: &str,
    attachments: &[String],
    fields: &BTreeMap<String, String>,
    rows: &[ProjectorRow],
) -> NormalizedDocumentSearchProjection {
    let mut parts: Vec<&str> = vec![
        field_str(fields, "firstName"),
        field_str(fields, "lastName"),
        field_str(fields, "nickname"),
        field_str(fields, "birthday"),
    ];
    for row in rows {
        for (k, v) in &row.fields {
            if k != "recordType" {
                parts.push(v.as_str());
            }
        }
    }
    let structured_text = join_search_parts(&parts, DOCUMENT_SEARCH_MAX_STRUCTURED_CHARS);
    let attachment_text = join_search_parts(attachments, DOCUMENT_SEARCH_MAX_ATTACHMENT_CHARS);
    cap_search_projection(title, text, &structured_text, &attachment_text)
}

#[inline(never)]
pub(super) fn extract_contact_calendar(
    fields: &BTreeMap<String, String>,
) -> NormalizedCalendarProjection {
    let nickname = field_str(fields, "nickname").trim();
    let full = concat3(
        field_str(fields, "firstName"),
        " ",
        field_str(fields, "lastName"),
    );
    let subject = if nickname.is_empty() {
        full.trim()
    } else {
        nickname
    };
    let items = build_birthday_calendar_item(fields, "birthday", subject);
    normalize_document_calendar_projection(&items, None)
}

#[inline(never)]
pub(super) fn project_drivers_license(
    text: &str,
    raw: &[(String, RawFieldValue)],
) -> ProjectedDocumentState {
    let mut issues = Vec::new();
    let fields = read_named_fields(raw, canonical_field_order("drivers_license"), &mut issues);
    add_date_only_format_issue(
        &mut issues,
        "expirationDate",
        field_str(&fields, "expirationDate"),
    );
    let trimmed = field_str(&fields, "licenseId").trim();
    let title = if trimmed.is_empty() {
        "Untitled driver's license".to_owned()
    } else {
        concat2("Driver's License ", trimmed)
    };
    ProjectedDocumentState {
        document_kind: "drivers_license".to_owned(),
        title,
        text: text.to_owned(),
        structured_fields: fields,
        field_validation_issues: issues,
    }
}

#[inline(never)]
pub(super) fn project_credit_card(
    text: &str,
    raw: &[(String, RawFieldValue)],
) -> ProjectedDocumentState {
    let mut issues = Vec::new();
    let fields = read_named_fields(
        raw,
        &[
            "cardNumber",
            "cvvCode",
            "expirationDate",
            "issuer",
            "nameOnCard",
        ],
        &mut issues,
    );
    let expiration_date = field_str(&fields, "expirationDate");
    if !expiration_date.is_empty() && !is_valid_year_month(expiration_date) {
        add_format_issue(
            &mut issues,
            "expirationDate",
            expiration_date,
            "Expected a card expiration month in YYYY-MM format.",
        );
    }

    let trimmed_issuer = field_str(&fields, "issuer").trim();
    let name_on_card = field_str(&fields, "nameOnCard").trim();
    let digits: String = field_str(&fields, "cardNumber")
        .chars()
        .filter(char::is_ascii_digit)
        .collect();
    let title = if digits.len() >= 4 {
        let prefix = if trimmed_issuer.is_empty() {
            "Credit Card"
        } else {
            trimmed_issuer
        };
        let tail = digits.get(digits.len().saturating_sub(4)..).unwrap_or("");
        concat3(prefix, " ending in ", tail)
    } else if !trimmed_issuer.is_empty() {
        trimmed_issuer.to_owned()
    } else if !name_on_card.is_empty() {
        concat2("Credit Card ", name_on_card)
    } else {
        "Untitled credit card".to_owned()
    };

    ProjectedDocumentState {
        document_kind: "credit_card".to_owned(),
        title,
        text: text.to_owned(),
        structured_fields: fields,
        field_validation_issues: issues,
    }
}

#[inline(never)]
pub(super) fn extract_credit_card_search(
    title: &str,
    text: &str,
    attachments: &[String],
    fields: &BTreeMap<String, String>,
) -> NormalizedDocumentSearchProjection {
    let structured_text = join_search_parts(
        &[
            field_str(fields, "issuer"),
            field_str(fields, "nameOnCard"),
            field_str(fields, "expirationDate"),
        ],
        DOCUMENT_SEARCH_MAX_STRUCTURED_CHARS,
    );
    let attachment_text = join_search_parts(attachments, DOCUMENT_SEARCH_MAX_ATTACHMENT_CHARS);
    cap_search_projection(title, text, &structured_text, &attachment_text)
}

#[inline(never)]
pub(super) fn project_passport(
    text: &str,
    raw: &[(String, RawFieldValue)],
) -> ProjectedDocumentState {
    let mut issues = Vec::new();
    let fields = read_named_fields(raw, canonical_field_order("passport"), &mut issues);
    add_date_only_format_issue(
        &mut issues,
        "expirationDate",
        field_str(&fields, "expirationDate"),
    );
    let passport_number = field_str(&fields, "passportNumber").trim();
    let full_name = field_str(&fields, "fullName").trim();
    let title = if !passport_number.is_empty() {
        concat2("Passport ", passport_number)
    } else if !full_name.is_empty() {
        concat2("Passport ", full_name)
    } else {
        "Untitled passport".to_owned()
    };
    ProjectedDocumentState {
        document_kind: "passport".to_owned(),
        title,
        text: text.to_owned(),
        structured_fields: fields,
        field_validation_issues: issues,
    }
}

#[inline(never)]
pub(super) fn project_birth_certificate(
    text: &str,
    raw: &[(String, RawFieldValue)],
) -> ProjectedDocumentState {
    let mut issues = Vec::new();
    let fields = read_named_fields(raw, canonical_field_order("birth_certificate"), &mut issues);
    add_date_only_format_issue(
        &mut issues,
        "dateOfBirth",
        field_str(&fields, "dateOfBirth"),
    );
    add_date_only_format_issue(&mut issues, "issueDate", field_str(&fields, "issueDate"));
    let name = field_str(&fields, "fullName").trim();
    let num = field_str(&fields, "certificateNumber").trim();
    let detail = if name.is_empty() { num } else { name };
    let title = if detail.is_empty() {
        "Untitled birth certificate".to_owned()
    } else {
        concat2("Birth Certificate ", detail)
    };
    ProjectedDocumentState {
        document_kind: "birth_certificate".to_owned(),
        title,
        text: text.to_owned(),
        structured_fields: fields,
        field_validation_issues: issues,
    }
}
