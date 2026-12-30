//! End-to-end Rust tests for stateful `EngineQueryService` Protobuf RPCs.

use std::collections::HashMap;

use tearleads_client::repos::intents::{LocalSyncNoticeRecord, record_local_sync_notice};
use tearleads_proto::engine::v1::{
    ClearDownloadHistoryRequest, ClearDownloadHistoryResponse, DismissLocalSyncNoticeRequest,
    DismissLocalSyncNoticeResponse, DocumentRowInput, ListAllDocumentsRequest,
    ListAllDocumentsResponse, ListAllDocumentsSort, ListCalendarSourcesRequest,
    ListCalendarSourcesResponse, ListContactIdentityCandidatesRequest,
    ListContactIdentityCandidatesResponse, ListContactsRequest, ListContactsResponse,
    ListDownloadHistoryRequest, ListDownloadHistoryResponse, ListPendingDownloadsRequest,
    ListPendingDownloadsResponse, ListPendingWritesRequest, ListPendingWritesResponse,
    LoadDocumentSummaryRequest, LoadDocumentSummaryResponse, NullableStringValue,
    QueryCalendarRequest, QueryCalendarResponse, QueryScopeFilter, QueryScopeKind,
    SaveDocumentRequest, SaveDocumentResponse, SearchDocumentsRequest, SearchDocumentsResponse,
    SearchItemKind, SearchItemKindFilter, SearchSortDirection, SearchSortKey, SearchSortOption,
    StringListFilter, SyncInitRequest, SyncInitResponse, completed_download_item,
    search_result_item,
};
use tearleads_proto::v1::ErrorCode;
use tearleads_viewmodels::slice::SliceId;

use crate::containers::tests_proto_containers::{TestRes, boot_root, create_child};
use crate::documents::tests_proto_documents::doc_rpc;
use crate::host_bridge::HostStoragePort;
use crate::sync::sync_download_history::CompletedDownloadItem;
use crate::tests_proto_dispatch::ProtoHarness;

#[path = "tests_proto_pending_writes.rs"]
mod pending_writes;

pub(crate) fn query_rpc(op: &str) -> String {
    format!("tearleads.engine.v1.EngineQueryService/{op}")
}

pub(crate) fn save_doc(
    h: &mut ProtoHarness,
    local_id: &str,
    container_id: &str,
    kind: &str,
    text: Option<&str>,
    fields: HashMap<String, NullableStringValue>,
    rows: Vec<DocumentRowInput>,
) -> TestRes<SaveDocumentResponse> {
    let mut req = SaveDocumentRequest::default();
    req.local_id = local_id.to_owned();
    req.container_id = Some(container_id.to_owned());
    req.organization_id = Some("org-q".to_owned());
    req.document_kind = Some(kind.to_owned());
    req.text = text.map(str::to_owned);
    req.fields = fields;
    req.rows = rows;
    req.runtime_peer_seed = "query-proto-seed".to_owned();
    h.call(&doc_rpc("SaveDocument"), &req)
}

fn seed_query_fixture() -> TestRes<(ProtoHarness, String, String)> {
    let mut h = ProtoHarness::open_migrated()?;
    let root = boot_root(&mut h, "root-q", "org-q")?.container_id;
    let sub = create_child(&mut h, &root, "org-q", "sub-q", "Sub Folder", true)?
        .container
        .ok_or("missing child container")?
        .id;
    let _ = save_doc(
        &mut h,
        "note-a",
        &root,
        "note",
        Some("Alpha Roadmap\nBody searchable"),
        HashMap::new(),
        Vec::new(),
    )?;
    let _ = save_doc(
        &mut h,
        "note-b",
        &sub,
        "note",
        Some("Beta Subnote\nBody searchable"),
        HashMap::new(),
        Vec::new(),
    )?;
    Ok((h, root, sub))
}

#[test]
fn query_service_documents_listing_and_summary() -> TestRes<()> {
    let (mut h, _, _) = seed_query_fixture()?;
    let all: ListAllDocumentsResponse = h.call(
        &query_rpc("ListAllDocuments"),
        &ListAllDocumentsRequest {
            container_id: None,
            document_kind: Some("note".to_owned()),
            organization_id: Some("org-q".to_owned()),
            require_hydrated: false,
            sort: ListAllDocumentsSort::TitleAsc.into(),
            offset: Some(0),
            limit: Some(10),
            shards: None,
        },
    )?;
    assert_eq!(all.total_count, 2);
    assert_eq!(all.documents[0].local_id, "note-a");
    assert_eq!(all.documents[1].local_id, "note-b");

    let summary: LoadDocumentSummaryResponse = h.call(
        &query_rpc("LoadDocumentSummary"),
        &LoadDocumentSummaryRequest {
            local_id: "note-a".to_owned(),
            require_hydrated: false,
        },
    )?;
    assert_eq!(
        summary.document.as_ref().map(|d| d.title.as_str()),
        Some("Alpha Roadmap")
    );
    let missing: LoadDocumentSummaryResponse = h.call(
        &query_rpc("LoadDocumentSummary"),
        &LoadDocumentSummaryRequest {
            local_id: "does-not-exist".to_owned(),
            require_hydrated: false,
        },
    )?;
    assert!(missing.document.is_none());

    h.expect_err(
        &query_rpc("ListAllDocuments"),
        &ListAllDocumentsRequest {
            container_id: None,
            document_kind: None,
            organization_id: None,
            require_hydrated: false,
            sort: 99,
            offset: None,
            limit: None,
            shards: None,
        },
        ErrorCode::InvalidArgument,
    )?;
    Ok(())
}

#[test]
fn query_service_search_scope_and_validation() -> TestRes<()> {
    let (mut h, root, sub) = seed_query_fixture()?;
    let search_res: SearchDocumentsResponse = h.call(
        &query_rpc("SearchDocuments"),
        &SearchDocumentsRequest {
            query: String::new(),
            limit: Some(20),
            offset: Some(0),
            allow_empty_query: true,
            document_kinds: None,
            item_kinds: None,
            sort: Some(SearchSortOption {
                key: SearchSortKey::Name.into(),
                direction: SearchSortDirection::Asc.into(),
            }),
            scope: Some(QueryScopeFilter {
                kind: QueryScopeKind::Folder.into(),
                container_id: Some(root),
                include_subfolders: Some(false),
                include_trash: false,
                trash_container_ids: None,
                organization_id: Some("org-q".to_owned()),
                visible_system_slots: None,
            }),
        },
    )?;
    assert!(!search_res.local_ids.contains(&"note-b".to_owned()));
    assert!(search_res.items.iter().any(|it| matches!(
        &it.item,
        Some(search_result_item::Item::Container(c)) if c.id == sub
    )));

    let empty_kind_search: SearchDocumentsResponse = h.call(
        &query_rpc("SearchDocuments"),
        &SearchDocumentsRequest {
            query: String::new(),
            limit: Some(10),
            offset: None,
            allow_empty_query: true,
            document_kinds: Some(StringListFilter { values: Vec::new() }),
            item_kinds: Some(SearchItemKindFilter {
                values: vec![SearchItemKind::Document.into()],
            }),
            sort: None,
            scope: None,
        },
    )?;
    assert_eq!(empty_kind_search.total_count, 0);

    h.expect_err(
        &query_rpc("SearchDocuments"),
        &SearchDocumentsRequest {
            query: "test".to_owned(),
            limit: None,
            offset: None,
            allow_empty_query: false,
            document_kinds: None,
            item_kinds: None,
            sort: None,
            scope: Some(QueryScopeFilter {
                kind: QueryScopeKind::Folder.into(),
                container_id: None,
                include_subfolders: None,
                include_trash: false,
                trash_container_ids: None,
                organization_id: None,
                visible_system_slots: None,
            }),
        },
        ErrorCode::InvalidArgument,
    )?;
    Ok(())
}

#[test]
fn query_service_calendar_and_sources() -> TestRes<()> {
    let mut h = ProtoHarness::open_migrated()?;
    let root = boot_root(&mut h, "root-cal", "org-q")?.container_id;
    let mut cal_fields = HashMap::new();
    cal_fields.insert(
        "name".to_owned(),
        NullableStringValue {
            value: Some("Team Calendar".to_owned()),
        },
    );
    cal_fields.insert(
        "color".to_owned(),
        NullableStringValue {
            value: Some("#336699".to_owned()),
        },
    );
    let mut row_fields = HashMap::new();
    row_fields.insert("title".to_owned(), "Launch Review".to_owned());
    row_fields.insert("startDate".to_owned(), "2026-07-10".to_owned());
    row_fields.insert("endDate".to_owned(), "2026-07-10".to_owned());
    row_fields.insert("allDay".to_owned(), "true".to_owned());
    let _ = save_doc(
        &mut h,
        "cal-1",
        &root,
        "calendar",
        None,
        cal_fields,
        vec![DocumentRowInput {
            id: "evt-1".to_owned(),
            fields: row_fields,
        }],
    )?;

    let cal: QueryCalendarResponse = h.call(
        &query_rpc("QueryCalendar"),
        &QueryCalendarRequest {
            start_date: "2026-07-01".to_owned(),
            end_date: "2026-07-31".to_owned(),
            document_kinds: None,
            categories: None,
            source_local_ids: None,
            excluded_source_local_ids: None,
            scope: Some(QueryScopeFilter {
                kind: QueryScopeKind::Global.into(),
                container_id: None,
                include_subfolders: None,
                include_trash: false,
                trash_container_ids: None,
                organization_id: Some("org-q".to_owned()),
                visible_system_slots: None,
            }),
        },
    )?;
    assert_eq!(cal.items.len(), 1);
    assert_eq!(cal.items[0].title, "Launch Review");
    assert_eq!(cal.sources.len(), 1);
    assert_eq!(cal.sources[0].local_id, "cal-1");

    let sources: ListCalendarSourcesResponse = h.call(
        &query_rpc("ListCalendarSources"),
        &ListCalendarSourcesRequest {
            document_kinds: None,
            scope: None,
        },
    )?;
    assert_eq!(sources.sources.len(), 1);
    Ok(())
}

#[test]
fn query_service_contacts_and_identity_candidates() -> TestRes<()> {
    let mut h = ProtoHarness::open_migrated()?;
    let root = boot_root(&mut h, "root-ct", "org-q")?.container_id;
    let mut contact_fields = HashMap::new();
    contact_fields.insert(
        "firstName".to_owned(),
        NullableStringValue {
            value: Some("Ada".to_owned()),
        },
    );
    contact_fields.insert(
        "lastName".to_owned(),
        NullableStringValue {
            value: Some("Lovelace".to_owned()),
        },
    );
    contact_fields.insert(
        "userId".to_owned(),
        NullableStringValue {
            value: Some("user-ada".to_owned()),
        },
    );
    let _ = save_doc(
        &mut h,
        "contact-1",
        &root,
        "contact",
        None,
        contact_fields,
        Vec::new(),
    )?;

    let contacts: ListContactsResponse = h.call(
        &query_rpc("ListContacts"),
        &ListContactsRequest {
            container_id: Some(root),
            limit: Some(50),
        },
    )?;
    assert_eq!(contacts.contacts.len(), 1);
    assert_eq!(contacts.contacts[0].first_name, "Ada");

    let by_alias: ListContactIdentityCandidatesResponse = h.call(
        &query_rpc("ListContactIdentityCandidates"),
        &ListContactIdentityCandidatesRequest {
            user_id: None,
            alias: Some("lovelace".to_owned()),
            document_id: None,
            local_ids: None,
            limit: Some(20),
        },
    )?;
    assert_eq!(by_alias.candidates.len(), 1);
    assert_eq!(by_alias.candidates[0].user_id.as_deref(), Some("user-ada"));

    let empty_lids: ListContactIdentityCandidatesResponse = h.call(
        &query_rpc("ListContactIdentityCandidates"),
        &ListContactIdentityCandidatesRequest {
            user_id: None,
            alias: None,
            document_id: None,
            local_ids: Some(StringListFilter { values: Vec::new() }),
            limit: Some(20),
        },
    )?;
    assert_eq!(empty_lids.candidates.len(), 0);
    Ok(())
}

#[test]
fn query_service_pending_writes_downloads_history_and_notice_dismissal() -> TestRes<()> {
    let mut h = ProtoHarness::open_migrated()?;
    let root = boot_root(&mut h, "root-pw", "org-pw")?.container_id;
    let _ = save_doc(
        &mut h,
        "doc-pw",
        &root,
        "note",
        Some("Queued Note"),
        HashMap::new(),
        Vec::new(),
    )?;

    let pending: ListPendingWritesResponse = h.call(
        &query_rpc("ListPendingWrites"),
        &ListPendingWritesRequest::default(),
    )?;
    assert!(pending.total_count >= 1);
    assert!(pending.items.iter().any(|u| u.local_id == "doc-pw"));

    let downloads: ListPendingDownloadsResponse = h.call(
        &query_rpc("ListPendingDownloads"),
        &ListPendingDownloadsRequest {},
    )?;
    assert_eq!(downloads.items.len(), 0);

    let _: SyncInitResponse = h.call(
        "tearleads.engine.v1.EngineSyncService/SyncInit",
        &SyncInitRequest {
            api_origin: "https://api.example.test".to_owned(),
            app_kind: None,
            user_id: "u-1".to_owned(),
            device_id: "d-1".to_owned(),
            transparency_trust_manifest_json: None,
            loro_lifetime: None,
        },
    )?;
    if let Some(sync) = h.state.sync.as_mut() {
        sync.download_history
            .record(CompletedDownloadItem::Document {
                local_id: "doc-pw".to_owned(),
                document_id: "srv-doc-1".to_owned(),
                title: Some("Queued Note".to_owned()),
                container_id: Some(root),
            });
    }
    let hist: ListDownloadHistoryResponse = h.call(
        &query_rpc("ListDownloadHistory"),
        &ListDownloadHistoryRequest {},
    )?;
    assert_eq!(hist.items.len(), 1);
    assert!(matches!(
        &hist.items[0].item,
        Some(completed_download_item::Item::Document(d)) if d.document_id == "srv-doc-1"
    ));

    let rev_before = h.state.slice_revision(SliceId::SyncQueues).0;
    let cleared: ClearDownloadHistoryResponse = h.call(
        &query_rpc("ClearDownloadHistory"),
        &ClearDownloadHistoryRequest {},
    )?;
    assert!(cleared.cleared);
    assert!(h.state.slice_revision(SliceId::SyncQueues).0 > rev_before);

    let cleared_again: ClearDownloadHistoryResponse = h.call(
        &query_rpc("ClearDownloadHistory"),
        &ClearDownloadHistoryRequest {},
    )?;
    assert!(!cleared_again.cleared);

    {
        let mut storage = HostStoragePort::new(&h.host);
        record_local_sync_notice(
            &mut storage,
            &LocalSyncNoticeRecord {
                id: "notice-1".to_owned(),
                kind: "refusal".to_owned(),
                organization_id: Some("org-pw".to_owned()),
                object_id: "doc-pw".to_owned(),
                refusal_code: "read_only".to_owned(),
                message: "Cannot write".to_owned(),
                created_at: "2026-07-01T00:00:00.000Z".to_owned(),
            },
        )?;
    }
    let notice_rev_before = h.state.slice_revision(SliceId::SystemMonitor).0;
    let dismissed: DismissLocalSyncNoticeResponse = h.call(
        &query_rpc("DismissLocalSyncNotice"),
        &DismissLocalSyncNoticeRequest {
            id: "notice-1".to_owned(),
        },
    )?;
    assert!(dismissed.dismissed);
    assert_eq!(dismissed.id, "notice-1");
    assert!(h.state.slice_revision(SliceId::SystemMonitor).0 > notice_rev_before);

    let dismissed_again: DismissLocalSyncNoticeResponse = h.call(
        &query_rpc("DismissLocalSyncNotice"),
        &DismissLocalSyncNoticeRequest {
            id: "notice-1".to_owned(),
        },
    )?;
    assert!(!dismissed_again.dismissed);
    Ok(())
}
