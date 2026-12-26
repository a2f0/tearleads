//! RPC handlers for `tearleads.viewmodels.v1.DocumentProjectorService`
//! (catalog, MIME/import classification, calendar recurrence, and to-do
//! fractional ordering/recurrence).

use tearleads_proto::viewmodels::v1::{
    self as proto, CalendarDateMathOp as ProtoDateOp, CalendarDateMathRequest,
    CalendarDateMathResponse, CalendarOccurrenceSpan as ProtoOccSpan,
    ClassifyDocumentFileImportRequest, ClassifyDocumentFileImportResponse,
    ClassifyDocumentKindRequest, ClassifyDocumentKindResponse, ComputeTodoRecurrenceRequest,
    ComputeTodoRecurrenceResponse, ExpandCalendarOccurrencesRequest,
    ExpandCalendarOccurrencesResponse, InferFileMimeTypeRequest, InferFileMimeTypeResponse,
    OrderKeyBetweenRequest, OrderKeyBetweenResponse, OrderedSiblingMessage,
    PlanOrderPlacementRequest, PlanOrderPlacementResponse, ProjectDocumentRequest,
    ProjectDocumentResponse, ResolveRepresentativeOccurrenceRequest,
    ResolveRepresentativeOccurrenceResponse, TodoDueStatus as ProtoDueStatus,
    TransitionCalendarDocumentViewRequest, TransitionCalendarDocumentViewResponse,
    TransitionPdfPreviewRequest, TransitionPdfPreviewResponse,
    TransitionPrimaryDocumentSaveRequest, TransitionPrimaryDocumentSaveResponse,
    TransitionStructuredDocumentEditingRequest, TransitionStructuredDocumentEditingResponse,
    TransitionTodoListViewRequest, TransitionTodoListViewResponse, ValidateDocumentValueRequest,
    ValidateDocumentValueResponse,
};

use super::{documents_machines, documents_projectors};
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

pub(crate) struct DocumentProjectorHandler<const PAGE_ONLY: bool = false>;

fn invalid(msg: &str) -> ViewModelError {
    ViewModelError::InvalidArgument(msg.to_owned())
}

impl<const PAGE_ONLY: bool> proto::DocumentProjectorServiceHandler
    for DocumentProjectorHandler<PAGE_ONLY>
{
    type Error = ViewModelError;

    fn classify_document_kind(
        &self,
        req: ClassifyDocumentKindRequest,
    ) -> Result<ClassifyDocumentKindResponse, Self::Error> {
        let out = classify_document_kind(&req.kind);
        Ok(ClassifyDocumentKindResponse {
            is_upload_only: out.is_upload_only,
            is_file_backed: out.is_file_backed,
            is_creatable: out.is_creatable,
        })
    }

    fn project_document(
        &self,
        req: ProjectDocumentRequest,
    ) -> Result<ProjectDocumentResponse, Self::Error> {
        if PAGE_ONLY {
            documents_projectors::handle_project_document_page(req)
        } else {
            documents_projectors::handle_project_document(req)
        }
    }

    fn validate_document_value(
        &self,
        req: ValidateDocumentValueRequest,
    ) -> Result<ValidateDocumentValueResponse, Self::Error> {
        documents_projectors::handle_validate_document_value(&req)
    }

    fn infer_file_mime_type(
        &self,
        req: InferFileMimeTypeRequest,
    ) -> Result<InferFileMimeTypeResponse, Self::Error> {
        let out = infer_file_mime_type(&req.file_name, &req.declared_mime_type);
        Ok(InferFileMimeTypeResponse {
            extension: out.extension,
            normalized_declared_mime: out.normalized_declared_mime,
            inferred_mime_type: out.inferred_mime_type,
        })
    }

    fn classify_document_file_import(
        &self,
        req: ClassifyDocumentFileImportRequest,
    ) -> Result<ClassifyDocumentFileImportResponse, Self::Error> {
        let out = classify_document_file_import(&req.file_name, &req.declared_mime_type);
        Ok(ClassifyDocumentFileImportResponse {
            document_kind: out.document_kind.to_owned(),
            inferred_mime_type: out.inferred_mime_type,
            is_binary_max_size: out.is_binary_max_size,
        })
    }

    fn calendar_date_math(
        &self,
        req: CalendarDateMathRequest,
    ) -> Result<CalendarDateMathResponse, Self::Error> {
        match ProtoDateOp::try_from(req.op) {
            Ok(ProtoDateOp::AddDays) => Ok(CalendarDateMathResponse {
                date_iso: add_days_iso(&req.date_iso, i64::from(req.delta)),
                diff_days: 0,
            }),
            Ok(ProtoDateOp::DiffDays) => {
                let diff = diff_days_iso(&req.date_iso, &req.end_date_iso);
                let diff_days = i32::try_from(diff)
                    .map_err(|_| invalid("date difference overflows 32-bit range"))?;
                Ok(CalendarDateMathResponse {
                    date_iso: String::new(),
                    diff_days,
                })
            }
            Ok(ProtoDateOp::AddMonthsAnchored) => Ok(CalendarDateMathResponse {
                date_iso: add_months_anchored_iso(&req.date_iso, i64::from(req.delta)),
                diff_days: 0,
            }),
            Ok(ProtoDateOp::StartOfWeek) => Ok(CalendarDateMathResponse {
                date_iso: start_of_week_iso(&req.date_iso, req.week_starts_on),
                diff_days: 0,
            }),
            Ok(ProtoDateOp::EndOfWeek) => Ok(CalendarDateMathResponse {
                date_iso: end_of_week_iso(&req.date_iso, req.week_starts_on),
                diff_days: 0,
            }),
            _ => Err(invalid("invalid CalendarDateMathOp")),
        }
    }

    fn expand_calendar_occurrences(
        &self,
        req: ExpandCalendarOccurrencesRequest,
    ) -> Result<ExpandCalendarOccurrencesResponse, Self::Error> {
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
        Ok(ExpandCalendarOccurrencesResponse {
            occurrences: spans
                .into_iter()
                .map(|span| ProtoOccSpan {
                    start_date: span.start_date,
                    end_date: span.end_date,
                })
                .collect(),
        })
    }

    fn resolve_representative_occurrence(
        &self,
        req: ResolveRepresentativeOccurrenceRequest,
    ) -> Result<ResolveRepresentativeOccurrenceResponse, Self::Error> {
        let input = CalendarSeriesInput {
            start_date: &req.start_date,
            end_date: &req.end_date,
            repeat: &req.repeat,
            repeat_interval: req.repeat_interval,
            repeat_until: req.repeat_until.as_deref(),
            exdates: &req.exdates,
        };
        let span = resolve_representative_occurrence(&input, &req.today_iso);
        Ok(ResolveRepresentativeOccurrenceResponse {
            start_date: span.start_date,
            end_date: span.end_date,
        })
    }

    fn order_key_between(
        &self,
        req: OrderKeyBetweenRequest,
    ) -> Result<OrderKeyBetweenResponse, Self::Error> {
        let key = order_key_between(req.lower.as_deref(), req.upper.as_deref())?;
        Ok(OrderKeyBetweenResponse { key })
    }

    fn plan_order_placement(
        &self,
        req: PlanOrderPlacementRequest,
    ) -> Result<PlanOrderPlacementResponse, Self::Error> {
        let siblings: Vec<OrderedSibling> = req
            .siblings
            .into_iter()
            .map(|item| OrderedSibling {
                id: item.id,
                order: item.order,
            })
            .collect();
        let writes = plan_order_placement(&siblings, req.index, &req.moving_id)?;
        Ok(PlanOrderPlacementResponse {
            writes: writes
                .into_iter()
                .map(|item| OrderedSiblingMessage {
                    id: item.id,
                    order: item.order,
                })
                .collect(),
        })
    }

    fn compute_todo_recurrence(
        &self,
        req: ComputeTodoRecurrenceRequest,
    ) -> Result<ComputeTodoRecurrenceResponse, Self::Error> {
        let due_status = match todo_due_status(&req.due_date, &req.today_iso) {
            TodoDueStatus::None => ProtoDueStatus::None,
            TodoDueStatus::Overdue => ProtoDueStatus::Overdue,
            TodoDueStatus::Today => ProtoDueStatus::Today,
            TodoDueStatus::Upcoming => ProtoDueStatus::Upcoming,
        };
        let next_due_date = if req.repeat.is_empty() {
            String::new()
        } else {
            let repeat = CalendarRepeat::parse(&req.repeat)
                .ok_or_else(|| invalid(&format!("Unknown repeat {}", req.repeat)))?;
            next_todo_occurrence(&req.due_date, repeat, &req.today_iso)
        };
        Ok(ComputeTodoRecurrenceResponse {
            next_due_date,
            due_status: due_status.into(),
        })
    }

    fn transition_structured_document_editing(
        &self,
        req: TransitionStructuredDocumentEditingRequest,
    ) -> Result<TransitionStructuredDocumentEditingResponse, Self::Error> {
        documents_machines::handle_structured_editing(&req)
    }

    fn transition_todo_list_view(
        &self,
        req: TransitionTodoListViewRequest,
    ) -> Result<TransitionTodoListViewResponse, Self::Error> {
        documents_machines::handle_todo_list_view(req)
    }

    fn transition_calendar_document_view(
        &self,
        req: TransitionCalendarDocumentViewRequest,
    ) -> Result<TransitionCalendarDocumentViewResponse, Self::Error> {
        documents_machines::handle_calendar_document_view(req)
    }

    fn transition_pdf_preview(
        &self,
        req: TransitionPdfPreviewRequest,
    ) -> Result<TransitionPdfPreviewResponse, Self::Error> {
        documents_machines::handle_pdf_preview(req)
    }

    fn transition_primary_document_save(
        &self,
        req: TransitionPrimaryDocumentSaveRequest,
    ) -> Result<TransitionPrimaryDocumentSaveResponse, Self::Error> {
        documents_machines::handle_primary_document_save(req)
    }
}
