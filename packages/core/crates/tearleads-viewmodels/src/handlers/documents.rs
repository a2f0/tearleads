//! RPC handlers for `tearleads.viewmodels.v1.DocumentProjectorService`
//! (catalog, MIME/import classification, calendar recurrence, and to-do
//! fractional ordering/recurrence).

use tearleads_proto::viewmodels::v1 as proto;
use tearleads_proto::{WireEnum, forward_rpcs, read_variant, wire_enums};

use super::{documents_machines, documents_projectors, invalid};
use crate::ViewModelError;
use crate::documents::calendar::{
    CalendarRepeat, CalendarSeriesInput, expand_calendar_occurrences,
    resolve_representative_occurrence,
};
use crate::documents::catalog::{
    classify_document_file_import, classify_document_kind, infer_file_mime_type,
};
use crate::documents::iso_date::{
    add_days_iso, add_months_anchored_iso, diff_days_iso, end_of_week_iso, start_of_week_iso,
};
use crate::documents::todo::{
    OrderedSibling, TodoDueStatus, next_todo_occurrence, order_key_between, plan_order_placement,
    todo_due_status,
};

wire_enums! {
    TodoDueStatus = proto::TodoDueStatus { None, Overdue, Today, Upcoming };
}

pub(crate) struct DocumentProjectorHandler<const PAGE_ONLY: bool = false>;

impl<const PAGE_ONLY: bool> proto::DocumentProjectorServiceHandler
    for DocumentProjectorHandler<PAGE_ONLY>
{
    type Error = ViewModelError;

    fn classify_document_kind(
        &self,
        req: proto::ClassifyDocumentKindRequest,
    ) -> Result<proto::ClassifyDocumentKindResponse, Self::Error> {
        let out = classify_document_kind(&req.kind);
        Ok(proto::ClassifyDocumentKindResponse {
            is_upload_only: out.is_upload_only,
            is_file_backed: out.is_file_backed,
            is_creatable: out.is_creatable,
        })
    }

    fn project_document(
        &self,
        req: proto::ProjectDocumentRequest,
    ) -> Result<proto::ProjectDocumentResponse, Self::Error> {
        if PAGE_ONLY {
            documents_projectors::handle_project_document_page(req)
        } else {
            documents_projectors::handle_project_document(req)
        }
    }

    forward_rpcs! {
        proto;
        validate_document_value(ValidateDocumentValueRequest) -> ValidateDocumentValueResponse
            = |request| documents_projectors::handle_validate_document_value(&request);
    }

    fn infer_file_mime_type(
        &self,
        req: proto::InferFileMimeTypeRequest,
    ) -> Result<proto::InferFileMimeTypeResponse, Self::Error> {
        let out = infer_file_mime_type(&req.file_name, &req.declared_mime_type);
        Ok(proto::InferFileMimeTypeResponse {
            extension: out.extension,
            normalized_declared_mime: out.normalized_declared_mime,
            inferred_mime_type: out.inferred_mime_type,
        })
    }

    fn classify_document_file_import(
        &self,
        req: proto::ClassifyDocumentFileImportRequest,
    ) -> Result<proto::ClassifyDocumentFileImportResponse, Self::Error> {
        let out = classify_document_file_import(&req.file_name, &req.declared_mime_type);
        Ok(proto::ClassifyDocumentFileImportResponse {
            document_kind: out.document_kind.to_owned(),
            inferred_mime_type: out.inferred_mime_type,
            is_binary_max_size: out.is_binary_max_size,
        })
    }

    fn calendar_date_math(
        &self,
        req: proto::CalendarDateMathRequest,
    ) -> Result<proto::CalendarDateMathResponse, Self::Error> {
        let mut reply = proto::CalendarDateMathResponse::default();
        let delta = i64::from(req.delta);
        reply.date_iso = read_variant!(req.op, proto::CalendarDateMathOp {
            AddDays => add_days_iso(&req.date_iso, delta),
            DiffDays => {
                let diff = diff_days_iso(&req.date_iso, &req.end_date_iso);
                reply.diff_days = i32::try_from(diff)
                    .map_err(|_| invalid("date difference overflows 32-bit range"))?;
                String::new()
            },
            AddMonthsAnchored => add_months_anchored_iso(&req.date_iso, delta),
            StartOfWeek => start_of_week_iso(&req.date_iso, req.week_starts_on),
            EndOfWeek => end_of_week_iso(&req.date_iso, req.week_starts_on),
        });
        Ok(reply)
    }

    fn expand_calendar_occurrences(
        &self,
        req: proto::ExpandCalendarOccurrencesRequest,
    ) -> Result<proto::ExpandCalendarOccurrencesResponse, Self::Error> {
        let input = CalendarSeriesInput {
            start_date: &req.start_date,
            end_date: &req.end_date,
            repeat: &req.repeat,
            repeat_interval: req.repeat_interval,
            repeat_until: req.repeat_until.as_deref(),
            exdates: &req.exdates,
        };
        let limit = req.limit.and_then(|v| usize::try_from(v).ok());
        let spans = expand_calendar_occurrences(&input, &req.range_start, &req.range_end, limit);
        Ok(proto::ExpandCalendarOccurrencesResponse {
            occurrences: spans
                .into_iter()
                .map(|span| proto::CalendarOccurrenceSpan {
                    start_date: span.start_date,
                    end_date: span.end_date,
                })
                .collect(),
        })
    }

    fn resolve_representative_occurrence(
        &self,
        req: proto::ResolveRepresentativeOccurrenceRequest,
    ) -> Result<proto::ResolveRepresentativeOccurrenceResponse, Self::Error> {
        let input = CalendarSeriesInput {
            start_date: &req.start_date,
            end_date: &req.end_date,
            repeat: &req.repeat,
            repeat_interval: req.repeat_interval,
            repeat_until: req.repeat_until.as_deref(),
            exdates: &req.exdates,
        };
        let span = resolve_representative_occurrence(&input, &req.today_iso);
        Ok(proto::ResolveRepresentativeOccurrenceResponse {
            start_date: span.start_date,
            end_date: span.end_date,
        })
    }

    fn order_key_between(
        &self,
        req: proto::OrderKeyBetweenRequest,
    ) -> Result<proto::OrderKeyBetweenResponse, Self::Error> {
        let key = order_key_between(req.lower.as_deref(), req.upper.as_deref())?;
        Ok(proto::OrderKeyBetweenResponse { key })
    }

    fn plan_order_placement(
        &self,
        req: proto::PlanOrderPlacementRequest,
    ) -> Result<proto::PlanOrderPlacementResponse, Self::Error> {
        let siblings: Vec<OrderedSibling> = req
            .siblings
            .into_iter()
            .map(|item| OrderedSibling {
                id: item.id,
                order: item.order,
            })
            .collect();
        let writes = plan_order_placement(&siblings, req.index, &req.moving_id)?;
        Ok(proto::PlanOrderPlacementResponse {
            writes: writes
                .into_iter()
                .map(|item| proto::OrderedSiblingMessage {
                    id: item.id,
                    order: item.order,
                })
                .collect(),
        })
    }

    fn compute_todo_recurrence(
        &self,
        req: proto::ComputeTodoRecurrenceRequest,
    ) -> Result<proto::ComputeTodoRecurrenceResponse, Self::Error> {
        let due_status = todo_due_status(&req.due_date, &req.today_iso).to_wire();
        let next_due_date = if req.repeat.is_empty() {
            String::new()
        } else {
            let repeat = CalendarRepeat::parse(&req.repeat)
                .ok_or_else(|| invalid(&format!("Unknown repeat {}", req.repeat)))?;
            next_todo_occurrence(&req.due_date, repeat, &req.today_iso)
        };
        Ok(proto::ComputeTodoRecurrenceResponse {
            next_due_date,
            due_status,
        })
    }

    forward_rpcs! {
        proto;
        transition_structured_document_editing(TransitionStructuredDocumentEditingRequest)
            -> TransitionStructuredDocumentEditingResponse
            = |request| documents_machines::handle_structured_editing(&request);
        transition_todo_list_view(TransitionTodoListViewRequest) -> TransitionTodoListViewResponse
            = documents_machines::handle_todo_list_view;
        transition_calendar_document_view(TransitionCalendarDocumentViewRequest)
            -> TransitionCalendarDocumentViewResponse
            = documents_machines::handle_calendar_document_view;
        transition_pdf_preview(TransitionPdfPreviewRequest) -> TransitionPdfPreviewResponse
            = documents_machines::handle_pdf_preview;
        transition_primary_document_save(TransitionPrimaryDocumentSaveRequest)
            -> TransitionPrimaryDocumentSaveResponse
            = documents_machines::handle_primary_document_save;
    }
}
