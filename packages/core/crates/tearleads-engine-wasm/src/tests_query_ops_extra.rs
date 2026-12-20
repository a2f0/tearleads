//! Companion tests for calendar sources, contact identity candidates, pending
//! writes/sync notice dismissal, and blob thumbnail pagination.

use serde_json::json;

use crate::session_state::WasmEngineState;
use crate::test_host::NativeCallbackHost;
use crate::tests_query_ops::{call_ok, exec_sql, slice_rev};

#[test]
fn enriched_calendar_sources_and_contact_candidates() {
    let host = NativeCallbackHost::open_memory().unwrap();
    let mut state = WasmEngineState::new();
    let _ = call_ok(&host, &mut state, "migrateSchema", &json!({}));
    let _ = call_ok(
        &host,
        &mut state,
        "upsertContainer",
        &json!({ "id": "ctr-root", "organizationId": "org-1", "displayName": "Root" }),
    );
    let _ = call_ok(
        &host,
        &mut state,
        "saveDocument",
        &json!({
            "localId": "doc-cal-1", "documentId": "srv-cal-1", "containerId": "ctr-root",
            "organizationId": "org-1", "documentKind": "calendar",
            "fields": { "title": "Work Calendar", "color": "blue", "timeZone": "UTC" },
            "rows": [{ "id": "ev-1", "fields": { "title": "Design Review", "startDate": "2026-05-10", "endDate": "2026-05-10", "allDay": "true", "repeat": "weekly", "repeatInterval": "2", "notes": "Bring specs" } }],
            "runtimePeerSeed": "seed-1"
        }),
    );
    let cal = call_ok(
        &host,
        &mut state,
        "queryCalendar",
        &json!({ "startDate": "2026-05-01", "endDate": "2026-05-31", "organizationId": "org-1" }),
    );
    assert_eq!(cal["items"].as_array().unwrap().len(), 1);
    assert_eq!(cal["items"][0]["containerId"], "ctr-root");
    assert_eq!(cal["items"][0]["documentId"], "srv-cal-1");
    assert_eq!(cal["items"][0]["canWrite"], true);
    assert_eq!(cal["items"][0]["notes"], "Bring specs");
    assert_eq!(cal["items"][0]["repeatRule"], "FREQ=WEEKLY;INTERVAL=2");
    assert_eq!(cal["sources"].as_array().unwrap().len(), 1);

    let sources = call_ok(
        &host,
        &mut state,
        "listCalendarSources",
        &json!({ "organizationId": "org-1" }),
    );
    assert_eq!(sources["sources"][0]["localId"], "doc-cal-1");
    assert_eq!(sources["sources"][0]["color"], "blue");

    let _ = call_ok(
        &host,
        &mut state,
        "saveDocument",
        &json!({
            "localId": "doc-contact-1", "containerId": "ctr-root", "organizationId": "org-1",
            "documentKind": "contact",
            "fields": { "firstName": "Alice", "lastName": "Smith", "nickname": "ali", "userId": "user-alice-1" },
            "runtimePeerSeed": "seed-1"
        }),
    );
    let candidates = call_ok(
        &host,
        &mut state,
        "listContactIdentityCandidates",
        &json!({ "userId": "user-alice-1" }),
    );
    assert_eq!(candidates["candidates"].as_array().unwrap().len(), 1);
    assert_eq!(candidates["candidates"][0]["localId"], "doc-contact-1");
}

#[test]
fn pending_writes_dismiss_notice_and_blob_thumbnails() {
    let host = NativeCallbackHost::open_memory().unwrap();
    let mut state = WasmEngineState::new();
    let _ = call_ok(&host, &mut state, "migrateSchema", &json!({}));
    let _ = call_ok(
        &host,
        &mut state,
        "saveDocument",
        &json!({ "localId": "doc-orphan", "documentKind": "note", "text": "orphan body", "runtimePeerSeed": "seed-1" }),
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

    let pending = call_ok(&host, &mut state, "listPendingWrites", &json!({}));
    assert_eq!(pending["orphanedDocumentCount"], 1);
    assert_eq!(pending["orphanedDocumentIds"], json!(["doc-orphan"]));
    assert_eq!(pending["queuedUpdates"].as_array().unwrap().len(), 1);
    assert_eq!(pending["pendingAttachments"].as_array().unwrap().len(), 3);

    let sq = call_ok(
        &host,
        &mut state,
        "getSliceSnapshot",
        &json!({ "slice": "sync-queues" }),
    );
    assert_eq!(sq["state"]["orphanedDocumentCount"], 1);

    let sq_rev_before = slice_rev(&host, &mut state, "sync-queues");
    let d1 = call_ok(
        &host,
        &mut state,
        "dismissLocalSyncNotice",
        &json!({ "id": "notice-1" }),
    );
    assert_eq!(d1["dismissed"], true);
    let sq_rev_after = slice_rev(&host, &mut state, "sync-queues");
    assert!(sq_rev_after > sq_rev_before);
    let d2 = call_ok(
        &host,
        &mut state,
        "dismissLocalSyncNotice",
        &json!({ "id": "notice-1" }),
    );
    assert_eq!(d2["dismissed"], false);
    assert_eq!(slice_rev(&host, &mut state, "sync-queues"), sq_rev_after);
}

#[test]
fn blob_thumbnails_crud_and_needing_pagination() {
    let host = NativeCallbackHost::open_memory().unwrap();
    let mut state = WasmEngineState::new();
    let _ = call_ok(&host, &mut state, "migrateSchema", &json!({}));
    exec_sql(
        &host,
        r#"INSERT INTO "document_pending_attachments" (local_id, slot_id, storage_key, name, mime_type, byte_length, content_sha256, created_at, requeued)
           VALUES ('doc-t', 'slot-1', 'blob-img-a', 'photo.png', 'image/png', 512, 'aa', '2026-04-01T00:00:00.000Z', 0),
                  ('doc-t', 'slot-2', 'blob-pdf-b', 'spec.pdf', 'application/pdf', 900, 'bb', '2026-04-01T00:00:01.000Z', 0),
                  ('doc-t', 'slot-3', 'blob-txt-c', 'readme.txt', 'text/plain', 50, 'cc', '2026-04-01T00:00:02.000Z', 0)"#,
        Vec::new(),
    );

    let need1 = call_ok(
        &host,
        &mut state,
        "listBlobsNeedingThumbnails",
        &json!({ "limit": 1 }),
    );
    assert_eq!(need1["totalCount"], 2);
    assert_eq!(need1["candidates"][0]["storageKey"], "blob-img-a");
    let need2 = call_ok(
        &host,
        &mut state,
        "listBlobsNeedingThumbnails",
        &json!({ "after": "blob-img-a", "limit": 5 }),
    );
    assert_eq!(need2["candidates"][0]["storageKey"], "blob-pdf-b");

    let rec = call_ok(
        &host,
        &mut state,
        "recordBlobThumbnail",
        &json!({ "storageKey": "blob-img-a", "status": "ready", "mimeType": "image/webp" }),
    );
    assert_eq!(rec["status"], "ready");
    assert_eq!(
        call_ok(
            &host,
            &mut state,
            "getBlobThumbnail",
            &json!({ "storageKey": "blob-img-a" })
        )["thumbnail"]["mimeType"],
        "image/webp"
    );
    assert_eq!(
        call_ok(&host, &mut state, "listBlobsNeedingThumbnails", &json!({}))["totalCount"],
        1
    );
    assert_eq!(
        call_ok(
            &host,
            &mut state,
            "deleteBlobThumbnail",
            &json!({ "storageKey": "blob-img-a" })
        )["deleted"],
        true
    );
    assert!(
        call_ok(
            &host,
            &mut state,
            "getBlobThumbnail",
            &json!({ "storageKey": "blob-img-a" })
        )["thumbnail"]
            .is_null()
    );
}

#[test]
fn folder_scoped_container_search_excludes_scoped_folder_itself() {
    let host = NativeCallbackHost::open_memory().unwrap();
    let mut state = WasmEngineState::new();
    let _ = call_ok(&host, &mut state, "migrateSchema", &json!({}));
    for (id, parent_id, name) in [
        ("f-root", None, "Home"),
        ("f-child", Some("f-root"), "Home Child"),
        ("f-grand", Some("f-child"), "Home Grandchild"),
    ] {
        let _ = call_ok(
            &host,
            &mut state,
            "upsertContainer",
            &json!({
                "id": id,
                "parentId": parent_id,
                "organizationId": "org-a",
                "displayName": name
            }),
        );
    }
    let mut query_ids = |include_subfolders: bool| -> Vec<String> {
        let res = call_ok(
            &host,
            &mut state,
            "searchDocuments",
            &json!({
                "query": "Home",
                "itemKinds": ["container"],
                "scope": {
                    "kind": "folder",
                    "containerId": "f-root",
                    "includeSubfolders": include_subfolders
                }
            }),
        );
        let mut ids: Vec<String> = res["items"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|v| v["id"].as_str().map(str::to_owned))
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
    let host = NativeCallbackHost::open_memory().unwrap();
    let mut state = WasmEngineState::new();
    let _ = call_ok(&host, &mut state, "migrateSchema", &json!({}));
    let folder = json!({
        "id": "f-root", "organizationId": "org-a", "displayName": "Home",
        "serverCreatedAt": "2026-04-07T00:00:00.000Z",
    });
    let _ = call_ok(&host, &mut state, "upsertContainer", &folder);
    let note = json!({
        "localId": "note-1", "documentId": "srv-1", "containerId": "f-root",
        "organizationId": "org-a", "documentKind": "note", "title": "Home note",
        "text": "Home note", "runtimePeerSeed": "seed-1",
    });
    let _ = call_ok(&host, &mut state, "saveDocument", &note);
    let child = json!({
        "id": "f-child", "organizationId": "org-a", "parentId": "f-root",
        "displayName": "Home child", "serverCreatedAt": "2026-04-07T00:00:00.000Z",
    });
    let _ = call_ok(&host, &mut state, "upsertContainer", &child);
    let scope = json!({ "kind": "folder", "containerId": "f-root", "includeSubfolders": false });
    let mut found = || {
        [
            (
                "searchDocuments",
                json!({ "query": "Home", "itemKinds": ["document"], "scope": scope }),
                "items",
            ),
            ("searchDocuments", json!({ "query": "Home" }), "items"),
            (
                "searchContainers",
                json!({ "query": "Home" }),
                "containerIds",
            ),
            (
                "listChildContainers",
                json!({ "parentId": "f-root" }),
                "containers",
            ),
        ]
        .map(|(command, params, list)| {
            let found = call_ok(&host, &mut state, command, &params);
            found[list].as_array().unwrap().len()
        })
    };
    assert_eq!(found(), [1, 1, 2, 1]);
    let mut refused = WasmEngineState::new();
    let incident = json!({
        "code": "signer_mismatch", "operation": "organization.founder",
        "objectKind": "container", "objectId": "f-root", "organizationId": "org-a",
    });
    let _ = call_ok(&host, &mut refused, "recordSecurityIncident", &incident);
    assert_eq!(found(), [0; 4]);
}
