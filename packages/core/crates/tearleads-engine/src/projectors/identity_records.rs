//! Projectors for `note`, `contact`, `drivers_license`, `credit_card`,
//! `passport`, and `birth_certificate`.

use std::collections::BTreeMap;

use tearleads_client::persistence::calendar::{
    NormalizedCalendarProjection, normalize_document_calendar_projection,
};
use tearleads_client::persistence::projections::{
    DOCUMENT_SEARCH_MAX_ATTACHMENT_CHARS, DOCUMENT_SEARCH_MAX_STRUCTURED_CHARS,
    NormalizedDocumentSearchProjection,
};

use crate::crdt::document_shape::{DocumentRow, RawFieldValue};

use super::ProjectedDocumentState;
use super::helpers::{
    add_date_only_format_issue, add_format_issue, build_birthday_calendar_item,
    cap_search_projection, is_valid_year_month, join_search_parts, passthrough_avatar_photo_slot,
    read_string_field,
};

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

pub(super) fn project_contact(
    text: &str,
    raw: &BTreeMap<String, RawFieldValue>,
) -> ProjectedDocumentState {
    let mut issues = Vec::new();
    let birthday = read_string_field(raw, "birthday", &mut issues);
    let enc_pk = read_string_field(raw, "encapsulationPublicKey", &mut issues);
    let first_name = read_string_field(raw, "firstName", &mut issues);
    let is_self = read_string_field(raw, "isSelf", &mut issues);
    let last_name = read_string_field(raw, "lastName", &mut issues);
    let nickname = read_string_field(raw, "nickname", &mut issues);
    let user_id = read_string_field(raw, "userId", &mut issues);
    add_date_only_format_issue(&mut issues, "birthday", &birthday);

    let title = if nickname.trim().is_empty() {
        let full = format!("{first_name} {last_name}");
        let trimmed = full.trim();
        if trimmed.is_empty() {
            "Untitled contact".to_owned()
        } else {
            trimmed.to_owned()
        }
    } else {
        nickname.trim().to_owned()
    };

    let mut fields = BTreeMap::new();
    fields.insert("birthday".to_owned(), birthday);
    fields.insert("encapsulationPublicKey".to_owned(), enc_pk);
    fields.insert("firstName".to_owned(), first_name);
    fields.insert("isSelf".to_owned(), is_self);
    fields.insert("lastName".to_owned(), last_name);
    fields.insert("nickname".to_owned(), nickname);
    fields.insert("userId".to_owned(), user_id);
    passthrough_avatar_photo_slot(raw, &mut fields, &mut issues);

    ProjectedDocumentState {
        document_kind: "contact".to_owned(),
        title,
        text: text.to_owned(),
        structured_fields: fields,
        field_validation_issues: issues,
    }
}

pub(super) fn extract_contact_search(
    title: &str,
    text: &str,
    attachments: &[String],
    fields: &BTreeMap<String, String>,
    rows: &[DocumentRow],
) -> NormalizedDocumentSearchProjection {
    let mut parts: Vec<&str> = vec![
        fields.get("firstName").map_or("", String::as_str),
        fields.get("lastName").map_or("", String::as_str),
        fields.get("nickname").map_or("", String::as_str),
        fields.get("birthday").map_or("", String::as_str),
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

pub(super) fn extract_contact_calendar(
    fields: &BTreeMap<String, String>,
) -> NormalizedCalendarProjection {
    let nickname = fields.get("nickname").map_or("", String::as_str).trim();
    let full = format!(
        "{} {}",
        fields.get("firstName").map_or("", String::as_str),
        fields.get("lastName").map_or("", String::as_str)
    );
    let subject = if nickname.is_empty() {
        full.trim()
    } else {
        nickname
    };
    let items = build_birthday_calendar_item(fields, "birthday", subject);
    normalize_document_calendar_projection(&items, None)
}

pub(super) fn project_drivers_license(
    text: &str,
    raw: &BTreeMap<String, RawFieldValue>,
) -> ProjectedDocumentState {
    let mut issues = Vec::new();
    let expiration_date = read_string_field(raw, "expirationDate", &mut issues);
    let license_id = read_string_field(raw, "licenseId", &mut issues);
    add_date_only_format_issue(&mut issues, "expirationDate", &expiration_date);
    let trimmed = license_id.trim();
    let title = if trimmed.is_empty() {
        "Untitled driver's license".to_owned()
    } else {
        format!("Driver's License {trimmed}")
    };
    let mut fields = BTreeMap::new();
    fields.insert("expirationDate".to_owned(), expiration_date);
    fields.insert("licenseId".to_owned(), license_id);
    ProjectedDocumentState {
        document_kind: "drivers_license".to_owned(),
        title,
        text: text.to_owned(),
        structured_fields: fields,
        field_validation_issues: issues,
    }
}

pub(super) fn project_credit_card(
    text: &str,
    raw: &BTreeMap<String, RawFieldValue>,
) -> ProjectedDocumentState {
    let mut issues = Vec::new();
    let card_number = read_string_field(raw, "cardNumber", &mut issues);
    let cvv_code = read_string_field(raw, "cvvCode", &mut issues);
    let expiration_date = read_string_field(raw, "expirationDate", &mut issues);
    let card_issuer = read_string_field(raw, "issuer", &mut issues);
    let name_on_card = read_string_field(raw, "nameOnCard", &mut issues);
    if !expiration_date.is_empty() && !is_valid_year_month(&expiration_date) {
        add_format_issue(
            &mut issues,
            "expirationDate",
            &expiration_date,
            "Expected a card expiration month in YYYY-MM format.",
        );
    }

    let trimmed_issuer = card_issuer.trim();
    let digits: String = card_number.chars().filter(char::is_ascii_digit).collect();
    let title = if digits.len() >= 4 {
        let prefix = if trimmed_issuer.is_empty() {
            "Credit Card"
        } else {
            trimmed_issuer
        };
        let tail = digits.get(digits.len().saturating_sub(4)..).unwrap_or("");
        format!("{prefix} ending in {tail}")
    } else if !trimmed_issuer.is_empty() {
        trimmed_issuer.to_owned()
    } else if !name_on_card.trim().is_empty() {
        format!("Credit Card {}", name_on_card.trim())
    } else {
        "Untitled credit card".to_owned()
    };

    let mut fields = BTreeMap::new();
    fields.insert("cardNumber".to_owned(), card_number);
    fields.insert("cvvCode".to_owned(), cvv_code);
    fields.insert("expirationDate".to_owned(), expiration_date);
    fields.insert("issuer".to_owned(), card_issuer);
    fields.insert("nameOnCard".to_owned(), name_on_card);
    ProjectedDocumentState {
        document_kind: "credit_card".to_owned(),
        title,
        text: text.to_owned(),
        structured_fields: fields,
        field_validation_issues: issues,
    }
}

pub(super) fn extract_credit_card_search(
    title: &str,
    text: &str,
    attachments: &[String],
    fields: &BTreeMap<String, String>,
) -> NormalizedDocumentSearchProjection {
    let structured_text = join_search_parts(
        &[
            fields.get("issuer").map_or("", String::as_str),
            fields.get("nameOnCard").map_or("", String::as_str),
            fields.get("expirationDate").map_or("", String::as_str),
        ],
        DOCUMENT_SEARCH_MAX_STRUCTURED_CHARS,
    );
    let attachment_text = join_search_parts(attachments, DOCUMENT_SEARCH_MAX_ATTACHMENT_CHARS);
    cap_search_projection(title, text, &structured_text, &attachment_text)
}

pub(super) fn project_passport(
    text: &str,
    raw: &BTreeMap<String, RawFieldValue>,
) -> ProjectedDocumentState {
    let mut issues = Vec::new();
    let expiration_date = read_string_field(raw, "expirationDate", &mut issues);
    let full_name = read_string_field(raw, "fullName", &mut issues);
    let issuing_country = read_string_field(raw, "issuingCountry", &mut issues);
    let passport_number = read_string_field(raw, "passportNumber", &mut issues);
    add_date_only_format_issue(&mut issues, "expirationDate", &expiration_date);
    let title = if !passport_number.trim().is_empty() {
        format!("Passport {}", passport_number.trim())
    } else if !full_name.trim().is_empty() {
        format!("Passport {}", full_name.trim())
    } else {
        "Untitled passport".to_owned()
    };
    let mut fields = BTreeMap::new();
    fields.insert("expirationDate".to_owned(), expiration_date);
    fields.insert("fullName".to_owned(), full_name);
    fields.insert("issuingCountry".to_owned(), issuing_country);
    fields.insert("passportNumber".to_owned(), passport_number);
    ProjectedDocumentState {
        document_kind: "passport".to_owned(),
        title,
        text: text.to_owned(),
        structured_fields: fields,
        field_validation_issues: issues,
    }
}

pub(super) fn project_birth_certificate(
    text: &str,
    raw: &BTreeMap<String, RawFieldValue>,
) -> ProjectedDocumentState {
    let mut issues = Vec::new();
    let keys = [
        "certificateNumber",
        "fullName",
        "dateOfBirth",
        "placeOfBirth",
        "parentNames",
        "issuingAuthority",
        "issueDate",
    ];
    let mut fields = BTreeMap::new();
    for key in keys {
        fields.insert(key.to_owned(), read_string_field(raw, key, &mut issues));
    }
    let dob = fields.get("dateOfBirth").map_or("", String::as_str);
    let issue_date = fields.get("issueDate").map_or("", String::as_str);
    add_date_only_format_issue(&mut issues, "dateOfBirth", dob);
    add_date_only_format_issue(&mut issues, "issueDate", issue_date);
    let name = fields.get("fullName").map_or("", String::as_str).trim();
    let num = fields
        .get("certificateNumber")
        .map_or("", String::as_str)
        .trim();
    let detail = if name.is_empty() { num } else { name };
    let title = if detail.is_empty() {
        "Untitled birth certificate".to_owned()
    } else {
        format!("Birth Certificate {detail}")
    };
    ProjectedDocumentState {
        document_kind: "birth_certificate".to_owned(),
        title,
        text: text.to_owned(),
        structured_fields: fields,
        field_validation_issues: issues,
    }
}
