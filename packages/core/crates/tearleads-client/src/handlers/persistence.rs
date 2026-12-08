//! RPC handler for `tearleads.client.v1.ClientPersistenceService`.

use tearleads_proto::client::v1::{
    self as proto, BuildDocumentSearchSnippetRequest, BuildDocumentSearchSnippetResponse,
    BuildWindowedSearchSegmentsRequest, BuildWindowedSearchSegmentsResponse,
    CalendarSourceMetadataMessage, ClassifyDatabaseErrorChainRequest,
    ClassifyDatabaseErrorChainResponse, ClassifyLocalSchemaRequest, ClassifyLocalSchemaResponse,
    DatabaseFailureKind as ProtoFailureKind, ExtractDefaultDocumentSearchProjectionRequest,
    ExtractDefaultDocumentSearchProjectionResponse, FoldSearchTextRequest, FoldSearchTextResponse,
    HighlightSearchTextRequest, HighlightSearchTextResponse, LocalSchemaStatus,
    LocalSchemaStepMessage, NormalizeCalendarExdatesRequest, NormalizeCalendarExdatesResponse,
    NormalizeDocumentCalendarProjectionRequest, NormalizeDocumentCalendarProjectionResponse,
    NormalizeDocumentSearchTextRequest, NormalizeDocumentSearchTextResponse,
    NormalizedCalendarItemMessage, ParseHybridSearchQueryRequest, ParseHybridSearchQueryResponse,
    ParsedSearchTermMessage, SearchMatchField as ProtoSearchMatchField,
    SearchSnippetSegmentMessage, ValidateLocalSchemaMigrationsRequest,
    ValidateLocalSchemaMigrationsResponse,
};

use crate::ClientError;
use crate::persistence::availability::{DatabaseFailureKind, classify_database_error_chain};
use crate::persistence::calendar::{
    CalendarItemInput, CalendarSourceMetadata, normalize_calendar_exdates,
    normalize_document_calendar_projection,
};
use crate::persistence::migrations::{
    LocalSchemaState, classify_local_schema, local_schema_state_error,
    validate_local_schema_migrations,
};
use crate::persistence::projections::{
    extract_default_document_search_projection, normalize_document_search_text,
};
use crate::persistence::search::{fold_search_text, parse_hybrid_search_query};
use crate::persistence::snippets::{
    SearchMatchField, SearchSnippetSegment, build_document_search_snippet,
    build_windowed_search_segments, highlight_search_text,
};

pub(crate) struct ClientPersistenceHandler;

fn encode_segments(segments: Vec<SearchSnippetSegment>) -> Vec<SearchSnippetSegmentMessage> {
    segments
        .into_iter()
        .map(|seg| SearchSnippetSegmentMessage {
            text: seg.text,
            highlighted: seg.highlighted,
        })
        .collect()
}

impl proto::ClientPersistenceServiceHandler for ClientPersistenceHandler {
    type Error = ClientError;

    fn validate_local_schema_migrations(
        &self,
        request: ValidateLocalSchemaMigrationsRequest,
    ) -> Result<ValidateLocalSchemaMigrationsResponse, Self::Error> {
        let pairs: Vec<(f64, &str)> = request
            .migrations
            .iter()
            .map(|step| (step.version, step.name.as_str()))
            .collect();
        validate_local_schema_migrations(&pairs)?;
        Ok(ValidateLocalSchemaMigrationsResponse { valid: true })
    }

    fn classify_local_schema(
        &self,
        request: ClassifyLocalSchemaRequest,
    ) -> Result<ClassifyLocalSchemaResponse, Self::Error> {
        let ledger_pairs: Vec<(f64, &str)> = request
            .ledger
            .iter()
            .map(|step| (step.version, step.name.as_str()))
            .collect();
        let migration_pairs: Vec<(f64, &str)> = request
            .migrations
            .iter()
            .map(|step| (step.version, step.name.as_str()))
            .collect();
        let ledger_arg = (!request.ledger_malformed).then_some(ledger_pairs.as_slice());
        let state = classify_local_schema(ledger_arg, request.has_user_tables, &migration_pairs);
        let error_message = local_schema_state_error(&state);

        let to_steps = |steps: Vec<crate::persistence::migrations::LocalSchemaStep>| {
            steps
                .into_iter()
                .map(|step| LocalSchemaStepMessage {
                    version: f64::from(step.version),
                    name: step.name,
                })
                .collect()
        };

        let response = match state {
            LocalSchemaState::Fresh { record } => ClassifyLocalSchemaResponse {
                status: LocalSchemaStatus::Fresh.into(),
                version: 0,
                supported: 0,
                diverged_reason: String::new(),
                record_steps: to_steps(record),
                pending_versions: Vec::new(),
                error_message,
            },
            LocalSchemaState::Legacy {
                record,
                pending_versions,
            } => ClassifyLocalSchemaResponse {
                status: LocalSchemaStatus::Legacy.into(),
                version: 0,
                supported: 0,
                diverged_reason: String::new(),
                record_steps: to_steps(record),
                pending_versions,
                error_message,
            },
            LocalSchemaState::Behind {
                version,
                pending_versions,
            } => ClassifyLocalSchemaResponse {
                status: LocalSchemaStatus::Behind.into(),
                version,
                supported: 0,
                diverged_reason: String::new(),
                record_steps: Vec::new(),
                pending_versions,
                error_message,
            },
            LocalSchemaState::Current { version } => ClassifyLocalSchemaResponse {
                status: LocalSchemaStatus::Current.into(),
                version,
                supported: 0,
                diverged_reason: String::new(),
                record_steps: Vec::new(),
                pending_versions: Vec::new(),
                error_message,
            },
            LocalSchemaState::Ahead { version, supported } => ClassifyLocalSchemaResponse {
                status: LocalSchemaStatus::Ahead.into(),
                version,
                supported,
                diverged_reason: String::new(),
                record_steps: Vec::new(),
                pending_versions: Vec::new(),
                error_message,
            },
            LocalSchemaState::Diverged { reason } => ClassifyLocalSchemaResponse {
                status: LocalSchemaStatus::Diverged.into(),
                version: 0,
                supported: 0,
                diverged_reason: reason,
                record_steps: Vec::new(),
                pending_versions: Vec::new(),
                error_message,
            },
        };
        Ok(response)
    }

    fn classify_database_error_chain(
        &self,
        request: ClassifyDatabaseErrorChainRequest,
    ) -> Result<ClassifyDatabaseErrorChainResponse, Self::Error> {
        let kind = classify_database_error_chain(
            &request.messages,
            request.has_unavailable_error_instance,
            &request.busy_message,
        );
        let proto_kind = match kind {
            DatabaseFailureKind::Busy => ProtoFailureKind::Busy,
            DatabaseFailureKind::Unavailable => ProtoFailureKind::Unavailable,
            DatabaseFailureKind::Failed => ProtoFailureKind::Failed,
        };
        Ok(ClassifyDatabaseErrorChainResponse {
            kind: proto_kind.into(),
        })
    }

    fn parse_hybrid_search_query(
        &self,
        request: ParseHybridSearchQueryRequest,
    ) -> Result<ParseHybridSearchQueryResponse, Self::Error> {
        let parsed = parse_hybrid_search_query(&request.raw_query);
        Ok(ParseHybridSearchQueryResponse {
            terms: parsed
                .terms
                .into_iter()
                .map(|term| ParsedSearchTermMessage {
                    phrase: term.phrase,
                    text: term.text,
                })
                .collect(),
            word_match_expr: parsed.word_match_expr,
            trigram_match_expr: parsed.trigram_match_expr,
            short_terms: parsed.short_terms,
            highlight_terms: parsed.highlight_terms,
            is_empty: parsed.is_empty,
        })
    }

    fn fold_search_text(
        &self,
        request: FoldSearchTextRequest,
    ) -> Result<FoldSearchTextResponse, Self::Error> {
        Ok(FoldSearchTextResponse {
            folded: fold_search_text(&request.text),
        })
    }

    fn highlight_search_text(
        &self,
        request: HighlightSearchTextRequest,
    ) -> Result<HighlightSearchTextResponse, Self::Error> {
        let segments = highlight_search_text(&request.text, &request.terms);
        Ok(HighlightSearchTextResponse {
            segments: encode_segments(segments),
        })
    }

    fn build_windowed_search_segments(
        &self,
        request: BuildWindowedSearchSegmentsRequest,
    ) -> Result<BuildWindowedSearchSegmentsResponse, Self::Error> {
        match build_windowed_search_segments(&request.text, &request.terms, request.require_match) {
            Some(segments) => Ok(BuildWindowedSearchSegmentsResponse {
                matched: true,
                segments: encode_segments(segments),
            }),
            None => Ok(BuildWindowedSearchSegmentsResponse {
                matched: false,
                segments: Vec::new(),
            }),
        }
    }

    fn build_document_search_snippet(
        &self,
        request: BuildDocumentSearchSnippetRequest,
    ) -> Result<BuildDocumentSearchSnippetResponse, Self::Error> {
        match build_document_search_snippet(
            &request.structured_text,
            &request.attachment_text,
            &request.body_text,
            &request.terms,
        ) {
            Some(snippet) => {
                let field = match snippet.field {
                    SearchMatchField::Structured => ProtoSearchMatchField::Structured,
                    SearchMatchField::Attachment => ProtoSearchMatchField::Attachment,
                    SearchMatchField::Body => ProtoSearchMatchField::Body,
                };
                Ok(BuildDocumentSearchSnippetResponse {
                    has_snippet: true,
                    field: field.into(),
                    segments: encode_segments(snippet.segments),
                })
            }
            None => Ok(BuildDocumentSearchSnippetResponse {
                has_snippet: false,
                field: ProtoSearchMatchField::Unspecified.into(),
                segments: Vec::new(),
            }),
        }
    }

    fn normalize_document_search_text(
        &self,
        request: NormalizeDocumentSearchTextRequest,
    ) -> Result<NormalizeDocumentSearchTextResponse, Self::Error> {
        let max_chars = usize::try_from(request.max_chars).unwrap_or(0);
        Ok(NormalizeDocumentSearchTextResponse {
            text: normalize_document_search_text(&request.value, max_chars),
        })
    }

    fn extract_default_document_search_projection(
        &self,
        request: ExtractDefaultDocumentSearchProjectionRequest,
    ) -> Result<ExtractDefaultDocumentSearchProjectionResponse, Self::Error> {
        let structured_fields: Vec<(String, String)> = request
            .structured_fields
            .into_iter()
            .map(|field| (field.key, field.value))
            .collect();
        let rows: Vec<Vec<(String, String)>> = request
            .rows
            .into_iter()
            .map(|row| {
                row.fields
                    .into_iter()
                    .map(|field| (field.key, field.value))
                    .collect()
            })
            .collect();
        let out = extract_default_document_search_projection(
            &request.document_kind,
            &request.title,
            &request.text,
            &request.attachment_names,
            &structured_fields,
            &rows,
        );
        Ok(ExtractDefaultDocumentSearchProjectionResponse {
            title: out.title,
            body_text: out.body_text,
            structured_text: out.structured_text,
            attachment_text: out.attachment_text,
        })
    }

    fn normalize_document_calendar_projection(
        &self,
        request: NormalizeDocumentCalendarProjectionRequest,
    ) -> Result<NormalizeDocumentCalendarProjectionResponse, Self::Error> {
        let items: Vec<CalendarItemInput> = request
            .items
            .into_iter()
            .map(|item| CalendarItemInput {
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
        let source = request.source.map(|src| CalendarSourceMetadata {
            color: src.color,
            description: src.description,
            time_zone: src.time_zone,
        });
        let normalized = normalize_document_calendar_projection(&items, source.as_ref());
        Ok(NormalizeDocumentCalendarProjectionResponse {
            items: normalized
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
                .collect(),
            source: normalized.source.map(|src| CalendarSourceMetadataMessage {
                color: src.color,
                description: src.description,
                time_zone: src.time_zone,
            }),
        })
    }

    fn normalize_calendar_exdates(
        &self,
        request: NormalizeCalendarExdatesRequest,
    ) -> Result<NormalizeCalendarExdatesResponse, Self::Error> {
        Ok(NormalizeCalendarExdatesResponse {
            exdates: normalize_calendar_exdates(&request.exdates),
        })
    }
}
