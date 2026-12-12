#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_proto::Message;
use tearleads_proto::client::v1::DocumentSearchStringField;
use tearleads_proto::v1::{ErrorCode, RpcRequest, RpcResponse, rpc_response};
use tearleads_proto::viewmodels::v1::{
    DocumentProjectionMode, DocumentValueKind, ProjectDocumentRequest, ProjectDocumentResponse,
    ProjectorAttachmentMessage, ProjectorRawFieldEntry, ProjectorRawFieldKind, ProjectorRowMessage,
    ValidateDocumentValueRequest, ValidateDocumentValueResponse,
};

use crate::dispatch_bytes;

fn call<Req: Message, Resp: Message + Default>(method: &str, req: &Req) -> Resp {
    let envelope = RpcRequest {
        method: format!("tearleads.viewmodels.v1.DocumentProjectorService/{method}"),
        payload: req.encode_to_vec(),
    };
    let bytes = dispatch_bytes(&envelope.encode_to_vec());
    let response = RpcResponse::decode(bytes.as_slice()).unwrap();
    match &response.result {
        Some(rpc_response::Result::Payload(payload)) => Resp::decode(payload.as_slice()).unwrap(),
        other => panic!("expected payload response, got {other:?}"),
    }
}

fn call_error<Req: Message>(method: &str, req: &Req) -> ErrorCode {
    let envelope = RpcRequest {
        method: format!("tearleads.viewmodels.v1.DocumentProjectorService/{method}"),
        payload: req.encode_to_vec(),
    };
    let bytes = dispatch_bytes(&envelope.encode_to_vec());
    let response = RpcResponse::decode(bytes.as_slice()).unwrap();
    match &response.result {
        Some(rpc_response::Result::Error(err)) => ErrorCode::try_from(err.code).unwrap(),
        other => panic!("expected error response, got {other:?}"),
    }
}

fn str_field(key: &str, value: &str) -> DocumentSearchStringField {
    DocumentSearchStringField {
        key: key.to_owned(),
        value: value.to_owned(),
    }
}

fn raw_str(key: &str, value: &str) -> ProjectorRawFieldEntry {
    ProjectorRawFieldEntry {
        key: key.to_owned(),
        kind: ProjectorRawFieldKind::String.into(),
        value: value.to_owned(),
    }
}

#[test]
fn project_document_rejects_unspecified_mode() {
    assert_eq!(
        call_error("ProjectDocument", &ProjectDocumentRequest::default()),
        ErrorCode::InvalidArgument
    );
}

#[test]
fn project_document_state_mode_round_trips_fields_rows_and_issues() {
    let projected: ProjectDocumentResponse = call(
        "ProjectDocument",
        &ProjectDocumentRequest {
            mode: DocumentProjectionMode::State.into(),
            document_kind: "credit_card".to_owned(),
            text: "Notes".to_owned(),
            raw_fields: vec![
                raw_str("issuer", "Acme Bank"),
                raw_str("cardNumber", "4111 2222 3333 4444"),
                raw_str("expirationDate", "2030-13"),
                ProjectorRawFieldEntry {
                    key: "nameOnCard".to_owned(),
                    kind: ProjectorRawFieldKind::NonString.into(),
                    value: "42".to_owned(),
                },
            ],
            ..Default::default()
        },
    );
    assert_eq!(projected.title, "Acme Bank ending in 4444");
    assert_eq!(projected.field_validation_issues.len(), 2);
    assert_eq!(projected.field_validation_issues[0].field, "nameOnCard");
    assert!(projected.field_validation_issues[0].is_non_string_value);
    assert_eq!(
        projected.field_validation_issues[0].message,
        "Expected a string value."
    );
    assert_eq!(projected.field_validation_issues[1].field, "expirationDate");
    assert!(!projected.field_validation_issues[1].is_non_string_value);

    assert_eq!(
        call_error(
            "ProjectDocument",
            &ProjectDocumentRequest {
                mode: DocumentProjectionMode::State.into(),
                document_kind: "note".to_owned(),
                raw_fields: vec![ProjectorRawFieldEntry {
                    key: "bad".to_owned(),
                    kind: ProjectorRawFieldKind::Unspecified.into(),
                    value: String::new(),
                }],
                ..Default::default()
            },
        ),
        ErrorCode::InvalidArgument
    );
}

#[test]
fn search_calendar_and_contact_projection_modes_match_domain_rules() {
    let passcode_search: ProjectDocumentResponse = call(
        "ProjectDocument",
        &ProjectDocumentRequest {
            mode: DocumentProjectionMode::Search.into(),
            document_kind: "passcode".to_owned(),
            title: "Vault".to_owned(),
            text: "body".to_owned(),
            structured_fields: vec![
                str_field("title", "Vault"),
                str_field("username", "alice"),
                str_field("password", "SUPER_SECRET_PASSWORD"),
                str_field("otp", "SUPER_SECRET_OTP"),
            ],
            rows: vec![ProjectorRowMessage {
                id: "r1".to_owned(),
                fields: vec![
                    str_field("name", "PIN"),
                    str_field("value", "SECRET_PIN"),
                    str_field("protected", "true"),
                ],
            }],
            attachment_names: vec!["key.txt".to_owned()],
            ..Default::default()
        },
    );
    assert!(!passcode_search.hidden);
    assert!(passcode_search.structured_text.contains("alice"));
    assert!(!passcode_search.structured_text.contains("SUPER_SECRET"));
    assert!(!passcode_search.structured_text.contains("SECRET_PIN"));
    assert_eq!(passcode_search.attachment_text, "key.txt");
    assert_eq!(passcode_search.type_text, "passcode passcodes");

    let org_search: ProjectDocumentResponse = call(
        "ProjectDocument",
        &ProjectDocumentRequest {
            mode: DocumentProjectionMode::Search.into(),
            document_kind: "organization_profile".to_owned(),
            title: "Org".to_owned(),
            ..Default::default()
        },
    );
    assert!(org_search.hidden);

    let cal: ProjectDocumentResponse = call(
        "ProjectDocument",
        &ProjectDocumentRequest {
            mode: DocumentProjectionMode::Calendar.into(),
            document_kind: "credit_card".to_owned(),
            title: "Sapphire".to_owned(),
            structured_fields: vec![str_field("expirationDate", "2028-02")],
            ..Default::default()
        },
    );
    assert!(cal.has_calendar_projection);
    assert_eq!(cal.calendar_items.len(), 1);
    assert_eq!(cal.calendar_items[0].start_date, "2028-02-29");
    assert_eq!(cal.calendar_items[0].title, "Sapphire expires");

    let note_cal: ProjectDocumentResponse = call(
        "ProjectDocument",
        &ProjectDocumentRequest {
            mode: DocumentProjectionMode::Calendar.into(),
            document_kind: "note".to_owned(),
            title: "Memo".to_owned(),
            ..Default::default()
        },
    );
    assert!(!note_cal.has_calendar_projection);

    let contact: ProjectDocumentResponse = call(
        "ProjectDocument",
        &ProjectDocumentRequest {
            mode: DocumentProjectionMode::Contact.into(),
            structured_fields: vec![
                str_field("firstName", "Ada"),
                str_field("lastName", "Lovelace"),
                str_field("userId", "  user-1 "),
                str_field("encapsulationPublicKey", "  "),
                str_field("isSelf", "true"),
            ],
            ..Default::default()
        },
    );
    assert_eq!(contact.first_name, "Ada");
    assert_eq!(contact.user_id.as_deref(), Some("user-1"));
    assert_eq!(contact.encapsulation_public_key, None);
    assert!(contact.is_self);
}

#[test]
fn validate_document_value_covers_all_kinds_and_rejects_unspecified() {
    let cases: &[(DocumentValueKind, &str, bool, Option<&str>)] = &[
        (DocumentValueKind::DateOnly, "2028-02-29", true, None),
        (DocumentValueKind::DateOnly, "2026-02-29", false, None),
        (DocumentValueKind::YearMonth, "2028-02", true, None),
        (DocumentValueKind::YearMonth, "2028-13", false, None),
        (DocumentValueKind::Amount, "1234.567", true, None),
        (DocumentValueKind::Amount, "1,234", false, None),
        (DocumentValueKind::CurrencyCode, "USD", true, None),
        (DocumentValueKind::CurrencyCode, "usd", false, None),
        (DocumentValueKind::Reading, "45120.5", true, None),
        (DocumentValueKind::Reading, "45 120", false, None),
        (
            DocumentValueKind::DatetimeLocal,
            "2026-07-16T08:30",
            true,
            None,
        ),
        (
            DocumentValueKind::DatetimeLocal,
            "2026-07-16T24:00",
            false,
            None,
        ),
        (DocumentValueKind::OrderKey, "V1", true, None),
        (DocumentValueKind::OrderKey, "V0", false, None),
        (
            DocumentValueKind::IanaTimeZone,
            "America/New_York",
            true,
            None,
        ),
        (DocumentValueKind::IanaTimeZone, "Mars/Olympus", false, None),
        (
            DocumentValueKind::BloodPressureMeasurement,
            "120",
            true,
            None,
        ),
        (
            DocumentValueKind::BloodPressureMeasurement,
            "401",
            false,
            None,
        ),
        (DocumentValueKind::WeightMeasurement, "180.25", true, None),
        (DocumentValueKind::WeightMeasurement, "180.255", false, None),
        (DocumentValueKind::TruthyStructuredField, "true", true, None),
        (DocumentValueKind::TruthyStructuredField, "0", false, None),
        (
            DocumentValueKind::YearMonthToLastDayIso,
            "2028-02",
            true,
            Some("2028-02-29"),
        ),
        (
            DocumentValueKind::YearMonthToLastDayIso,
            "2028-13",
            false,
            None,
        ),
    ];

    for &(kind, value, expected_valid, expected_norm) in cases {
        let resp: ValidateDocumentValueResponse = call(
            "ValidateDocumentValue",
            &ValidateDocumentValueRequest {
                kind: kind.into(),
                value: value.to_owned(),
            },
        );
        assert_eq!(resp.valid, expected_valid, "kind={kind:?} value={value:?}");
        assert_eq!(
            resp.normalized_value.as_deref(),
            expected_norm,
            "kind={kind:?} value={value:?}"
        );
    }

    assert_eq!(
        call_error(
            "ValidateDocumentValue",
            &ValidateDocumentValueRequest {
                kind: DocumentValueKind::Unspecified.into(),
                value: "2026-01-01".to_owned(),
            },
        ),
        ErrorCode::InvalidArgument
    );
}

#[test]
fn project_document_state_mode_resolves_the_avatar_a_list_shows() {
    let photo = ProjectorAttachmentMessage {
        slot_id: "contact-photos:1".to_owned(),
        name: "face.jpg".to_owned(),
        mime_type: Some("image/jpeg".to_owned()),
        content_sha256: "aa".to_owned(),
    };
    let crop = ProjectorAttachmentMessage {
        slot_id: "avatar-crop:contact-photos:1".to_owned(),
        name: "aa.png".to_owned(),
        mime_type: Some("image/png".to_owned()),
        content_sha256: "cc".to_owned(),
    };
    let project = |document_kind: &str, attachments: Vec<ProjectorAttachmentMessage>| {
        call::<_, ProjectDocumentResponse>(
            "ProjectDocument",
            &ProjectDocumentRequest {
                mode: DocumentProjectionMode::State.into(),
                document_kind: document_kind.to_owned(),
                raw_fields: vec![raw_str("avatarPhotoSlotId", "contact-photos:1")],
                attachments,
                ..Default::default()
            },
        )
        .avatar_slot_id
    };

    assert_eq!(
        project("contact", vec![photo.clone(), crop]).as_deref(),
        Some("avatar-crop:contact-photos:1")
    );
    assert_eq!(
        project("contact", vec![photo.clone()]).as_deref(),
        Some("contact-photos:1")
    );
    // A gallery kind without an avatar says so; a kind without one says nothing.
    assert_eq!(project("contact", Vec::new()).as_deref(), Some(""));
    assert_eq!(project("note", vec![photo]), None);
}
