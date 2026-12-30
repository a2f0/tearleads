//! Companion tests for calendar sources, contact identity candidates, pending
//! writes/sync notice dismissal, and blob thumbnail pagination.

use std::collections::HashMap;

use tearleads_proto::engine::v1 as pb;

use crate::queries::tests_query_ops::exec_sql;
use crate::session_state::WasmEngineState;
use crate::test_host::{
    call_proto, get_blob_thumbnail_proto, nullable_fields, record_blob_thumbnail_proto,
    save_doc_proto_req, save_document_proto, search_documents_proto, setup_migrated_host,
    slice_rev, upsert_container_proto, upsert_container_req_proto,
};

#[test]
fn enriched_calendar_sources_and_contact_candidates() {
    let (host, mut state) = setup_migrated_host();
    upsert_container_proto(&host, &mut state, "ctr-root", "org-1", Some("Root"));
    let mut cal_doc = save_doc_proto_req(
        "doc-cal-1",
        "seed-1",
        Some("ctr-root"),
        Some("org-1"),
        Some("calendar"),
        None,
    );
    cal_doc.document_id = Some("srv-cal-1".to_owned());
    cal_doc.fields = nullable_fields(&[
        ("title", "Work Calendar"),
        ("color", "blue"),
        ("timeZone", "UTC"),
    ]);
    cal_doc.rows = vec![pb::DocumentRowInput {
        id: "ev-1".to_owned(),
        fields: HashMap::from([
            ("title".to_owned(), "Design Review".to_owned()),
            ("startDate".to_owned(), "2026-05-10".to_owned()),
            ("endDate".to_owned(), "2026-05-10".to_owned()),
            ("allDay".to_owned(), "true".to_owned()),
            ("repeat".to_owned(), "weekly".to_owned()),
            ("repeatInterval".to_owned(), "2".to_owned()),
            ("notes".to_owned(), "Bring specs".to_owned()),
        ]),
    }];
    let _ = save_document_proto(&host, &mut state, &cal_doc);

    let org_scope = Some(pb::QueryScopeFilter {
        organization_id: Some("org-1".to_owned()),
        ..Default::default()
    });
    let cal: pb::QueryCalendarResponse = call_proto(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineQueryService/QueryCalendar",
        &pb::QueryCalendarRequest {
            start_date: "2026-05-01".to_owned(),
            end_date: "2026-05-31".to_owned(),
            scope: org_scope.clone(),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(cal.items.len(), 1);
    assert_eq!(cal.items[0].container_id.as_deref(), Some("ctr-root"));
    assert_eq!(cal.items[0].document_id.as_deref(), Some("srv-cal-1"));
    assert!(cal.items[0].can_write);
    assert_eq!(cal.items[0].notes, "Bring specs");
    assert_eq!(
        cal.items[0].repeat_rule.as_deref(),
        Some("FREQ=WEEKLY;INTERVAL=2")
    );
    assert_eq!(cal.sources.len(), 1);

    let sources: pb::ListCalendarSourcesResponse = call_proto(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineQueryService/ListCalendarSources",
        &pb::ListCalendarSourcesRequest {
            document_kinds: None,
            scope: org_scope,
        },
    )
    .unwrap();
    assert_eq!(sources.sources[0].local_id, "doc-cal-1");
    assert_eq!(sources.sources[0].color.as_deref(), Some("blue"));

    let mut contact = save_doc_proto_req(
        "doc-contact-1",
        "seed-1",
        Some("ctr-root"),
        Some("org-1"),
        Some("contact"),
        None,
    );
    contact.fields = nullable_fields(&[
        ("firstName", "Alice"),
        ("lastName", "Smith"),
        ("nickname", "ali"),
        ("userId", "user-alice-1"),
    ]);
    let _ = save_document_proto(&host, &mut state, &contact);
    let candidates: pb::ListContactIdentityCandidatesResponse = call_proto(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineQueryService/ListContactIdentityCandidates",
        &pb::ListContactIdentityCandidatesRequest {
            user_id: Some("user-alice-1".to_owned()),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(candidates.candidates.len(), 1);
    assert_eq!(candidates.candidates[0].local_id, "doc-contact-1");
}

#[test]
fn pending_writes_dismiss_notice_and_blob_thumbnails() {
    let (host, mut state) = setup_migrated_host();
    let _ = save_document_proto(
        &host,
        &mut state,
        &save_doc_proto_req(
            "doc-orphan",
            "seed-1",
            None,
            None,
            Some("note"),
            Some("orphan body"),
        ),
    );
    exec_sql(
        &host,
        r#"INSERT INTO "local_sync_notices" (id, kind, organization_id, object_id, refusal_code, message, created_at)
           VALUES ('notice-1', 'sync_refusal', 'org-1', 'doc-orphan', 'quota', 'Over quota', '2026-04-01T00:00:00.000Z')"#,
        Vec::new(),
    );
    exec_sql(
        &host,
        r#"INSERT INTO "document_pending_attachments" (local_id, slot_id, storage_key, name, mime_type, byte_length, content_sha256, created_at, requeued)
           VALUES ('doc-orphan', 'slot-1', 'blob-img-a', 'photo.png', 'image/png', 512, 'aa', '2026-04-01T00:00:00.000Z', 0),
                  ('doc-orphan', 'slot-2', 'blob-pdf-b', 'spec.pdf', 'application/pdf', 900, 'bb', '2026-04-01T00:00:01.000Z', 0),
                  ('doc-orphan', 'slot-3', 'blob-txt-c', 'readme.txt', 'text/plain', 50, 'cc', '2026-04-01T00:00:02.000Z', 0)"#,
        Vec::new(),
    );

    let pending: pb::ListPendingWritesResponse = call_proto(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineQueryService/ListPendingWrites",
        &pb::ListPendingWritesRequest::default(),
    )
    .unwrap();
    assert_eq!(pending.orphaned_document_count, 1);
    assert_eq!(pending.orphaned_document_ids, vec!["doc-orphan"]);
    assert_eq!(pending.items.len(), 1);
    let ops = &pending.items[0].operations;
    assert_eq!(
        ops.iter()
            .filter(|op| op.kind() == pb::PendingWriteOperationKind::Update)
            .map(|op| op.count)
            .sum::<u64>(),
        1
    );
    assert_eq!(
        ops.iter()
            .filter(|op| op.kind() == pb::PendingWriteOperationKind::Attachment)
            .map(|op| op.count)
            .sum::<u64>(),
        3
    );

    let sq: pb::GetSliceSnapshotResponse = call_proto(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineSliceService/GetSliceSnapshot",
        &pb::GetSliceSnapshotRequest {
            params: Some(pb::get_slice_snapshot_request::Params::SyncQueues(
                pb::SyncQueuesSliceParams::default(),
            )),
        },
    )
    .unwrap();
    let Some(pb::get_slice_snapshot_response::State::SyncQueues(sq_state)) = sq.state else {
        panic!("expected sync-queues slice state");
    };
    assert_eq!(sq_state.orphaned_document_count, 1);

    let sq_rev_before = slice_rev(&host, &mut state, "sync-queues");
    let dismiss_method = "tearleads.engine.v1.EngineQueryService/DismissLocalSyncNotice";
    let dismiss_req = pb::DismissLocalSyncNoticeRequest {
        id: "notice-1".to_owned(),
    };
    let d1: pb::DismissLocalSyncNoticeResponse =
        call_proto(&host, &mut state, dismiss_method, &dismiss_req).unwrap();
    assert!(d1.dismissed);
    let sq_rev_after = slice_rev(&host, &mut state, "sync-queues");
    assert!(sq_rev_after > sq_rev_before);
    let d2: pb::DismissLocalSyncNoticeResponse =
        call_proto(&host, &mut state, dismiss_method, &dismiss_req).unwrap();
    assert!(!d2.dismissed);
    assert_eq!(slice_rev(&host, &mut state, "sync-queues"), sq_rev_after);
}

#[test]
fn blob_thumbnails_crud_and_needing_pagination() {
    let (host, mut state) = setup_migrated_host();
    exec_sql(
        &host,
        r#"INSERT INTO "document_pending_attachments" (local_id, slot_id, storage_key, name, mime_type, byte_length, content_sha256, created_at, requeued)
           VALUES ('doc-t', 'slot-1', 'blob-img-a', 'photo.png', 'image/png', 512, 'aa', '2026-04-01T00:00:00.000Z', 0),
                  ('doc-t', 'slot-2', 'blob-pdf-b', 'spec.pdf', 'application/pdf', 900, 'bb', '2026-04-01T00:00:01.000Z', 0),
                  ('doc-t', 'slot-3', 'blob-txt-c', 'readme.txt', 'text/plain', 50, 'cc', '2026-04-01T00:00:02.000Z', 0)"#,
        Vec::new(),
    );

    let need_method = "tearleads.engine.v1.EngineThumbnailService/ListBlobsNeedingThumbnails";
    let need1: pb::ListBlobsNeedingThumbnailsResponse = call_proto(
        &host,
        &mut state,
        need_method,
        &pb::ListBlobsNeedingThumbnailsRequest {
            limit: Some(1),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(need1.total_count, 2);
    assert_eq!(need1.candidates[0].storage_key, "blob-img-a");
    assert_eq!(need1.candidates[0].byte_length, 512);
    let need2: pb::ListBlobsNeedingThumbnailsResponse = call_proto(
        &host,
        &mut state,
        need_method,
        &pb::ListBlobsNeedingThumbnailsRequest {
            after: Some("blob-img-a".to_owned()),
            limit: Some(5),
            renderer_version: None,
        },
    )
    .unwrap();
    assert_eq!(need2.candidates[0].storage_key, "blob-pdf-b");
    assert_eq!(need2.candidates[0].byte_length, 900);

    let rec = record_blob_thumbnail_proto(
        &host,
        &mut state,
        "blob-img-a",
        pb::BlobThumbnailStatus::Ready,
        Some("image/webp"),
        None,
    );
    assert_eq!(rec.status, i32::from(pb::BlobThumbnailStatus::Ready));
    assert_eq!(
        get_blob_thumbnail_proto(&host, &mut state, "blob-img-a")
            .unwrap()
            .mime_type
            .as_deref(),
        Some("image/webp")
    );
    let remaining: pb::ListBlobsNeedingThumbnailsResponse = call_proto(
        &host,
        &mut state,
        need_method,
        &pb::ListBlobsNeedingThumbnailsRequest::default(),
    )
    .unwrap();
    assert_eq!(remaining.total_count, 1);

    let deleted: pb::DeleteBlobThumbnailResponse = call_proto(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineThumbnailService/DeleteBlobThumbnail",
        &pb::DeleteBlobThumbnailRequest {
            storage_key: "blob-img-a".to_owned(),
        },
    )
    .unwrap();
    assert!(deleted.deleted);
    assert!(get_blob_thumbnail_proto(&host, &mut state, "blob-img-a").is_none());
}

#[test]
fn folder_scoped_container_search_excludes_scoped_folder_itself() {
    let (host, mut state) = setup_migrated_host();
    for (id, parent_id, name) in [
        ("f-root", None, "Home"),
        ("f-child", Some("f-root"), "Home Child"),
        ("f-grand", Some("f-child"), "Home Grandchild"),
    ] {
        upsert_container_req_proto(
            &host,
            &mut state,
            &pb::UpsertContainerRequest {
                id: id.to_owned(),
                parent_id: parent_id.map(str::to_owned),
                organization_id: "org-a".to_owned(),
                display_name: Some(name.to_owned()),
                ..Default::default()
            },
        );
    }
    let mut query_ids = |include_subfolders: bool| -> Vec<String> {
        let mut req = pb::SearchDocumentsRequest::default();
        req.query = "Home".to_owned();
        req.item_kinds = Some(pb::SearchItemKindFilter {
            values: vec![pb::SearchItemKind::Container.into()],
        });
        req.scope = Some(pb::QueryScopeFilter {
            kind: pb::QueryScopeKind::Folder.into(),
            container_id: Some("f-root".to_owned()),
            include_subfolders: Some(include_subfolders),
            ..Default::default()
        });
        let res = search_documents_proto(&host, &mut state, &req);
        let mut ids: Vec<String> = res
            .items
            .into_iter()
            .filter_map(|item| match item.item {
                Some(pb::search_result_item::Item::Container(c)) => Some(c.id.clone()),
                _ => None,
            })
            .collect();
        ids.sort_unstable();
        ids
    };
    assert_eq!(query_ids(false), vec!["f-child"]);
    assert_eq!(query_ids(true), vec!["f-child", "f-grand"]);
}

/// The page may have the folder open when it is refused.
#[test]
fn nothing_is_found_in_a_refused_root_folder() {
    let (host, mut state) = setup_migrated_host();
    for (id, parent_id, name) in [
        ("f-root", None, "Home"),
        ("f-child", Some("f-root"), "Home child"),
    ] {
        upsert_container_req_proto(
            &host,
            &mut state,
            &pb::UpsertContainerRequest {
                id: id.to_owned(),
                parent_id: parent_id.map(str::to_owned),
                organization_id: "org-a".to_owned(),
                display_name: Some(name.to_owned()),
                server_created_at: Some("2026-04-07T00:00:00.000Z".to_owned()),
                ..Default::default()
            },
        );
    }
    let mut note = save_doc_proto_req(
        "note-1",
        "seed-1",
        Some("f-root"),
        Some("org-a"),
        Some("note"),
        Some("Home note"),
    );
    note.document_id = Some("srv-1".to_owned());
    let _ = save_document_proto(&host, &mut state, &note);
    let mut scoped_req = pb::SearchDocumentsRequest::default();
    scoped_req.query = "Home".to_owned();
    scoped_req.item_kinds = Some(pb::SearchItemKindFilter {
        values: vec![pb::SearchItemKind::Document.into()],
    });
    scoped_req.scope = Some(pb::QueryScopeFilter {
        kind: pb::QueryScopeKind::Folder.into(),
        container_id: Some("f-root".to_owned()),
        include_subfolders: Some(false),
        ..Default::default()
    });
    let mut global_req = pb::SearchDocumentsRequest::default();
    global_req.query = "Home".to_owned();
    let mut found = || {
        let scoped = search_documents_proto(&host, &mut state, &scoped_req);
        let global = search_documents_proto(&host, &mut state, &global_req);
        let containers: pb::ListContainersResponse = call_proto(
            &host,
            &mut state,
            "tearleads.engine.v1.EngineContainerService/ListContainers",
            &pb::ListContainersRequest {
                organization_id: None,
            },
        )
        .unwrap();
        [
            scoped.items.len(),
            global.items.len(),
            containers.containers.len(),
        ]
    };
    assert_eq!(found(), [1, 1, 2]);

    let mut refused = WasmEngineState::new();
    let _: pb::RecordSecurityIncidentResponse = call_proto(
        &host,
        &mut refused,
        "tearleads.engine.v1.EngineOrgService/RecordSecurityIncident",
        &pb::RecordSecurityIncidentRequest {
            code: "signer_mismatch".to_owned(),
            operation: "organization.founder".to_owned(),
            object_kind: "container".to_owned(),
            object_id: Some("f-root".to_owned()),
            organization_id: Some("org-a".to_owned()),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(found(), [0; 3]);
}
