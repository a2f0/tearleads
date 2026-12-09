use tearleads_proto::Message as _;
use tearleads_proto::v1::{ErrorCode, RpcRequest, RpcResponse, rpc_response};
use tearleads_proto::viewmodels::v1::{
    CalendarDateMathOp, CalendarDateMathRequest, CalendarDateMathResponse,
    CalendarDocumentViewEventKind, CalendarDocumentViewStatus, ClassifyDocumentFileImportRequest,
    ClassifyDocumentFileImportResponse, ClassifyDocumentKindRequest, ClassifyDocumentKindResponse,
    ComputeTodoRecurrenceRequest, ComputeTodoRecurrenceResponse, ExpandCalendarOccurrencesRequest,
    ExpandCalendarOccurrencesResponse, InferFileMimeTypeRequest, InferFileMimeTypeResponse,
    OrderKeyBetweenRequest, OrderKeyBetweenResponse, OrderedSiblingMessage, PdfPreviewEventKind,
    PdfPreviewStatus, PlanOrderPlacementRequest, PlanOrderPlacementResponse,
    PrimaryDocumentSaveEventKind, PrimaryDocumentSaveStatus,
    ResolveRepresentativeOccurrenceRequest, ResolveRepresentativeOccurrenceResponse,
    StructuredEditingEventKind, StructuredEditingStatus, TodoDueStatus, TodoListViewEventKind,
    TodoListViewStatus, TransitionCalendarDocumentViewRequest,
    TransitionCalendarDocumentViewResponse, TransitionPdfPreviewRequest,
    TransitionPdfPreviewResponse, TransitionPrimaryDocumentSaveRequest,
    TransitionPrimaryDocumentSaveResponse, TransitionStructuredDocumentEditingRequest,
    TransitionStructuredDocumentEditingResponse, TransitionTodoListViewRequest,
    TransitionTodoListViewResponse,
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
        other => panic!("expected payload response for {method}, got {other:?}"),
    }
}

fn call_rpc_err<Req: tearleads_proto::Message>(method: &str, request: &Req) -> i32 {
    let envelope = RpcRequest {
        method: method.to_owned(),
        payload: request.encode_to_vec(),
    };
    let raw = dispatch_bytes(&envelope.encode_to_vec());
    let response = RpcResponse::decode(raw.as_slice()).unwrap();
    match &response.result {
        Some(rpc_response::Result::Error(err)) => err.code,
        other => panic!("expected error response for {method}, got {other:?}"),
    }
}

#[test]
fn catalog_mime_and_file_import_classification_match_rules() {
    let pdf: ClassifyDocumentKindResponse = call_rpc(
        "tearleads.viewmodels.v1.DocumentProjectorService/ClassifyDocumentKind",
        &ClassifyDocumentKindRequest {
            kind: "pdf".to_owned(),
        },
    );
    assert!(pdf.is_upload_only);
    assert!(pdf.is_file_backed);
    assert!(!pdf.is_creatable);

    let json: ClassifyDocumentKindResponse = call_rpc(
        "tearleads.viewmodels.v1.DocumentProjectorService/ClassifyDocumentKind",
        &ClassifyDocumentKindRequest {
            kind: "json_file".to_owned(),
        },
    );
    assert!(json.is_upload_only);
    assert!(!json.is_file_backed);

    let mime: InferFileMimeTypeResponse = call_rpc(
        "tearleads.viewmodels.v1.DocumentProjectorService/InferFileMimeType",
        &InferFileMimeTypeRequest {
            file_name: "photo.JPG".to_owned(),
            declared_mime_type: "application/octet-stream".to_owned(),
        },
    );
    assert_eq!(mime.inferred_mime_type, "image/jpeg");

    let env: ClassifyDocumentFileImportResponse = call_rpc(
        "tearleads.viewmodels.v1.DocumentProjectorService/ClassifyDocumentFileImport",
        &ClassifyDocumentFileImportRequest {
            file_name: "prod.env.local".to_owned(),
            declared_mime_type: "text/plain".to_owned(),
        },
    );
    assert_eq!(env.document_kind, "env_file");
    assert!(!env.is_binary_max_size);
}

#[test]
fn calendar_date_math_recurrence_and_representative_occurrence() {
    let clamped: CalendarDateMathResponse = call_rpc(
        "tearleads.viewmodels.v1.DocumentProjectorService/CalendarDateMath",
        &CalendarDateMathRequest {
            op: CalendarDateMathOp::AddMonthsAnchored.into(),
            date_iso: "2024-01-31".to_owned(),
            end_date_iso: String::new(),
            delta: 1,
            week_starts_on: 0,
        },
    );
    assert_eq!(clamped.date_iso, "2024-02-29");

    let expanded: ExpandCalendarOccurrencesResponse = call_rpc(
        "tearleads.viewmodels.v1.DocumentProjectorService/ExpandCalendarOccurrences",
        &ExpandCalendarOccurrencesRequest {
            start_date: "2026-01-31".to_owned(),
            end_date: "2026-01-31".to_owned(),
            repeat: "monthly".to_owned(),
            repeat_interval: 1.0,
            repeat_until: Some("2026-04-30".to_owned()),
            exdates: vec!["2026-03-31".to_owned()],
            range_start: "2026-01-01".to_owned(),
            range_end: "2026-05-01".to_owned(),
            limit: None,
        },
    );
    let starts: Vec<&str> = expanded
        .occurrences
        .iter()
        .map(|o| o.start_date.as_str())
        .collect();
    assert_eq!(starts, vec!["2026-01-31", "2026-02-28", "2026-04-30"]);

    let rep: ResolveRepresentativeOccurrenceResponse = call_rpc(
        "tearleads.viewmodels.v1.DocumentProjectorService/ResolveRepresentativeOccurrence",
        &ResolveRepresentativeOccurrenceRequest {
            start_date: "2020-01-01".to_owned(),
            end_date: "2020-01-01".to_owned(),
            repeat: "daily".to_owned(),
            repeat_interval: 1.0,
            repeat_until: None,
            exdates: vec!["2026-06-15".to_owned()],
            today_iso: "2026-06-15".to_owned(),
        },
    );
    assert_eq!(rep.start_date, "2026-06-16");
}

#[test]
fn todo_order_keys_placement_and_recurrence_work_and_validate() {
    let mid: OrderKeyBetweenResponse = call_rpc(
        "tearleads.viewmodels.v1.DocumentProjectorService/OrderKeyBetween",
        &OrderKeyBetweenRequest {
            lower: Some("1".to_owned()),
            upper: Some("3".to_owned()),
        },
    );
    assert_eq!(mid.key, "2");

    let bad_bounds = call_rpc_err(
        "tearleads.viewmodels.v1.DocumentProjectorService/OrderKeyBetween",
        &OrderKeyBetweenRequest {
            lower: Some("5".to_owned()),
            upper: Some("5".to_owned()),
        },
    );
    assert_eq!(bad_bounds, i32::from(ErrorCode::InvalidArgument));

    let plan: PlanOrderPlacementResponse = call_rpc(
        "tearleads.viewmodels.v1.DocumentProjectorService/PlanOrderPlacement",
        &PlanOrderPlacementRequest {
            siblings: vec![
                OrderedSiblingMessage {
                    id: "a".to_owned(),
                    order: "V".to_owned(),
                },
                OrderedSiblingMessage {
                    id: "b".to_owned(),
                    order: "V".to_owned(),
                },
            ],
            index: 1.0,
            moving_id: "m".to_owned(),
        },
    );
    assert_eq!(plan.writes.len(), 2);
    assert!(plan.writes[0].order.as_str() > "V");
    assert!(plan.writes[1].order > plan.writes[0].order);

    let rec: ComputeTodoRecurrenceResponse = call_rpc(
        "tearleads.viewmodels.v1.DocumentProjectorService/ComputeTodoRecurrence",
        &ComputeTodoRecurrenceRequest {
            due_date: "2026-03-06".to_owned(),
            repeat: "weekdays".to_owned(),
            today_iso: "2026-03-06".to_owned(),
        },
    );
    assert_eq!(rec.next_due_date, "2026-03-09");
    assert_eq!(rec.due_status, i32::from(TodoDueStatus::Today));
}

#[test]
fn document_view_and_editor_machines_round_trip_and_reject_unspecified() {
    let edit: TransitionStructuredDocumentEditingResponse = call_rpc(
        "tearleads.viewmodels.v1.DocumentProjectorService/TransitionStructuredDocumentEditing",
        &TransitionStructuredDocumentEditingRequest {
            status: StructuredEditingStatus::WaitingForWriteAccess.into(),
            event_kind: StructuredEditingEventKind::WriteAccessChanged.into(),
            can_write: true,
        },
    );
    assert_eq!(edit.status, i32::from(StructuredEditingStatus::Editing));

    let todo: TransitionTodoListViewResponse = call_rpc(
        "tearleads.viewmodels.v1.DocumentProjectorService/TransitionTodoListView",
        &TransitionTodoListViewRequest {
            status: TodoListViewStatus::Editing.into(),
            current_item_id: "item-1".to_owned(),
            current_return_item_id: None,
            event_kind: TodoListViewEventKind::DeleteRequested.into(),
            count: 0.0,
            event_item_id: "item-2".to_owned(),
            can_write: true,
            current_item_present: true,
            return_item_present: true,
            return_item_removed: false,
            completed_count: 0.0,
        },
    );
    assert_eq!(todo.status, i32::from(TodoListViewStatus::ConfirmingDelete));
    assert_eq!(todo.return_item_id.as_deref(), Some("item-1"));

    let cal: TransitionCalendarDocumentViewResponse = call_rpc(
        "tearleads.viewmodels.v1.DocumentProjectorService/TransitionCalendarDocumentView",
        &TransitionCalendarDocumentViewRequest {
            status: CalendarDocumentViewStatus::ConfirmingDelete.into(),
            current_event_id: "ev-1".to_owned(),
            current_request_id: 0.0,
            current_return_request_id: Some(7.0),
            event_kind: CalendarDocumentViewEventKind::DeleteCancelled.into(),
            event_id: String::new(),
            event_request_id: 0.0,
            current_event_present: true,
            can_write: true,
        },
    );
    assert_eq!(cal.status, i32::from(CalendarDocumentViewStatus::Editing));
    assert!((cal.request_id - 7.0).abs() < f64::EPSILON);

    let pdf: TransitionPdfPreviewResponse = call_rpc(
        "tearleads.viewmodels.v1.DocumentProjectorService/TransitionPdfPreview",
        &TransitionPdfPreviewRequest {
            status: PdfPreviewStatus::Loading.into(),
            current_run: 3.0,
            current_storage_key: "k1".to_owned(),
            current_open_error: None,
            current_message: String::new(),
            event_kind: PdfPreviewEventKind::BytesLoaded.into(),
            event_run: 3.0,
            event_storage_key: String::new(),
            event_message: String::new(),
        },
    );
    assert_eq!(pdf.status, i32::from(PdfPreviewStatus::Loaded));
    assert!(pdf.use_event_bytes);

    let save: TransitionPrimaryDocumentSaveResponse = call_rpc(
        "tearleads.viewmodels.v1.DocumentProjectorService/TransitionPrimaryDocumentSave",
        &TransitionPrimaryDocumentSaveRequest {
            status: PrimaryDocumentSaveStatus::Saving.into(),
            current_error: String::new(),
            event_kind: PrimaryDocumentSaveEventKind::Failed.into(),
            same_request: true,
            event_error: "denied".to_owned(),
        },
    );
    assert_eq!(save.status, i32::from(PrimaryDocumentSaveStatus::Failed));
    assert_eq!(save.error, "denied");

    let err = call_rpc_err(
        "tearleads.viewmodels.v1.DocumentProjectorService/TransitionPrimaryDocumentSave",
        &TransitionPrimaryDocumentSaveRequest {
            status: PrimaryDocumentSaveStatus::Unspecified.into(),
            current_error: String::new(),
            event_kind: PrimaryDocumentSaveEventKind::Save.into(),
            same_request: false,
            event_error: String::new(),
        },
    );
    assert_eq!(err, i32::from(ErrorCode::InvalidArgument));
}

#[test]
fn iso_date_rejects_signs_and_calendar_and_todo_edge_cases_hold() {
    use crate::documents::iso_date::{add_days_iso, is_valid_iso_calendar_date};

    assert!(!is_valid_iso_calendar_date("+123-01-01"));
    assert!(!is_valid_iso_calendar_date("2024-+1-+5"));
    assert!(!is_valid_iso_calendar_date("2024-02-30"));
    assert_eq!(add_days_iso("2024-02-30", 1), "2024-02-30");

    // Weekday recurrence skips Saturday/Sunday and respects repeat_until + exdates.
    let weekdays: ExpandCalendarOccurrencesResponse = call_rpc(
        "tearleads.viewmodels.v1.DocumentProjectorService/ExpandCalendarOccurrences",
        &ExpandCalendarOccurrencesRequest {
            start_date: "2026-03-06".to_owned(), // Friday
            end_date: "2026-03-06".to_owned(),
            repeat: "weekdays".to_owned(),
            repeat_interval: 1.0,
            repeat_until: Some("2026-03-11".to_owned()),
            exdates: vec!["2026-03-10".to_owned()],
            range_start: "2026-03-01".to_owned(),
            range_end: "2026-03-31".to_owned(),
            limit: None,
        },
    );
    let starts: Vec<&str> = weekdays
        .occurrences
        .iter()
        .map(|o| o.start_date.as_str())
        .collect();
    assert_eq!(starts, vec!["2026-03-06", "2026-03-09", "2026-03-11"]);

    // Interval recurrence (every 2 weeks).
    let biweekly: ExpandCalendarOccurrencesResponse = call_rpc(
        "tearleads.viewmodels.v1.DocumentProjectorService/ExpandCalendarOccurrences",
        &ExpandCalendarOccurrencesRequest {
            start_date: "2026-01-05".to_owned(),
            end_date: "2026-01-05".to_owned(),
            repeat: "weekly".to_owned(),
            repeat_interval: 2.0,
            repeat_until: Some("2026-02-05".to_owned()),
            exdates: Vec::new(),
            range_start: "2026-01-01".to_owned(),
            range_end: "2026-02-28".to_owned(),
            limit: None,
        },
    );
    let biweekly_starts: Vec<&str> = biweekly
        .occurrences
        .iter()
        .map(|o| o.start_date.as_str())
        .collect();
    assert_eq!(
        biweekly_starts,
        vec!["2026-01-05", "2026-01-19", "2026-02-02"]
    );

    // 3-way tie run in planOrderPlacement spreads keys monotonically.
    let tie_plan: PlanOrderPlacementResponse = call_rpc(
        "tearleads.viewmodels.v1.DocumentProjectorService/PlanOrderPlacement",
        &PlanOrderPlacementRequest {
            siblings: vec![
                OrderedSiblingMessage {
                    id: "a".to_owned(),
                    order: "V".to_owned(),
                },
                OrderedSiblingMessage {
                    id: "b".to_owned(),
                    order: "V".to_owned(),
                },
                OrderedSiblingMessage {
                    id: "c".to_owned(),
                    order: "V".to_owned(),
                },
            ],
            index: 1.0,
            moving_id: "m".to_owned(),
        },
    );
    assert_eq!(tie_plan.writes.len(), 3);
    assert!(tie_plan.writes[0].order < tie_plan.writes[1].order);
    assert!(tie_plan.writes[1].order < tie_plan.writes[2].order);
}

#[test]
fn pdf_same_open_error_and_todo_items_changed_transitions() {
    let same_err: TransitionPdfPreviewResponse = call_rpc(
        "tearleads.viewmodels.v1.DocumentProjectorService/TransitionPdfPreview",
        &TransitionPdfPreviewRequest {
            status: PdfPreviewStatus::Loaded.into(),
            current_run: 2.0,
            current_storage_key: "k".to_owned(),
            current_open_error: Some("boom".to_owned()),
            current_message: String::new(),
            event_kind: PdfPreviewEventKind::OpenFailed.into(),
            event_run: 2.0,
            event_storage_key: String::new(),
            event_message: "boom".to_owned(),
        },
    );
    assert!(!same_err.changed);

    // ConfirmingClear exits to editing when completed_count drops to 0 and return item still exists.
    let clear_zero: TransitionTodoListViewResponse = call_rpc(
        "tearleads.viewmodels.v1.DocumentProjectorService/TransitionTodoListView",
        &TransitionTodoListViewRequest {
            status: TodoListViewStatus::ConfirmingClear.into(),
            current_item_id: String::new(),
            current_return_item_id: Some("r1".to_owned()),
            event_kind: TodoListViewEventKind::ItemsChanged.into(),
            count: 0.0,
            event_item_id: String::new(),
            can_write: true,
            current_item_present: false,
            return_item_present: true,
            return_item_removed: false,
            completed_count: 0.0,
        },
    );
    assert!(clear_zero.changed);
    assert_eq!(clear_zero.status, i32::from(TodoListViewStatus::Editing));
    assert_eq!(clear_zero.item_id, "r1");

    // ConfirmingDelete drops missing return_item_id while target still exists.
    let drop_return: TransitionTodoListViewResponse = call_rpc(
        "tearleads.viewmodels.v1.DocumentProjectorService/TransitionTodoListView",
        &TransitionTodoListViewRequest {
            status: TodoListViewStatus::ConfirmingDelete.into(),
            current_item_id: "t1".to_owned(),
            current_return_item_id: Some("r1".to_owned()),
            event_kind: TodoListViewEventKind::ItemsChanged.into(),
            count: 0.0,
            event_item_id: String::new(),
            can_write: true,
            current_item_present: true,
            return_item_present: false,
            return_item_removed: false,
            completed_count: 1.0,
        },
    );
    assert!(drop_return.changed);
    assert_eq!(
        drop_return.status,
        i32::from(TodoListViewStatus::ConfirmingDelete)
    );
    assert_eq!(drop_return.return_item_id, None);
}

#[test]
fn year_9999_weekday_recurrences_terminate_and_env_names_match() {
    let todo_end: ComputeTodoRecurrenceResponse = call_rpc(
        "tearleads.viewmodels.v1.DocumentProjectorService/ComputeTodoRecurrence",
        &ComputeTodoRecurrenceRequest {
            due_date: "9999-12-31".to_owned(),
            repeat: "weekdays".to_owned(),
            today_iso: "9999-12-31".to_owned(),
        },
    );
    assert_eq!(todo_end.next_due_date, "10000-01-01");

    let cal_end: ExpandCalendarOccurrencesResponse = call_rpc(
        "tearleads.viewmodels.v1.DocumentProjectorService/ExpandCalendarOccurrences",
        &ExpandCalendarOccurrencesRequest {
            start_date: "9999-12-30".to_owned(),
            end_date: "9999-12-30".to_owned(),
            repeat: "weekdays".to_owned(),
            repeat_interval: 1.0,
            repeat_until: None,
            exdates: Vec::new(),
            range_start: "9999-12-29".to_owned(),
            range_end: "9999-12-31".to_owned(),
            limit: None,
        },
    );
    let end_starts: Vec<&str> = cal_end
        .occurrences
        .iter()
        .map(|o| o.start_date.as_str())
        .collect();
    assert_eq!(end_starts, vec!["9999-12-30", "9999-12-31"]);

    let nested_env: ClassifyDocumentFileImportResponse = call_rpc(
        "tearleads.viewmodels.v1.DocumentProjectorService/ClassifyDocumentFileImport",
        &ClassifyDocumentFileImportRequest {
            file_name: "x.env.a.b".to_owned(),
            declared_mime_type: "text/plain".to_owned(),
        },
    );
    assert_eq!(nested_env.document_kind, "note");
}

#[test]
fn unix_days_to_ymd_clamps_extreme_i64_values_without_overflow() {
    use crate::documents::iso_date::{add_days_iso, unix_days_to_ymd};

    let (min_year, min_month, min_day) = unix_days_to_ymd(i64::MIN);
    assert!(min_year < 0);
    assert!((1..=12).contains(&min_month));
    assert!((1..=31).contains(&min_day));

    let (max_year, max_month, max_day) = unix_days_to_ymd(i64::MAX);
    assert!(max_year > 0);
    assert!((1..=12).contains(&max_month));
    assert!((1..=31).contains(&max_day));

    assert_ne!(add_days_iso("2026-01-01", i64::MAX), "");
    assert_ne!(add_days_iso("2026-01-01", i64::MIN), "");
}
