//! Shared Protobuf decoders and encoders for `EngineQueryService`.

use tearleads_engine::editing::{
    PendingDownloadObjectKind, PendingDownloadQueueItem, PendingDownloadReason,
};
use tearleads_proto::engine::v1::{
    CalendarItem, CalendarSourceSummary, CompletedAttachmentDownloadItem,
    CompletedContainerDownloadItem, CompletedDocumentDownloadItem,
    CompletedDownloadItem as ProtoCompletedDownloadItem, ContactIdentityCandidate,
    ContainerSearchItem, DocumentSummary, FailedTry as ProtoFailedTry, ListAllDocumentsSort,
    ListPendingWritesResponse, PendingAttachmentDownloadItem, PendingAttachmentUploadItem,
    PendingContentDownloadItem, PendingDownloadItem as ProtoPendingDownloadItem,
    PendingDownloadObjectKind as ProtoPendingDownloadObjectKind,
    PendingDownloadReason as ProtoPendingDownloadReason, PendingQueuedUpdateItem, QueryScopeFilter,
    QueryScopeKind, SearchDocumentsResponse, SearchItemKind, SearchItemKindFilter,
    SearchResultItem, SearchSortDirection, SearchSortKey, SearchSortOption, StringListFilter,
    completed_download_item, pending_download_item, search_result_item,
};

use crate::commands_calendar_queries::{CalendarItemJoined, CalendarSourceRow};
use crate::commands_contacts::ContactIdentityCandidateRow;
use crate::commands_pending_writes::{
    PendingAttachmentRow, PendingWritesCoreResult, QueuedUpdateRow,
};
use crate::commands_query_scope::ParsedScopeParams;
use crate::commands_search::{SearchResultItemCore, SearchSortDirCore, SearchSortKeyCore};
use crate::host_bridge::format_epoch_ms_iso;
use crate::proto_containers_recovery::usize_to_u64;
use crate::proto_dispatch::{EngineProtoError, validate_opt_non_empty};
use crate::proto_org_encode::encode_local_intent_proto;
use crate::sync_download_history::CompletedDownloadItem;
use crate::sync_failed_tries::FailedTry;

pub(crate) fn decode_opt_offset(offset: Option<u64>) -> Result<usize, EngineProtoError> {
    offset
        .map(|n| {
            usize::try_from(n).map_err(|_| {
                EngineProtoError::invalid_argument(
                    "optional field 'offset' must be a non-negative integer",
                )
            })
        })
        .transpose()
        .map(Option::unwrap_or_default)
}

pub(crate) fn decode_opt_string_list(
    filter: Option<&StringListFilter>,
    field: &str,
) -> Result<Option<Vec<String>>, EngineProtoError> {
    let Some(list) = filter else {
        return Ok(None);
    };
    let mut out = Vec::with_capacity(list.values.len());
    for entry in &list.values {
        if entry.is_empty() {
            return Err(EngineProtoError::invalid_argument(format!(
                "every entry in '{field}' must be a non-empty string"
            )));
        }
        out.push(entry.clone());
    }
    Ok(Some(out))
}

pub(crate) fn decode_list_all_documents_sort(raw: i32) -> Result<&'static str, EngineProtoError> {
    match ListAllDocumentsSort::try_from(raw) {
        Ok(ListAllDocumentsSort::Unspecified | ListAllDocumentsSort::UpdatedDesc) => {
            Ok("updated_desc")
        }
        Ok(ListAllDocumentsSort::UpdatedAsc) => Ok("updated_asc"),
        Ok(ListAllDocumentsSort::TitleAsc) => Ok("title_asc"),
        Ok(ListAllDocumentsSort::TitleDesc) => Ok("title_desc"),
        Ok(ListAllDocumentsSort::KindAsc) => Ok("kind_asc"),
        Err(_) => Err(EngineProtoError::invalid_argument(format!(
            "unsupported document sort '{raw}'"
        ))),
    }
}

pub(crate) fn decode_scope_filter_proto(
    scope: Option<&QueryScopeFilter>,
) -> Result<ParsedScopeParams<'_>, EngineProtoError> {
    let Some(s) = scope else {
        return Ok(ParsedScopeParams {
            scope_kind: None,
            folder_cid: None,
            include_subfolders: true,
            include_trash: false,
            trash_ids_list: None,
            org_id: None,
            visible_slots: None,
        });
    };
    let scope_kind = match QueryScopeKind::try_from(s.kind) {
        Ok(QueryScopeKind::Unspecified) => None,
        Ok(QueryScopeKind::Global) => Some("global"),
        Ok(QueryScopeKind::Folder) => Some("folder"),
        Err(_) => {
            return Err(EngineProtoError::invalid_argument(format!(
                "unsupported query scope kind '{}'",
                s.kind
            )));
        }
    };
    Ok(ParsedScopeParams {
        scope_kind,
        folder_cid: validate_opt_non_empty(s.container_id.as_deref(), "containerId")?,
        include_subfolders: s.include_subfolders.unwrap_or(true),
        include_trash: s.include_trash,
        trash_ids_list: decode_opt_string_list(
            s.trash_container_ids.as_ref(),
            "trashContainerIds",
        )?,
        org_id: validate_opt_non_empty(s.organization_id.as_deref(), "organizationId")?,
        visible_slots: decode_opt_string_list(
            s.visible_system_slots.as_ref(),
            "visibleSystemSlots",
        )?,
    })
}

pub(crate) fn decode_search_item_kinds(
    item_kinds: Option<&SearchItemKindFilter>,
    has_document_kinds: bool,
    has_scope: bool,
    allow_empty_query: bool,
) -> Result<(bool, bool), EngineProtoError> {
    let Some(filter) = item_kinds else {
        return Ok((
            true,
            !has_document_kinds && (has_scope || allow_empty_query),
        ));
    };
    let mut include_docs = false;
    let mut include_containers = false;
    for &raw in &filter.values {
        match SearchItemKind::try_from(raw) {
            Ok(SearchItemKind::Document) => include_docs = true,
            Ok(SearchItemKind::Container) => include_containers = true,
            _ => {
                return Err(EngineProtoError::invalid_argument(format!(
                    "unsupported search itemKind '{raw}'"
                )));
            }
        }
    }
    Ok((include_docs, include_containers))
}

pub(crate) fn decode_search_sort(
    sort: Option<&SearchSortOption>,
) -> Result<(SearchSortKeyCore, SearchSortDirCore), EngineProtoError> {
    let Some(opt) = sort else {
        return Ok((SearchSortKeyCore::Relevance, SearchSortDirCore::Desc));
    };
    let key = match SearchSortKey::try_from(opt.key) {
        Ok(SearchSortKey::Unspecified | SearchSortKey::Relevance) => SearchSortKeyCore::Relevance,
        Ok(SearchSortKey::Modified) => SearchSortKeyCore::Modified,
        Ok(SearchSortKey::Name) => SearchSortKeyCore::Name,
        Ok(SearchSortKey::Type) => SearchSortKeyCore::Type,
        Err(_) => {
            return Err(EngineProtoError::invalid_argument(format!(
                "unsupported search sort key '{}'",
                opt.key
            )));
        }
    };
    let dir = match SearchSortDirection::try_from(opt.direction) {
        Ok(SearchSortDirection::Unspecified | SearchSortDirection::Desc) => SearchSortDirCore::Desc,
        Ok(SearchSortDirection::Asc) => SearchSortDirCore::Asc,
        Err(_) => {
            return Err(EngineProtoError::invalid_argument(format!(
                "unsupported search sort direction '{}'",
                opt.direction
            )));
        }
    };
    Ok((key, dir))
}

pub(crate) fn encode_calendar_source_proto(s: CalendarSourceRow) -> CalendarSourceSummary {
    CalendarSourceSummary {
        local_id: s.local_id,
        document_id: s.document_id,
        container_id: s.container_id,
        container_name: s.container_name,
        organization_id: s.organization_id,
        title: s.title,
        color: s.color,
        description: s.description,
        time_zone: s.time_zone,
        can_write: s.can_write,
        linked_container_count: s.linked_container_count,
        updated_at: s.updated_at,
    }
}

pub(crate) fn encode_calendar_item_proto(it: CalendarItemJoined) -> CalendarItem {
    CalendarItem {
        local_id: it.item.local_id,
        item_key: it.item.item_key,
        category: it.item.category,
        title: it.item.title,
        all_day: it.item.all_day,
        start_date: it.item.start_date,
        start_time: it.item.start_time,
        end_date: it.item.end_date,
        end_time: it.item.end_time,
        location: it.item.location,
        container_id: it.container_id,
        document_id: it.document_id,
        row_id: it.item.row_id,
        can_write: it.can_write,
        notes: it.item.notes,
        time_zone: it.item.time_zone,
        repeat: it.item.repeat,
        repeat_rule: it.repeat_rule,
        repeat_interval: it.item.repeat_interval,
        repeat_until: it.item.repeat_until,
        exdates: it.exdates,
        calendar_color: it.calendar_color,
        document_kind: it.document_kind,
        document_title: it.document_title,
        updated_at: it.updated_at,
    }
}

pub(crate) fn encode_identity_candidate_proto(
    r: ContactIdentityCandidateRow,
) -> ContactIdentityCandidate {
    ContactIdentityCandidate {
        local_id: r.local_id,
        document_id: r.document_id,
        container_id: r.container_id,
        recovery_document_id: r.recovery_document_id,
        user_id: r.user_id,
        first_name: r.first_name,
        last_name: r.last_name,
        nickname: r.nickname,
        encapsulation_public_key: r.encapsulation_public_key,
        is_self: r.is_self,
        updated_at: r.updated_at,
    }
}

fn encode_failed_try_proto(failed: FailedTry) -> ProtoFailedTry {
    ProtoFailedTry {
        error: failed.message,
        failed_at: format_epoch_ms_iso(failed.failed_at_ms),
    }
}

fn encode_queued_update_proto(u: QueuedUpdateRow) -> PendingQueuedUpdateItem {
    PendingQueuedUpdateItem {
        app_kind: u.app_kind,
        local_id: u.local_id,
        document_id: u.document_id,
        container_id: u.container_id,
        document_kind: u.document_kind,
        title: u.title,
        update_count: u.update_count,
        oldest_created_at: u.oldest_created_at,
        newest_created_at: u.newest_created_at,
        sync_failure_code: u.sync_failure_code,
        sync_failure_message: u.sync_failure_message,
        sync_failure_attempted_at: u.sync_failure_attempted_at,
        organization_id: u.organization_id,
        last_try: u.last_try.map(encode_failed_try_proto),
    }
}

fn encode_pending_attachment_proto(a: PendingAttachmentRow) -> PendingAttachmentUploadItem {
    PendingAttachmentUploadItem {
        local_id: a.local_id,
        slot_id: a.slot_id,
        name: a.name,
        mime_type: a.mime_type,
        byte_length: a.byte_length,
        created_at: a.created_at,
        requeued: a.requeued,
        document_id: a.document_id,
        container_id: a.container_id,
        title: a.title,
        sync_failure_code: a.sync_failure_code,
        organization_id: a.organization_id,
        last_try: a.last_try.map(encode_failed_try_proto),
    }
}

pub(crate) fn encode_pending_writes_proto(
    res: PendingWritesCoreResult,
    leavers_error: Option<String>,
) -> ListPendingWritesResponse {
    ListPendingWritesResponse {
        queued_updates: res
            .queued_updates
            .into_iter()
            .map(encode_queued_update_proto)
            .collect(),
        pending_attachments: res
            .pending_attachments
            .into_iter()
            .map(encode_pending_attachment_proto)
            .collect(),
        local_intents: res
            .local_intents
            .into_iter()
            .map(encode_local_intent_proto)
            .collect(),
        orphaned_document_count: usize_to_u64(res.orphaned_document_count),
        orphaned_document_ids: res.orphaned_document_ids,
        retained_recovery_folder_count: usize_to_u64(res.retained_recovery_folder_count),
        retained_recovery_folder_ids: res.retained_recovery_folder_ids,
        total_count: usize_to_u64(res.total_count),
        held_places: res.held_places,
        intent_organization_ids: res.intent_organization_ids,
        intent_last_tries: res
            .intent_last_tries
            .into_iter()
            .map(|(id, failed)| (id, encode_failed_try_proto(failed)))
            .collect(),
        intent_leavers: res.intent_leavers,
        leavers_error,
    }
}

pub(crate) fn encode_pending_download_proto(
    item: PendingDownloadQueueItem,
) -> ProtoPendingDownloadItem {
    let variant = match item {
        PendingDownloadQueueItem::Content {
            local_id,
            document_id,
            object_kind,
            title,
            reason,
            last_error,
        } => pending_download_item::Item::Content(PendingContentDownloadItem {
            local_id,
            document_id,
            object_kind: match object_kind {
                PendingDownloadObjectKind::Document => {
                    ProtoPendingDownloadObjectKind::Document.into()
                }
                PendingDownloadObjectKind::Container => {
                    ProtoPendingDownloadObjectKind::Container.into()
                }
            },
            title,
            reason: match reason {
                PendingDownloadReason::Initial => ProtoPendingDownloadReason::Initial.into(),
                PendingDownloadReason::Continuation => {
                    ProtoPendingDownloadReason::Continuation.into()
                }
            },
            last_error,
        }),
        PendingDownloadQueueItem::Attachment {
            local_id,
            document_id,
            title,
            last_error,
            slot_id,
            file_name,
        } => pending_download_item::Item::Attachment(PendingAttachmentDownloadItem {
            local_id,
            document_id,
            title: Some(title),
            last_error,
            slot_id,
            file_name,
        }),
    };
    ProtoPendingDownloadItem {
        item: Some(variant),
    }
}

pub(crate) fn encode_completed_download_proto(
    item: &CompletedDownloadItem,
) -> ProtoCompletedDownloadItem {
    let variant = match item {
        CompletedDownloadItem::Document {
            local_id,
            document_id,
            title,
            container_id,
        } => completed_download_item::Item::Document(CompletedDocumentDownloadItem {
            local_id: local_id.clone(),
            document_id: document_id.clone(),
            title: title.clone(),
            container_id: container_id.clone(),
        }),
        CompletedDownloadItem::Container {
            local_id,
            document_id,
            title,
        } => completed_download_item::Item::Container(CompletedContainerDownloadItem {
            local_id: local_id.clone(),
            document_id: document_id.clone(),
            title: title.clone(),
        }),
        CompletedDownloadItem::Attachment {
            local_id,
            document_id,
            slot_id,
            file_name,
            title,
            container_id,
            storage_key,
            blob_id,
        } => completed_download_item::Item::Attachment(CompletedAttachmentDownloadItem {
            local_id: local_id.clone(),
            document_id: document_id.clone(),
            slot_id: slot_id.clone(),
            file_name: file_name.clone(),
            title: title.clone(),
            container_id: container_id.clone(),
            storage_key: storage_key.clone(),
            blob_id: blob_id.clone(),
        }),
    };
    ProtoCompletedDownloadItem {
        item: Some(variant),
    }
}

pub(crate) fn encode_search_documents_response(
    raw_items: Vec<SearchResultItemCore>,
    rich_docs: Vec<DocumentSummary>,
    total_count: usize,
    unhydrated_document_count: u64,
) -> SearchDocumentsResponse {
    let mut rich_iter = rich_docs.into_iter();
    let mut local_ids = Vec::new();
    let mut items = Vec::with_capacity(raw_items.len());
    for item in raw_items {
        match item {
            SearchResultItemCore::Document(p) => {
                local_ids.push(p.local_id);
                if let Some(doc) = rich_iter.next() {
                    items.push(SearchResultItem {
                        item: Some(search_result_item::Item::Document(doc)),
                    });
                }
            }
            SearchResultItemCore::Container(c) => {
                items.push(SearchResultItem {
                    item: Some(search_result_item::Item::Container(ContainerSearchItem {
                        id: c.id,
                        parent_id: c.parent_id,
                        organization_id: c.organization_id,
                        title: c.title,
                        icon: c.icon,
                        updated_at: c.updated_at,
                    })),
                });
            }
        }
    }
    SearchDocumentsResponse {
        local_ids,
        items,
        total_count: usize_to_u64(total_count),
        unhydrated_document_count,
    }
}
