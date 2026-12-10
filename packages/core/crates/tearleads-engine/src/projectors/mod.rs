//! All 26 Tearleads document projectors (titles, field & row validation,
//! secret-filtered search projection, calendar extraction, and
//! `contact_projection` row derivation) matching
//! `packages/app-domain/src/document-projectors/appDocumentProjectors.ts`.

mod calendar_extractors;
mod equipment_files;
/// Shared field readers, formatters, search helpers, and calendar builders.
pub mod helpers;
mod identity_records;
mod lists_calendar;
mod policy_records;
mod search_order;
mod secrets_health;
mod validators;

use std::collections::BTreeMap;

use loro::LoroDoc;
use tearleads_client::persistence::calendar::NormalizedCalendarProjection;
use tearleads_client::persistence::projections::{
    DOCUMENT_SEARCH_MAX_TYPE_CHARS, NormalizedDocumentSearchProjection,
    extract_default_document_search_projection, normalize_document_search_text,
};
pub use tearleads_client::repos::documents::ContactProjectionRecord;

use crate::crdt::document_shape::{
    DEFAULT_DOCUMENT_KIND, DocumentRow, RawFieldValue, list_document_rows, read_document_kind,
    read_document_text, read_raw_structured_fields,
};

use self::calendar_extractors::extract_tracker_calendar;
use self::equipment_files::{project_equipment, project_file_kind, project_vehicle};
pub use self::helpers::DocumentFieldValidationIssue;
use self::helpers::{is_truthy_structured_field, nullable_field, read_string_field};
use self::identity_records::{
    extract_contact_search, extract_credit_card_search, project_birth_certificate, project_contact,
    project_credit_card, project_drivers_license, project_note, project_passport,
};
use self::lists_calendar::{extract_custom_tracker_search, project_calendar, project_todo_list};
use self::policy_records::{
    extract_identity_calendar, project_insurance_policy, project_license,
    project_organization_profile,
};
use self::search_order::{ordered_search_fields, ordered_search_row_fields};
use self::secrets_health::{
    project_blood_pressure, project_env_file, project_eyeglass_prescription, project_medication,
    project_passcode, project_weight,
};

/// System-only organization profile document kind (excluded from search/calendar summaries).
pub const ORGANIZATION_PROFILE_DOCUMENT_KIND: &str = "organization_profile";

/// All 26 registered document projector kinds in canonical order matching
/// `APP_DOCUMENT_PROJECTOR_DEFINITIONS`.
pub const ALL_REGISTERED_DOCUMENT_KINDS: &[&str] = &[
    "note",
    "contact",
    "drivers_license",
    "credit_card",
    "passport",
    "birth_certificate",
    "insurance_policy",
    "license",
    "env_file",
    "passcode",
    "blood_pressure",
    "eyeglass_prescription",
    "medication",
    "weight",
    "todo_list",
    "calendar",
    "tool",
    "appliance",
    "vehicle",
    "json_file",
    "image",
    "audio",
    "video",
    "pdf",
    "generic_file",
    "organization_profile",
];

/// Projected state of a structured document matching `StoredDocumentState`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProjectedDocumentState {
    /// Stored document kind.
    pub document_kind: String,
    /// Derived display title.
    pub title: String,
    /// Plain body text from `LoroText("text")`.
    pub text: String,
    /// Projected stringified structured fields.
    pub structured_fields: BTreeMap<String, String>,
    /// Validation issues collected across structured fields and rows.
    pub field_validation_issues: Vec<DocumentFieldValidationIssue>,
}

/// Returns `true` when `kind` is excluded from search and calendar summaries.
#[must_use]
pub fn is_hidden_summary_kind(kind: &str) -> bool {
    kind == ORGANIZATION_PROFILE_DOCUMENT_KIND
}

/// Humanizes an unregistered document kind string (`humanizeDocumentKind`).
#[must_use]
pub fn humanize_document_kind(kind: &str) -> String {
    let label = kind
        .trim()
        .split(|c: char| c.is_whitespace() || c == '_' || c == '-')
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase();
    if label.is_empty() {
        "document".to_owned()
    } else {
        label
    }
}

/// Returns the human-readable document type label (`getStoredDocumentTypeLabel`).
#[must_use]
pub fn get_document_type_label(kind: &str) -> String {
    match kind {
        "note" => "note".to_owned(),
        "contact" => "contact".to_owned(),
        "drivers_license" => "driver's license".to_owned(),
        "credit_card" => "credit card".to_owned(),
        "passport" => "passport".to_owned(),
        "birth_certificate" => "birth certificate".to_owned(),
        "insurance_policy" => "insurance policy".to_owned(),
        "license" => "license".to_owned(),
        "env_file" => ".env file".to_owned(),
        "passcode" => "passcode".to_owned(),
        "blood_pressure" => "blood pressure tracker".to_owned(),
        "eyeglass_prescription" => "eyeglass prescription".to_owned(),
        "medication" => "medication".to_owned(),
        "weight" => "weight tracker".to_owned(),
        "todo_list" => "to-do list".to_owned(),
        "calendar" => "calendar".to_owned(),
        "tool" => "tool".to_owned(),
        "appliance" => "appliance".to_owned(),
        "vehicle" => "vehicle".to_owned(),
        "json_file" => "JSON file".to_owned(),
        "image" => "image".to_owned(),
        "audio" => "audio".to_owned(),
        "video" => "video".to_owned(),
        "pdf" => "PDF".to_owned(),
        "generic_file" => "file".to_owned(),
        "organization_profile" => "organization profile".to_owned(),
        other => humanize_document_kind(other),
    }
}

/// Returns the searchable document type labels and aliases indexed in
/// `document_search_content.type_text`, matching `APP_DOCUMENT_PROJECTOR_DEFINITIONS`.
///
/// Kept in lockstep with `packages/app-domain/src/document-types/**` via the
/// golden vectors in `src/fixtures/ts_projector_parity_*.jsonl`, checked on the
/// TypeScript side by `packages/app/src/document-types/documentSearchProjectors.test.ts`
/// and on the Rust side by `projector_parity_tests.rs`.
#[must_use]
pub fn get_document_search_type_text(kind: &str) -> String {
    let raw = match kind {
        "note" => "note notes".to_owned(),
        "contact" => "contact contacts".to_owned(),
        "drivers_license" => "driver's license drivers license licenses".to_owned(),
        "credit_card" => "credit card cards".to_owned(),
        "passport" => "passport passports".to_owned(),
        "birth_certificate" => "birth certificate certificates".to_owned(),
        "insurance_policy" => "insurance policy policies".to_owned(),
        "license" => "license licenses permit permits".to_owned(),
        "env_file" => ".env file files dotenv".to_owned(),
        "passcode" => "passcode passcodes".to_owned(),
        "blood_pressure" => "blood pressure tracker trackers".to_owned(),
        "eyeglass_prescription" => "eyeglass prescription eyeglasses prescriptions".to_owned(),
        "medication" => "medication medications".to_owned(),
        "weight" => "weight tracker trackers".to_owned(),
        "todo_list" => "to-do list todo list todos lists".to_owned(),
        "calendar" => "calendar calendars".to_owned(),
        "tool" => "tool tools".to_owned(),
        "appliance" => "appliance appliances".to_owned(),
        "vehicle" => "vehicle vehicles".to_owned(),
        "json_file" => "JSON file files".to_owned(),
        "image" => "image images".to_owned(),
        "audio" => "audio".to_owned(),
        "video" => "video videos".to_owned(),
        "pdf" => "PDF pdfs".to_owned(),
        "generic_file" => "file files".to_owned(),
        "organization_profile" => "organization profile".to_owned(),
        other => humanize_document_kind(other),
    };
    normalize_document_search_text(&raw, DOCUMENT_SEARCH_MAX_TYPE_CHARS)
}

/// Returns the untitled fallback title for `kind` (`getUntitledDocumentTitle`).
#[must_use]
pub fn get_untitled_document_title(kind: &str) -> String {
    match kind {
        "note" => "Untitled note".to_owned(),
        "contact" => "Untitled contact".to_owned(),
        "drivers_license" => "Untitled driver's license".to_owned(),
        "credit_card" => "Untitled credit card".to_owned(),
        "passport" => "Untitled passport".to_owned(),
        "birth_certificate" => "Untitled birth certificate".to_owned(),
        "insurance_policy" => "Untitled insurance policy".to_owned(),
        "license" => "Untitled license".to_owned(),
        "env_file" => "Untitled .env file".to_owned(),
        "passcode" => "Untitled passcode".to_owned(),
        "blood_pressure" => "Blood Pressure Tracker".to_owned(),
        "eyeglass_prescription" => "Untitled eyeglass prescription".to_owned(),
        "medication" => "Untitled medication".to_owned(),
        "weight" => "Weight Tracker".to_owned(),
        "todo_list" => "Untitled to-do list".to_owned(),
        "calendar" => "Untitled calendar".to_owned(),
        "tool" => "Untitled tool".to_owned(),
        "appliance" => "Untitled appliance".to_owned(),
        "vehicle" => "Untitled vehicle".to_owned(),
        "json_file" => "Untitled JSON file".to_owned(),
        "image" => "Untitled image".to_owned(),
        "audio" => "Untitled audio".to_owned(),
        "video" => "Untitled video".to_owned(),
        "pdf" => "Untitled PDF".to_owned(),
        "generic_file" => "Untitled file".to_owned(),
        "organization_profile" => "Organization Profile".to_owned(),
        other => format!("Untitled {}", get_document_type_label(other)),
    }
}

/// Projects raw document inputs through the matching projector for `kind`
/// (or the default generic structured projector for unregistered kinds).
#[must_use]
pub fn project_document_state(
    kind: &str,
    text: &str,
    raw_fields: &BTreeMap<String, RawFieldValue>,
    rows: &[DocumentRow],
) -> ProjectedDocumentState {
    match kind {
        DEFAULT_DOCUMENT_KIND => project_note(text),
        "contact" => project_contact(text, raw_fields),
        "drivers_license" => project_drivers_license(text, raw_fields),
        "credit_card" => project_credit_card(text, raw_fields),
        "passport" => project_passport(text, raw_fields),
        "birth_certificate" => project_birth_certificate(text, raw_fields),
        "insurance_policy" => project_insurance_policy(text, raw_fields),
        "license" => project_license(text, raw_fields),
        "env_file" => project_env_file(text, raw_fields, rows),
        "passcode" => project_passcode(text, raw_fields, rows),
        "blood_pressure" => project_blood_pressure(text, raw_fields, rows),
        "eyeglass_prescription" => project_eyeglass_prescription(text, raw_fields),
        "medication" => project_medication(text, raw_fields, rows),
        "weight" => project_weight(text, raw_fields, rows),
        "todo_list" => project_todo_list(text, raw_fields, rows),
        "calendar" => project_calendar(text, raw_fields, rows),
        "tool" | "appliance" => project_equipment(kind, text, raw_fields),
        "vehicle" => project_vehicle(text, raw_fields, rows),
        "json_file" => project_file_kind(kind, text, raw_fields, &[], "Untitled JSON file"),
        "image" => project_file_kind(
            kind,
            text,
            raw_fields,
            &["height", "width"],
            "Untitled image",
        ),
        "audio" => project_file_kind(kind, text, raw_fields, &["durationMs"], "Untitled audio"),
        "video" => project_file_kind(
            kind,
            text,
            raw_fields,
            &["durationMs", "height", "width"],
            "Untitled video",
        ),
        "pdf" => project_file_kind(kind, text, raw_fields, &["pageCount"], "Untitled PDF"),
        "generic_file" => project_file_kind(kind, text, raw_fields, &[], "Untitled file"),
        ORGANIZATION_PROFILE_DOCUMENT_KIND => project_organization_profile(text, raw_fields),
        other => {
            let mut issues = Vec::new();
            let mut fields = BTreeMap::new();
            for key in raw_fields.keys() {
                fields.insert(key.clone(), read_string_field(raw_fields, key, &mut issues));
            }
            ProjectedDocumentState {
                document_kind: other.to_owned(),
                title: get_untitled_document_title(other),
                text: text.to_owned(),
                structured_fields: fields,
                field_validation_issues: issues,
            }
        }
    }
}

/// Reads and projects a [`LoroDoc`] using pre-read rows without mutating it.
#[must_use]
pub fn project_loro_document_with_rows(
    doc: &LoroDoc,
    rows: &[DocumentRow],
) -> ProjectedDocumentState {
    let kind = read_document_kind(doc);
    let text = read_document_text(doc);
    let raw_fields = read_raw_structured_fields(doc);
    project_document_state(&kind, &text, &raw_fields, rows)
}

/// Reads and projects a [`LoroDoc`] without mutating it.
#[must_use]
pub fn project_loro_document(doc: &LoroDoc) -> ProjectedDocumentState {
    let rows = list_document_rows(doc);
    project_loro_document_with_rows(doc, &rows)
}

/// Extracts the secret-filtered, capped search projection for a projected
/// document matching TypeScript field and row ordering across all 26 kinds.
/// Returns `None` for hidden summary kinds (`organization_profile`).
#[must_use]
pub fn extract_document_search_projection(
    state: &ProjectedDocumentState,
    attachment_names: &[String],
    rows: &[DocumentRow],
) -> Option<NormalizedDocumentSearchProjection> {
    if is_hidden_summary_kind(&state.document_kind) {
        return None;
    }
    let mut projection = if state.document_kind == "contact" {
        extract_contact_search(
            &state.title,
            &state.text,
            attachment_names,
            &state.structured_fields,
            rows,
        )
    } else if state.document_kind == "credit_card" {
        extract_credit_card_search(
            &state.title,
            &state.text,
            attachment_names,
            &state.structured_fields,
        )
    } else if let Some(custom) = extract_custom_tracker_search(
        &state.document_kind,
        &state.title,
        &state.text,
        attachment_names,
        &state.structured_fields,
        rows,
    ) {
        custom
    } else {
        let field_pairs = ordered_search_fields(&state.document_kind, &state.structured_fields);
        let row_pairs: Vec<Vec<(String, String)>> = if state.document_kind == DEFAULT_DOCUMENT_KIND
        {
            Vec::new()
        } else {
            rows.iter()
                .map(|r| ordered_search_row_fields(&state.document_kind, &r.fields))
                .collect()
        };
        extract_default_document_search_projection(
            &state.document_kind,
            &state.title,
            &state.text,
            attachment_names,
            &field_pairs,
            &row_pairs,
        )
    };
    projection.type_text = get_document_search_type_text(&state.document_kind);
    Some(projection)
}

/// Extracts the normalized calendar projection for a projected document.
/// Returns `None` for hidden summary kinds and kinds without calendar hooks.
#[must_use]
pub fn extract_document_calendar_projection(
    state: &ProjectedDocumentState,
    rows: &[DocumentRow],
) -> Option<NormalizedCalendarProjection> {
    if is_hidden_summary_kind(&state.document_kind) {
        return None;
    }
    extract_identity_calendar(&state.document_kind, &state.title, &state.structured_fields).or_else(
        || {
            extract_tracker_calendar(
                &state.document_kind,
                &state.title,
                &state.structured_fields,
                rows,
            )
        },
    )
}

/// Extracts a `contact_projection` record from a projected `contact` document.
#[must_use]
pub fn extract_contact_projection(
    local_id: &str,
    document_id: Option<&str>,
    container_id: Option<&str>,
    updated_at: &str,
    structured_fields: &BTreeMap<String, String>,
) -> ContactProjectionRecord {
    let get = |key: &str| structured_fields.get(key).map_or("", String::as_str);
    ContactProjectionRecord {
        local_id: local_id.to_owned(),
        document_id: document_id.map(str::to_owned),
        container_id: container_id.map(str::to_owned),
        first_name: get("firstName").to_owned(),
        last_name: get("lastName").to_owned(),
        nickname: get("nickname").to_owned(),
        birthday: get("birthday").to_owned(),
        user_id: nullable_field(get("userId")),
        encapsulation_public_key: nullable_field(get("encapsulationPublicKey")),
        is_self: is_truthy_structured_field(get("isSelf")),
        updated_at: updated_at.to_owned(),
    }
}
