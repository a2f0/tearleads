//! RPC handler for `tearleads.client.v1.ClientPersistenceService`.

use tearleads_proto::client::v1 as proto;
use tearleads_proto::{WireEnum, wire_enums};

use crate::ClientError;
use crate::persistence::availability::{DatabaseFailureKind, classify_database_error_chain};
use crate::persistence::calendar::{
    CalendarItemInput, CalendarSourceMetadata, NormalizedCalendarItem, normalize_calendar_exdates,
    normalize_document_calendar_projection,
};
use crate::persistence::migrations::{
    LocalSchemaState, classify_local_schema, validate_local_schema_migrations,
};
use crate::persistence::projections::{
    extract_default_document_search_projection, normalize_document_search_text,
};
use crate::persistence::search::{fold_search_text, parse_hybrid_search_query};
use crate::persistence::snippets::{
    SearchMatchField, SearchSnippetSegment, build_document_search_snippet,
    build_windowed_search_segments, highlight_search_text,
};

wire_enums! {
    DatabaseFailureKind = proto::DatabaseFailureKind { Busy, Unavailable, Failed };
    SearchMatchField = proto::SearchMatchField { Structured, Attachment, Body; Title };
}

pub(crate) struct ClientPersistenceHandler;

fn encode_segments(segments: Vec<SearchSnippetSegment>) -> Vec<proto::SearchSnippetSegmentMessage> {
    segments
        .into_iter()
        .map(|seg| proto::SearchSnippetSegmentMessage {
            text: seg.text,
            highlighted: seg.highlighted,
        })
        .collect()
}

fn step_pairs(steps: &[proto::LocalSchemaStepMessage]) -> Vec<(f64, &str)> {
    steps
        .iter()
        .map(|step| (step.version, step.name.as_str()))
        .collect()
}

impl proto::ClientPersistenceServiceHandler for ClientPersistenceHandler {
    type Error = ClientError;

    fn validate_local_schema_migrations(
        &self,
        request: proto::ValidateLocalSchemaMigrationsRequest,
    ) -> Result<proto::ValidateLocalSchemaMigrationsResponse, Self::Error> {
        let pairs = step_pairs(&request.migrations);
        validate_local_schema_migrations(&pairs)?;
        Ok(proto::ValidateLocalSchemaMigrationsResponse { valid: true })
    }

    fn classify_local_schema(
        &self,
        request: proto::ClassifyLocalSchemaRequest,
    ) -> Result<proto::ClassifyLocalSchemaResponse, Self::Error> {
        let ledger_pairs = step_pairs(&request.ledger);
        let migration_pairs = step_pairs(&request.migrations);
        let ledger_arg = (!request.ledger_malformed).then_some(ledger_pairs.as_slice());
        let state = classify_local_schema(ledger_arg, request.has_user_tables, &migration_pairs);

        let to_steps = |steps: Vec<crate::persistence::migrations::LocalSchemaStep>| {
            steps
                .into_iter()
                .map(|step| proto::LocalSchemaStepMessage {
                    version: f64::from(step.version),
                    name: step.name,
                })
                .collect()
        };

        let mut reply = proto::ClassifyLocalSchemaResponse::default();
        reply.status = match state {
            LocalSchemaState::Fresh { record } => {
                reply.record_steps = to_steps(record);
                proto::LocalSchemaStatus::Fresh
            }
            LocalSchemaState::Behind {
                version,
                pending_versions,
            } => {
                reply.version = version;
                reply.pending_versions = pending_versions;
                proto::LocalSchemaStatus::Behind
            }
            LocalSchemaState::Current { version } => {
                reply.version = version;
                proto::LocalSchemaStatus::Current
            }
            LocalSchemaState::Ahead { version, supported } => {
                reply.version = version;
                reply.supported = supported;
                proto::LocalSchemaStatus::Ahead
            }
            LocalSchemaState::Diverged { reason } => {
                reply.diverged_reason = reason;
                proto::LocalSchemaStatus::Diverged
            }
        }
        .into();
        Ok(reply)
    }

    fn classify_database_error_chain(
        &self,
        request: proto::ClassifyDatabaseErrorChainRequest,
    ) -> Result<proto::ClassifyDatabaseErrorChainResponse, Self::Error> {
        let kind = classify_database_error_chain(
            &request.messages,
            request.has_unavailable_error_instance,
            &request.busy_message,
        );
        let kind = kind.to_wire();
        Ok(proto::ClassifyDatabaseErrorChainResponse { kind })
    }

    fn parse_hybrid_search_query(
        &self,
        request: proto::ParseHybridSearchQueryRequest,
    ) -> Result<proto::ParseHybridSearchQueryResponse, Self::Error> {
        let parsed = parse_hybrid_search_query(&request.raw_query);
        Ok(proto::ParseHybridSearchQueryResponse {
            terms: parsed
                .terms
                .into_iter()
                .map(|term| proto::ParsedSearchTermMessage {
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
        request: proto::FoldSearchTextRequest,
    ) -> Result<proto::FoldSearchTextResponse, Self::Error> {
        Ok(proto::FoldSearchTextResponse {
            folded: fold_search_text(&request.text),
        })
    }

    fn highlight_search_text(
        &self,
        request: proto::HighlightSearchTextRequest,
    ) -> Result<proto::HighlightSearchTextResponse, Self::Error> {
        let segments = highlight_search_text(&request.text, &request.terms);
        Ok(proto::HighlightSearchTextResponse {
            segments: encode_segments(segments),
        })
    }

    fn build_windowed_search_segments(
        &self,
        request: proto::BuildWindowedSearchSegmentsRequest,
    ) -> Result<proto::BuildWindowedSearchSegmentsResponse, Self::Error> {
        match build_windowed_search_segments(&request.text, &request.terms, request.require_match) {
            Some(segments) => Ok(proto::BuildWindowedSearchSegmentsResponse {
                matched: true,
                segments: encode_segments(segments),
            }),
            None => Ok(proto::BuildWindowedSearchSegmentsResponse {
                matched: false,
                segments: Vec::new(),
            }),
        }
    }

    fn build_document_search_snippet(
        &self,
        request: proto::BuildDocumentSearchSnippetRequest,
    ) -> Result<proto::BuildDocumentSearchSnippetResponse, Self::Error> {
        match build_document_search_snippet(
            &request.structured_text,
            &request.attachment_text,
            &request.body_text,
            &request.terms,
        ) {
            Some(snippet) => {
                let field = snippet.field.to_wire();
                Ok(proto::BuildDocumentSearchSnippetResponse {
                    has_snippet: true,
                    field,
                    segments: encode_segments(snippet.segments),
                })
            }
            None => Ok(proto::BuildDocumentSearchSnippetResponse {
                has_snippet: false,
                field: proto::SearchMatchField::Unspecified.into(),
                segments: Vec::new(),
            }),
        }
    }

    fn normalize_document_search_text(
        &self,
        request: proto::NormalizeDocumentSearchTextRequest,
    ) -> Result<proto::NormalizeDocumentSearchTextResponse, Self::Error> {
        let max_chars = usize::try_from(request.max_chars).unwrap_or(0);
        Ok(proto::NormalizeDocumentSearchTextResponse {
            text: normalize_document_search_text(&request.value, max_chars),
        })
    }

    fn extract_default_document_search_projection(
        &self,
        request: proto::ExtractDefaultDocumentSearchProjectionRequest,
    ) -> Result<proto::ExtractDefaultDocumentSearchProjectionResponse, Self::Error> {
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
        Ok(proto::ExtractDefaultDocumentSearchProjectionResponse {
            title: out.title,
            body_text: out.body_text,
            structured_text: out.structured_text,
            attachment_text: out.attachment_text,
        })
    }

    fn normalize_document_calendar_projection(
        &self,
        request: proto::NormalizeDocumentCalendarProjectionRequest,
    ) -> Result<proto::NormalizeDocumentCalendarProjectionResponse, Self::Error> {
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
        Ok(proto::NormalizeDocumentCalendarProjectionResponse {
            items: normalized
                .items
                .into_iter()
                .map(proto::NormalizedCalendarItemMessage::from)
                .collect(),
            source: normalized
                .source
                .map(proto::CalendarSourceMetadataMessage::from),
        })
    }

    fn normalize_calendar_exdates(
        &self,
        request: proto::NormalizeCalendarExdatesRequest,
    ) -> Result<proto::NormalizeCalendarExdatesResponse, Self::Error> {
        Ok(proto::NormalizeCalendarExdatesResponse {
            exdates: normalize_calendar_exdates(&request.exdates),
        })
    }
}

impl From<NormalizedCalendarItem> for proto::NormalizedCalendarItemMessage {
    fn from(item: NormalizedCalendarItem) -> Self {
        Self {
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
        }
    }
}

impl From<CalendarSourceMetadata> for proto::CalendarSourceMetadataMessage {
    fn from(source: CalendarSourceMetadata) -> Self {
        Self {
            color: source.color,
            description: source.description,
            time_zone: source.time_zone,
        }
    }
}
