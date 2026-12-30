#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::ports::{PortError, SqlQuery, SqlQueryResult};
use tearleads_proto::engine::v1 as pb;
use tearleads_proto::v1::ErrorCode;

use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::session_state::WasmEngineState;
use crate::test_host::{
    NativeCallbackHost, assert_proto_cmd_err_tag, call_proto, call_proto_err, get_container_proto,
    nullable_fields, save_doc_proto_req, save_document_proto, search_documents_proto,
    set_container_primary_doc_proto, setup_migrated_host, upsert_container_proto,
    upsert_container_req_proto,
};

/// Wrapper host that fails SQL queries matching `fail_substring` to prove
/// summary/query paths propagate storage errors instead of swallowing them.
struct FailingSqlHost {
    inner: NativeCallbackHost,
    fail_substring: &'static str,
}

impl EngineHostCallbacks for FailingSqlHost {
    fn now_ms(&self) -> u64 {
        self.inner.now_ms()
    }
    fn fill_random(&self, dst: &mut [u8]) -> Result<(), PortError> {
        self.inner.fill_random(dst)
    }
    fn exec_sql_direct(&self, query: &SqlQuery) -> Result<SqlQueryResult, PortError> {
        if query.sql.contains(self.fail_substring) {
            return Err(PortError::Io("injected storage failure".to_owned()));
        }
        self.inner.exec_sql_direct(query)
    }
    fn read_blob_direct(
        &self,
        storage_key: &str,
    ) -> Result<Option<Vec<u8>>, tearleads_engine::blobs::BlobError> {
        self.inner.read_blob_direct(storage_key)
    }
    fn write_blob_direct(
        &self,
        storage_key: &str,
        bytes: &[u8],
    ) -> Result<(), tearleads_engine::blobs::BlobError> {
        self.inner.write_blob_direct(storage_key, bytes)
    }
    fn delete_blob_direct(
        &self,
        storage_key: &str,
    ) -> Result<(), tearleads_engine::blobs::BlobError> {
        self.inner.delete_blob_direct(storage_key)
    }
}

fn bootstrap_req(
    container_id: Option<&str>,
    organization_id: Option<&str>,
    runtime_peer_seed: Option<&str>,
) -> pb::BootstrapLocalRootContainerRequest {
    let mut req = pb::BootstrapLocalRootContainerRequest::default();
    req.container_id = container_id.map(str::to_owned);
    req.organization_id = organization_id.map(str::to_owned);
    req.runtime_peer_seed = runtime_peer_seed.map(str::to_owned);
    req
}

fn bootstrap_root(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    container_id: Option<&str>,
    organization_id: Option<&str>,
    runtime_peer_seed: Option<&str>,
) -> pb::BootstrapLocalRootContainerResponse {
    call_proto(
        host,
        state,
        "tearleads.engine.v1.EngineContainerService/BootstrapLocalRootContainer",
        &bootstrap_req(container_id, organization_id, runtime_peer_seed),
    )
    .unwrap()
}

#[test]
fn bootstrap_local_root_honors_org_and_explicit_id_and_refuses_conflicts() {
    let (host, mut state) = setup_migrated_host();

    // Seed a synced org root + child + system-slot container.
    for req in [
        pb::UpsertContainerRequest {
            id: "ctr-org-1".to_owned(),
            organization_id: "org-1".to_owned(),
            display_name: Some("Org 1 Root".to_owned()),
            server_created_at: Some("2026-04-01T00:00:00.000Z".to_owned()),
            ..Default::default()
        },
        pb::UpsertContainerRequest {
            id: "ctr-child".to_owned(),
            parent_id: Some("ctr-org-1".to_owned()),
            organization_id: "org-1".to_owned(),
            display_name: Some("Child".to_owned()),
            ..Default::default()
        },
        pb::UpsertContainerRequest {
            id: "ctr-trash".to_owned(),
            organization_id: "org-1".to_owned(),
            display_name: Some("Trash".to_owned()),
            system_slot: Some("trash".to_owned()),
            ..Default::default()
        },
    ] {
        upsert_container_req_proto(&host, &mut state, &req);
    }

    // 1) Unscoped bootstrap MUST NOT steal org-1's synced root; it creates a local-only root.
    let local = bootstrap_root(&host, &mut state, None, None, None);
    assert!(local.created);
    assert_ne!(local.container_id, "ctr-org-1");

    // 2) Scoped bootstrap for org-1 matches existing org-1 root idempotently.
    let org1 = bootstrap_root(&host, &mut state, None, Some("org-1"), None);
    assert!(!org1.created);
    assert_eq!(org1.container_id, "ctr-org-1");

    // 3) Scoped bootstrap for org-2 creates a new org-2 root.
    let org2 = bootstrap_root(&host, &mut state, Some("ctr-org-2"), Some("org-2"), None);
    assert!(org2.created);
    assert_eq!(org2.container_id, "ctr-org-2");

    // 4) Conflicting organizationId, non-root, and system-slot containerId targets are refused.
    let boot_method = "tearleads.engine.v1.EngineContainerService/BootstrapLocalRootContainer";
    for (cid, oid) in [
        (Some("ctr-org-1"), Some("org-2")),
        (Some("ctr-child"), None),
        (Some("ctr-trash"), None),
    ] {
        assert_proto_cmd_err_tag(
            &host,
            &mut state,
            boot_method,
            &bootstrap_req(cid, oid, None),
            ErrorCode::InvalidArgument,
            "invalid_params",
        );
    }
}

#[test]
fn encode_container_summaries_caches_primary_doc_and_propagates_storage_errors() {
    let (inner, mut state) = setup_migrated_host();
    upsert_container_proto(&inner, &mut state, "ctr-1", "org-1", Some("Root"));
    for (lid, did) in [("doc-1", "srv-doc-1"), ("doc-2", "srv-doc-2")] {
        let mut req = save_doc_proto_req(
            lid,
            "seed-1",
            Some("ctr-1"),
            Some("org-1"),
            Some("note"),
            Some(lid),
        );
        req.document_id = Some(did.to_owned());
        let _ = save_document_proto(&inner, &mut state, &req);
    }
    let _ =
        set_container_primary_doc_proto(&inner, &mut state, "ctr-1", Some("srv-doc-1"), "seed-1");

    // Repeated reads hit primary-doc cache, then reflect updates immediately.
    assert_eq!(
        get_container_proto(&inner, &mut state, "ctr-1")
            .unwrap()
            .primary_document_id
            .as_deref(),
        Some("srv-doc-1")
    );
    let list_method = "tearleads.engine.v1.EngineContainerService/ListContainers";
    let listed: pb::ListContainersResponse = call_proto(
        &inner,
        &mut state,
        list_method,
        &pb::ListContainersRequest {
            organization_id: None,
        },
    )
    .unwrap();
    assert_eq!(
        listed.containers[0].primary_document_id.as_deref(),
        Some("srv-doc-1")
    );

    let _ =
        set_container_primary_doc_proto(&inner, &mut state, "ctr-1", Some("srv-doc-2"), "seed-1");
    assert_eq!(
        get_container_proto(&inner, &mut state, "ctr-1")
            .unwrap()
            .primary_document_id
            .as_deref(),
        Some("srv-doc-2")
    );

    // Injected SQL error on local_intents MUST fail closed instead of reporting "synced".
    let failing = FailingSqlHost {
        inner,
        fail_substring: "local_intents",
    };
    assert_proto_cmd_err_tag(
        &failing,
        &mut state,
        list_method,
        &pb::ListContainersRequest {
            organization_id: None,
        },
        ErrorCode::Internal,
        "repo_error",
    );
}

#[test]
fn scope_filter_rejects_malformed_scope_fields_and_hides_slot_descendants() {
    let (host, mut state) = setup_migrated_host();
    upsert_container_proto(&host, &mut state, "ctr-vis", "org-1", Some("Visible"));
    for req in [
        pb::UpsertContainerRequest {
            id: "ctr-slot".to_owned(),
            organization_id: "org-1".to_owned(),
            display_name: Some("Hidden Slot".to_owned()),
            system_slot: Some("sys_v1_hidden".to_owned()),
            ..Default::default()
        },
        pb::UpsertContainerRequest {
            id: "ctr-slot-child".to_owned(),
            parent_id: Some("ctr-slot".to_owned()),
            organization_id: "org-1".to_owned(),
            display_name: Some("Hidden Nested".to_owned()),
            ..Default::default()
        },
    ] {
        upsert_container_req_proto(&host, &mut state, &req);
    }
    for (lid, cid, text) in [
        ("doc-vis", "ctr-vis", "Beacon visible"),
        ("doc-hidden-child", "ctr-slot-child", "Beacon nested hidden"),
    ] {
        let _ = save_document_proto(
            &host,
            &mut state,
            &save_doc_proto_req(
                lid,
                "s1",
                Some(cid),
                Some("org-1"),
                Some("note"),
                Some(text),
            ),
        );
    }

    // Malformed scope fields MUST fail with InvalidArgument rather than silently falling back.
    let search_method = "tearleads.engine.v1.EngineQueryService/SearchDocuments";
    for (scope, needle) in [
        (
            pb::QueryScopeFilter {
                container_id: Some(String::new()),
                ..Default::default()
            },
            "'containerId'",
        ),
        (
            pb::QueryScopeFilter {
                trash_container_ids: Some(pb::StringListFilter {
                    values: vec![String::new()],
                }),
                ..Default::default()
            },
            "'trashContainerIds'",
        ),
        (
            pb::QueryScopeFilter {
                kind: 99,
                ..Default::default()
            },
            "unsupported query scope kind",
        ),
    ] {
        let mut req = pb::SearchDocumentsRequest::default();
        req.query = "Beacon".to_owned();
        req.scope = Some(scope);
        let err = call_proto_err(&host, &mut state, search_method, &req);
        assert_eq!(err.code, i32::from(ErrorCode::InvalidArgument));
        assert!(
            err.message.contains(needle),
            "unexpected error: {}",
            err.message
        );
    }

    // Descendants of a hidden system_slot container MUST also be excluded.
    let mut scoped_req = pb::SearchDocumentsRequest::default();
    scoped_req.query = "Beacon".to_owned();
    scoped_req.scope = Some(pb::QueryScopeFilter {
        visible_system_slots: Some(pb::StringListFilter {
            values: vec!["sys_v1_allowed".to_owned()],
        }),
        ..Default::default()
    });
    let scoped = search_documents_proto(&host, &mut state, &scoped_req);
    assert_eq!(scoped.local_ids, vec!["doc-vis"]);
    assert_eq!(scoped.total_count, 1);
}

#[test]
fn list_pending_writes_total_count_reflects_uncapped_counts_under_small_limit() {
    let (host, mut state) = setup_migrated_host();
    upsert_container_proto(&host, &mut state, "ctr-1", "org-1", Some("Root"));
    for i in 1..=3 {
        let lid = format!("doc-{i}");
        let body = format!("Note {i}");
        let _ = save_document_proto(
            &host,
            &mut state,
            &save_doc_proto_req(
                &lid,
                "s1",
                Some("ctr-1"),
                Some("org-1"),
                Some("note"),
                Some(&body),
            ),
        );
    }
    let pending: pb::ListPendingWritesResponse = call_proto(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineQueryService/ListPendingWrites",
        &pb::ListPendingWritesRequest {
            limit: Some(1),
            with_leavers: false,
        },
    )
    .unwrap();
    assert_eq!(pending.items.len(), 1);
    assert_eq!(pending.total_count, 3);
}

#[test]
fn bootstrap_skips_metadata_doc_for_synced_root_and_derives_distinct_peer_ids() {
    let (host, mut state) = setup_migrated_host();

    // Existing synced root with server-assigned metadata_document_id and NO
    // local container-metadata row yet: bootstrap must NOT fabricate one.
    upsert_container_req_proto(
        &host,
        &mut state,
        &pb::UpsertContainerRequest {
            id: "synced-root".to_owned(),
            organization_id: "org-synced".to_owned(),
            metadata_document_id: Some("srv-meta-1".to_owned()),
            display_name: Some("Synced Root".to_owned()),
            ..Default::default()
        },
    );
    let res = bootstrap_root(
        &host,
        &mut state,
        Some("synced-root"),
        Some("org-synced"),
        None,
    );
    assert_eq!(res.container_id, "synced-root");
    assert!(!res.created);
    let mut storage = HostStoragePort::new(&host);
    assert!(
        tearleads_client::repos::documents::get_document(
            &mut storage,
            "container-metadata",
            "synced-root"
        )
        .unwrap()
        .is_none(),
        "must not synthesize local metadata doc for unhydrated synced root"
    );

    // Local-only root bootstrap derives a non-hardcoded Loro peer ID from runtimePeerSeed.
    let r1 = bootstrap_root(
        &host,
        &mut state,
        Some("local-r1"),
        None,
        Some("seed-device-a"),
    );
    assert!(r1.created);
    let r2 = bootstrap_root(
        &host,
        &mut state,
        Some("local-r2"),
        None,
        Some("seed-device-b"),
    );
    assert!(r2.created);
    let d1 = tearleads_client::repos::documents::get_document(
        &mut storage,
        "container-metadata",
        "local-r1",
    )
    .unwrap()
    .unwrap();
    let d2 = tearleads_client::repos::documents::get_document(
        &mut storage,
        "container-metadata",
        "local-r2",
    )
    .unwrap()
    .unwrap();
    assert_ne!(d1.snapshot_end_version, d2.snapshot_end_version);
}

#[test]
fn alias_like_escapes_wildcards_and_scope_validates_folder_and_org() {
    let (host, mut state) = setup_migrated_host();
    upsert_container_proto(&host, &mut state, "org-a-root", "org-a", Some("A"));
    for (lid, name, uid) in [
        ("c-pct", "100% Real", "u-pct"),
        ("c-num", "1000 Real", "u-num"),
    ] {
        let mut req = save_doc_proto_req(
            lid,
            "s1",
            Some("org-a-root"),
            Some("org-a"),
            Some("contact"),
            None,
        );
        req.fields = nullable_fields(&[("firstName", name), ("nickname", name), ("userId", uid)]);
        let _ = save_document_proto(&host, &mut state, &req);
    }
    let alias_hit: pb::ListContactIdentityCandidatesResponse = call_proto(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineQueryService/ListContactIdentityCandidates",
        &pb::ListContactIdentityCandidatesRequest {
            alias: Some("100%".to_owned()),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(alias_hit.candidates.len(), 1);
    assert_eq!(alias_hit.candidates[0].local_id, "c-pct");

    // scope.kind == "folder" without containerId must be refused.
    let mut bad_folder = pb::SearchDocumentsRequest::default();
    bad_folder.allow_empty_query = true;
    bad_folder.scope = Some(pb::QueryScopeFilter {
        kind: pb::QueryScopeKind::Folder.into(),
        ..Default::default()
    });
    assert_proto_cmd_err_tag(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineQueryService/SearchDocuments",
        &bad_folder,
        ErrorCode::InvalidArgument,
        "invalid_params",
    );

    // containerId + mismatched organizationId must intersect (yielding 0), not ignore org.
    let mut mismatch_req = pb::SearchDocumentsRequest::default();
    mismatch_req.allow_empty_query = true;
    mismatch_req.item_kinds = Some(pb::SearchItemKindFilter {
        values: vec![pb::SearchItemKind::Document.into()],
    });
    mismatch_req.scope = Some(pb::QueryScopeFilter {
        kind: pb::QueryScopeKind::Folder.into(),
        container_id: Some("org-a-root".to_owned()),
        organization_id: Some("org-b".to_owned()),
        ..Default::default()
    });
    let mismatch = search_documents_proto(&host, &mut state, &mismatch_req);
    assert_eq!(mismatch.total_count, 0);
    assert_eq!(mismatch.local_ids.len(), 0);

    // Empty-query SQL paging + sort returns exact slice and accurate totalCount.
    let mut page_req = pb::SearchDocumentsRequest::default();
    page_req.allow_empty_query = true;
    page_req.item_kinds = Some(pb::SearchItemKindFilter {
        values: vec![pb::SearchItemKind::Document.into()],
    });
    page_req.document_kinds = Some(pb::StringListFilter {
        values: vec!["contact".to_owned()],
    });
    page_req.sort = Some(pb::SearchSortOption {
        key: pb::SearchSortKey::Name.into(),
        direction: pb::SearchSortDirection::Asc.into(),
    });
    page_req.offset = Some(1);
    page_req.limit = Some(1);
    page_req.scope = Some(pb::QueryScopeFilter {
        kind: pb::QueryScopeKind::Folder.into(),
        container_id: Some("org-a-root".to_owned()),
        organization_id: Some("org-a".to_owned()),
        ..Default::default()
    });
    let page = search_documents_proto(&host, &mut state, &page_req);
    assert_eq!(page.total_count, 2);
    assert_eq!(page.local_ids.len(), 1);
}
