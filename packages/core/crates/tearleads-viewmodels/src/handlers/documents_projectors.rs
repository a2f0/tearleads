//! RPC handlers for the single-source Rust document projectors, search &
//! calendar extractors, contact projection row derivation, kind metadata, and
//! value validators (`tearleads_client::projectors`).

use tearleads_client::projectors::helpers::{
    is_truthy_structured_field, is_valid_amount, is_valid_blood_pressure_measurement,
    is_valid_currency_code, is_valid_date_only, is_valid_datetime_local, is_valid_iana_time_zone,
    is_valid_order_key, is_valid_reading, is_valid_weight_measurement, is_valid_year_month,
    year_month_to_last_day_iso,
};
use tearleads_client::projectors::{
    AvatarAttachment, ProjectedDocumentState, ProjectorRow, RawFieldValue, StringMap,
    avatar_gallery_slot, extract_contact_projection, extract_document_calendar_projection,
    extract_document_search_projection, project_document_state_entries, resolve_avatar_slot_id,
};
use tearleads_proto::client::v1::{
    CalendarSourceMetadataMessage, DocumentSearchStringField, NormalizedCalendarItemMessage,
};
use tearleads_proto::viewmodels::v1::{
    DocumentFieldValidationIssueMessage, DocumentProjectionMode, DocumentValueKind,
    ProjectDocumentRequest, ProjectDocumentResponse, ProjectorRawFieldEntry, ProjectorRawFieldKind,
    ProjectorRowMessage, ValidateDocumentValueRequest, ValidateDocumentValueResponse,
};

use crate::ViewModelError;

fn invalid(msg: &str) -> ViewModelError {
    ViewModelError::InvalidArgument(msg.to_owned())
}

fn decode_raw_fields(
    entries: Vec<ProjectorRawFieldEntry>,
) -> Result<Vec<(String, RawFieldValue)>, ViewModelError> {
    let mut out = Vec::with_capacity(entries.len());
    for entry in entries {
        let value = match ProjectorRawFieldKind::try_from(entry.kind) {
            Ok(ProjectorRawFieldKind::Null) => RawFieldValue::Null,
            Ok(ProjectorRawFieldKind::String) => RawFieldValue::String(entry.value),
            Ok(ProjectorRawFieldKind::NonString) => RawFieldValue::NonString(entry.value),
            _ => return Err(invalid("invalid ProjectorRawFieldKind")),
        };
        out.push((entry.key, value));
    }
    Ok(out)
}

fn decode_string_fields(entries: Vec<DocumentSearchStringField>) -> StringMap<String> {
    entries.into_iter().map(|f| (f.key, f.value)).collect()
}

fn decode_rows(rows: Vec<ProjectorRowMessage>) -> Vec<ProjectorRow> {
    rows.into_iter()
        .map(|row| ProjectorRow {
            id: row.id,
            fields: decode_string_fields(row.fields),
        })
        .collect()
}

fn fill_calendar_response(resp: &mut ProjectDocumentResponse, req: ProjectDocumentRequest) {
    let state = ProjectedDocumentState {
        document_kind: req.document_kind,
        title: req.title,
        text: String::new(),
        structured_fields: decode_string_fields(req.structured_fields),
        field_validation_issues: Vec::new(),
    };
    let rows = decode_rows(req.rows);
    if let Some(proj) = extract_document_calendar_projection(&state, &rows) {
        resp.has_calendar_projection = true;
        resp.calendar_items = proj
            .items
            .into_iter()
            .map(|item| NormalizedCalendarItemMessage {
                all_day: item.all_day,
                category: item.category,
                end_date: item.end_date,
                end_time: item.end_time,
                exdates: item.exdates,
                item_key: item.item_key,
                location: item.location,
                notes: item.notes,
                repeat: item.repeat,
                repeat_interval: item.repeat_interval,
                repeat_until: item.repeat_until,
                row_id: item.row_id,
                start_date: item.start_date,
                start_time: item.start_time,
                time_zone: item.time_zone,
                title: item.title,
            })
            .collect();
        resp.calendar_source = proj.source.map(|src| CalendarSourceMetadataMessage {
            color: src.color,
            description: src.description,
            time_zone: src.time_zone,
        });
    }
}

fn handle_project_document_state(
    req: ProjectDocumentRequest,
) -> Result<ProjectDocumentResponse, ViewModelError> {
    let mut resp = ProjectDocumentResponse::default();
    let raw_fields = decode_raw_fields(req.raw_fields)?;
    let rows = decode_rows(req.rows);
    let projected =
        project_document_state_entries(&req.document_kind, &req.text, &raw_fields, &rows);
    let attachments: Vec<AvatarAttachment<'_>> = req
        .attachments
        .iter()
        .map(|attachment| AvatarAttachment {
            slot_id: &attachment.slot_id,
            name: &attachment.name,
            mime_type: attachment.mime_type.as_deref(),
            content_sha256: &attachment.content_sha256,
        })
        .collect();
    // Empty for a gallery kind without an avatar, absent otherwise.
    resp.avatar_slot_id = avatar_gallery_slot(&req.document_kind).map(|_| {
        resolve_avatar_slot_id(
            &req.document_kind,
            &projected.structured_fields,
            &attachments,
        )
        .unwrap_or_default()
    });
    resp.title = projected.title;
    resp.structured_fields = projected
        .structured_fields
        .into_iter()
        .map(|(key, value)| DocumentSearchStringField { key, value })
        .collect();
    resp.field_validation_issues = projected
        .field_validation_issues
        .into_iter()
        .map(|issue| DocumentFieldValidationIssueMessage {
            field: issue.field,
            message: issue.message,
            value: issue.value,
            is_non_string_value: issue.is_non_string_value,
        })
        .collect();
    Ok(resp)
}

/// Page-only `ProjectDocument` handler: routes only `DocumentProjectionMode::State`
/// so search, calendar, and contact extractors are stripped from `page-only` WASM.
#[inline(never)]
pub(super) fn handle_project_document_page(
    req: ProjectDocumentRequest,
) -> Result<ProjectDocumentResponse, ViewModelError> {
    match DocumentProjectionMode::try_from(req.mode) {
        Ok(DocumentProjectionMode::State) => handle_project_document_state(req),
        Ok(
            DocumentProjectionMode::Search
            | DocumentProjectionMode::Calendar
            | DocumentProjectionMode::Contact,
        ) => Err(ViewModelError::Unimplemented(
            "ProjectDocument mode is not supported in page-only builds".to_owned(),
        )),
        _ => Err(invalid("invalid DocumentProjectionMode")),
    }
}

#[inline(never)]
pub(super) fn handle_project_document(
    req: ProjectDocumentRequest,
) -> Result<ProjectDocumentResponse, ViewModelError> {
    let mut resp = ProjectDocumentResponse::default();
    match DocumentProjectionMode::try_from(req.mode) {
        Ok(DocumentProjectionMode::State) => handle_project_document_state(req),
        Ok(DocumentProjectionMode::Search) => {
            let state = ProjectedDocumentState {
                document_kind: req.document_kind,
                title: req.title,
                text: req.text,
                structured_fields: decode_string_fields(req.structured_fields),
                field_validation_issues: Vec::new(),
            };
            let rows = decode_rows(req.rows);
            match extract_document_search_projection(&state, &req.attachment_names, &rows) {
                None => resp.hidden = true,
                Some(proj) => {
                    resp.title = proj.title;
                    resp.body_text = proj.body_text;
                    resp.structured_text = proj.structured_text;
                    resp.attachment_text = proj.attachment_text;
                    resp.type_text = proj.type_text;
                }
            }
            Ok(resp)
        }
        Ok(DocumentProjectionMode::Calendar) => {
            fill_calendar_response(&mut resp, req);
            Ok(resp)
        }
        Ok(DocumentProjectionMode::Contact) => {
            let fields = decode_string_fields(req.structured_fields);
            let record = extract_contact_projection("", None, None, "", &fields);
            resp.first_name = record.first_name;
            resp.last_name = record.last_name;
            resp.nickname = record.nickname;
            resp.birthday = record.birthday;
            resp.user_id = record.user_id;
            resp.encapsulation_public_key = record.encapsulation_public_key;
            resp.is_self = record.is_self;
            Ok(resp)
        }
        _ => Err(invalid("invalid DocumentProjectionMode")),
    }
}

#[inline(never)]
pub(super) fn handle_validate_document_value(
    req: &ValidateDocumentValueRequest,
) -> Result<ValidateDocumentValueResponse, ViewModelError> {
    let (valid, normalized_value) = match DocumentValueKind::try_from(req.kind) {
        Ok(DocumentValueKind::DateOnly) => (is_valid_date_only(&req.value), None),
        Ok(DocumentValueKind::YearMonth) => (is_valid_year_month(&req.value), None),
        Ok(DocumentValueKind::Amount) => (is_valid_amount(&req.value), None),
        Ok(DocumentValueKind::CurrencyCode) => (is_valid_currency_code(&req.value), None),
        Ok(DocumentValueKind::Reading) => (is_valid_reading(&req.value), None),
        Ok(DocumentValueKind::DatetimeLocal) => (is_valid_datetime_local(&req.value), None),
        Ok(DocumentValueKind::OrderKey) => (is_valid_order_key(&req.value), None),
        Ok(DocumentValueKind::IanaTimeZone) => (is_valid_iana_time_zone(&req.value), None),
        Ok(DocumentValueKind::BloodPressureMeasurement) => {
            (is_valid_blood_pressure_measurement(&req.value), None)
        }
        Ok(DocumentValueKind::WeightMeasurement) => (is_valid_weight_measurement(&req.value), None),
        Ok(DocumentValueKind::TruthyStructuredField) => {
            (is_truthy_structured_field(&req.value), None)
        }
        Ok(DocumentValueKind::YearMonthToLastDayIso) => {
            let normalized = year_month_to_last_day_iso(&req.value);
            (normalized.is_some(), normalized)
        }
        _ => return Err(invalid("invalid DocumentValueKind")),
    };
    Ok(ValidateDocumentValueResponse {
        valid,
        normalized_value,
    })
}
