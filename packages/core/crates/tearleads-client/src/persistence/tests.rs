use tearleads_proto::Message as _;
use tearleads_proto::client::v1::{
    BuildDocumentSearchSnippetRequest, BuildDocumentSearchSnippetResponse,
    ClassifyDatabaseErrorChainRequest, ClassifyDatabaseErrorChainResponse,
    ClassifyLocalSchemaRequest, ClassifyLocalSchemaResponse,
    DatabaseFailureKind as ProtoFailureKind, LocalSchemaStatus, LocalSchemaStepMessage,
    NormalizeCalendarExdatesRequest, NormalizeCalendarExdatesResponse,
    NormalizeDocumentSearchTextRequest, NormalizeDocumentSearchTextResponse,
    ParseHybridSearchQueryRequest, ParseHybridSearchQueryResponse,
};
use tearleads_proto::v1::{RpcRequest, RpcResponse, rpc_response};

use super::availability::{
    BUSY_CAUSE_DEPTH_LIMIT, DatabaseFailureKind, classify_database_error_chain,
};
use super::calendar::{
    CalendarItemInput, CalendarSourceMetadata, is_valid_calendar_clock_time,
    is_valid_iso_calendar_date, normalize_calendar_exdates, normalize_document_calendar_projection,
};
use super::migrations::{
    LocalSchemaState, classify_local_schema, local_schema_state_error,
    validate_local_schema_migrations,
};
use super::projections::{
    extract_default_document_search_projection, normalize_document_search_text,
};
use super::search::{fold_search_text, parse_hybrid_search_query};
use super::snippets::{
    SearchMatchField, build_document_search_snippet, build_windowed_search_segments,
    highlight_search_text,
};
use crate::dispatch_bytes;

fn call_rpc<Req: tearleads_proto::Message, Resp: tearleads_proto::Message + Default>(
    method: &str,
    request: &Req,
) -> Resp {
    let envelope = RpcRequest {
        method: method.to_owned(),
        payload: request.encode_to_vec(),
    };
    let raw = dispatch_bytes(&envelope.encode_to_vec());
    let response = RpcResponse::decode(raw.as_slice()).unwrap();
    match &response.result {
        Some(rpc_response::Result::Payload(bytes)) => Resp::decode(bytes.as_slice()).unwrap(),
        other => panic!("expected payload response, got {other:?}"),
    }
}

#[test]
fn migration_validation_and_classification_cover_all_states() {
    let migrations = [(2.0, "add_title"), (3.0, "backfill_title")];
    validate_local_schema_migrations(&migrations).unwrap();
    assert!(validate_local_schema_migrations(&[(3.0, "skip")]).is_err());
    assert!(validate_local_schema_migrations(&[(2.0, "Bad-Name")]).is_err());
    let frac_err = validate_local_schema_migrations(&[(1.5, "frac")]).unwrap_err();
    assert!(frac_err.to_string().contains("has version 1.5; expected 2"));
    let nan_err = validate_local_schema_migrations(&[(f64::NAN, "nan")]).unwrap_err();
    assert!(nan_err.to_string().contains("has version NaN; expected 2"));
    let inf_err = validate_local_schema_migrations(&[(f64::INFINITY, "inf")]).unwrap_err();
    assert!(
        inf_err
            .to_string()
            .contains("has version Infinity; expected 2")
    );

    assert!(matches!(
        classify_local_schema(Some(&[]), false, &migrations),
        LocalSchemaState::Fresh { record } if record.len() == 3
    ));
    assert!(matches!(
        classify_local_schema(Some(&[]), true, &migrations),
        LocalSchemaState::Diverged { ref reason } if reason.contains("local_schema_migrations")
    ));
    assert!(matches!(
        classify_local_schema(Some(&[(1.0, "baseline"), (2.0, "add_title")]), true, &migrations),
        LocalSchemaState::Behind { version: 2, pending_versions } if pending_versions == vec![3]
    ));
    assert_eq!(
        classify_local_schema(Some(&[(1.0, "baseline")]), true, &[]),
        LocalSchemaState::Current { version: 1 }
    );
    let ahead = classify_local_schema(Some(&[(1.0, "baseline"), (2.0, "add_title")]), true, &[]);
    assert_eq!(
        ahead,
        LocalSchemaState::Ahead {
            version: 2,
            supported: 1
        }
    );
    assert!(
        local_schema_state_error(&ahead)
            .unwrap()
            .contains("newer than this app supports")
    );

    let diverged = classify_local_schema(None, true, &migrations);
    assert!(matches!(diverged, LocalSchemaState::Diverged { .. }));
    assert!(
        local_schema_state_error(&diverged)
            .unwrap()
            .contains("does not match")
    );
}

#[test]
fn availability_classifier_enforces_depth_limit_and_precedence() {
    let busy = "SQLite worker transaction busy";
    assert_eq!(
        classify_database_error_chain(&[busy.to_owned()], true, busy),
        DatabaseFailureKind::Busy
    );

    let mut deep = vec!["outer".to_owned(); BUSY_CAUSE_DEPTH_LIMIT];
    deep.push(busy.to_owned());
    assert_eq!(
        classify_database_error_chain(&deep, false, busy),
        DatabaseFailureKind::Failed
    );

    assert_eq!(
        classify_database_error_chain(&["DB has been closed.".to_owned()], false, busy),
        DatabaseFailureKind::Unavailable
    );
    assert_eq!(
        classify_database_error_chain(&["boom".to_owned()], true, busy),
        DatabaseFailureKind::Unavailable
    );
}

#[test]
fn hybrid_search_parser_and_snippet_highlighting_handle_unicode_and_diacritics() {
    let parsed = parse_hybrid_search_query("AND OR \"road trip\" Q4 e\u{0301}x foo*bar");
    assert!(!parsed.is_empty);
    assert_eq!(
        parsed.word_match_expr.as_deref(),
        Some("\"AND\"* \"OR\"* \"road trip\" \"Q4\"* \"e\u{0301}x\"* \"foobar\"*")
    );
    assert_eq!(parsed.short_terms, vec!["or", "q4", "e\u{0301}x"]);

    let emoji = parse_hybrid_search_query("🎉🎉 budget");
    assert_eq!(emoji.word_match_expr, None);
    assert_eq!(emoji.trigram_match_expr.as_deref(), Some("\"budget\""));
    assert_eq!(emoji.short_terms, vec!["🎉🎉"]);

    let punct = parse_hybrid_search_query("foo ---");
    assert_eq!(punct.word_match_expr, None);
    assert_eq!(punct.trigram_match_expr.as_deref(), Some("\"foo\" \"---\""));

    assert_eq!(fold_search_text("Résumé Café ^`·"), "resume cafe ^`·");
    let segs = highlight_search_text("cafe\u{0301}", &["e".to_owned()]);
    assert_eq!(segs.len(), 2);
    assert_eq!(segs[1].text, "e\u{0301}");
    assert!(segs[1].highlighted);

    let snippet = build_document_search_snippet(
        "Vendor: Acme",
        "receipt_2026.pdf",
        "receipt in body",
        &["receipt".to_owned()],
    )
    .unwrap();
    assert_eq!(snippet.field, SearchMatchField::Attachment);
    assert!(build_windowed_search_segments("hello world", &["missing".to_owned()], true).is_none());
}

#[test]
fn search_and_calendar_projections_filter_secrets_and_cap_utf16() {
    assert_eq!(
        normalize_document_search_text("a\t\n\x07  b   c", 5),
        "a b c"
    );
    // Emoji is 2 UTF-16 code units: max_chars=3 keeps "a" + "🎉" = 3 units, max_chars=2 drops emoji.
    assert_eq!(normalize_document_search_text("a🎉b", 3), "a🎉");
    assert_eq!(normalize_document_search_text("a🎉b", 2), "a");

    let proj = extract_default_document_search_projection(
        "credit_card",
        "Card",
        "Notes",
        &["scan.pdf".to_owned()],
        &[
            ("cardNumber".to_owned(), "4111111111111111".to_owned()),
            ("cvvCode".to_owned(), "999".to_owned()),
            ("bank".to_owned(), "Acme Bank".to_owned()),
        ],
        &[],
    );
    assert_eq!(proj.structured_text, "Acme Bank");
    assert!(!proj.structured_text.contains("4111"));

    assert!(is_valid_iso_calendar_date("2024-02-29"));
    assert!(!is_valid_iso_calendar_date("2026-02-29"));
    assert!(is_valid_calendar_clock_time("23:59"));
    assert!(!is_valid_calendar_clock_time("24:00"));
    assert_eq!(
        normalize_calendar_exdates(&[
            "2026-05-02".to_owned(),
            "bad".to_owned(),
            "2026-05-01".to_owned()
        ]),
        vec!["2026-05-01", "2026-05-02"]
    );

    let cal = normalize_document_calendar_projection(
        &[CalendarItemInput {
            all_day: Some(false),
            category: "event".to_owned(),
            end_date: Some("2026-05-01".to_owned()),
            end_time: Some("09:00".to_owned()),
            exdates: vec!["2026-05-03".to_owned()],
            item_key: "evt-1".to_owned(),
            location: Some(" Room A ".to_owned()),
            notes: Some("Line1\r\nLine2".to_owned()),
            repeat: Some("weekly".to_owned()),
            repeat_interval: Some(2000.0),
            repeat_until: Some("2026-04-01".to_owned()),
            row_id: None,
            start_date: "2026-05-01".to_owned(),
            start_time: Some("10:00".to_owned()),
            time_zone: Some("UTC".to_owned()),
            title: "Standup".to_owned(),
        }],
        Some(&CalendarSourceMetadata {
            color: Some(" #fff ".to_owned()),
            description: None,
            time_zone: Some("UTC".to_owned()),
        }),
    );
    assert_eq!(cal.items.len(), 1);
    assert_eq!(cal.items[0].end_time, None);
    assert_eq!(cal.items[0].repeat_interval, 999);
    assert_eq!(cal.items[0].repeat_until.as_deref(), Some("2026-05-01"));
    assert_eq!(cal.items[0].notes, "Line1\nLine2");
}

#[test]
fn persistence_rpc_dispatch_round_trips() {
    let schema: ClassifyLocalSchemaResponse = call_rpc(
        "tearleads.client.v1.ClientPersistenceService/ClassifyLocalSchema",
        &ClassifyLocalSchemaRequest {
            ledger_malformed: false,
            ledger: vec![LocalSchemaStepMessage {
                version: 1.0,
                name: "baseline".to_owned(),
            }],
            has_user_tables: true,
            migrations: Vec::new(),
        },
    );
    assert_eq!(schema.status, i32::from(LocalSchemaStatus::Current));

    let failure: ClassifyDatabaseErrorChainResponse = call_rpc(
        "tearleads.client.v1.ClientPersistenceService/ClassifyDatabaseErrorChain",
        &ClassifyDatabaseErrorChainRequest {
            messages: vec!["busy".to_owned()],
            has_unavailable_error_instance: false,
            busy_message: "busy".to_owned(),
        },
    );
    assert_eq!(failure.kind, i32::from(ProtoFailureKind::Busy));

    let query: ParseHybridSearchQueryResponse = call_rpc(
        "tearleads.client.v1.ClientPersistenceService/ParseHybridSearchQuery",
        &ParseHybridSearchQueryRequest {
            raw_query: "hello world".to_owned(),
        },
    );
    assert_eq!(
        query.word_match_expr.as_deref(),
        Some("\"hello\"* \"world\"*")
    );

    let snippet: BuildDocumentSearchSnippetResponse = call_rpc(
        "tearleads.client.v1.ClientPersistenceService/BuildDocumentSearchSnippet",
        &BuildDocumentSearchSnippetRequest {
            structured_text: String::new(),
            attachment_text: String::new(),
            body_text: "hello world".to_owned(),
            terms: vec!["hello".to_owned()],
        },
    );
    assert!(snippet.has_snippet);

    let norm: NormalizeDocumentSearchTextResponse = call_rpc(
        "tearleads.client.v1.ClientPersistenceService/NormalizeDocumentSearchText",
        &NormalizeDocumentSearchTextRequest {
            value: "  hi   there ".to_owned(),
            max_chars: 10,
        },
    );
    assert_eq!(norm.text, "hi there");

    let exdates: NormalizeCalendarExdatesResponse = call_rpc(
        "tearleads.client.v1.ClientPersistenceService/NormalizeCalendarExdates",
        &NormalizeCalendarExdatesRequest {
            exdates: vec!["2026-01-02".to_owned(), "2026-01-01".to_owned()],
        },
    );
    assert_eq!(exdates.exdates, vec!["2026-01-01", "2026-01-02"]);
}
