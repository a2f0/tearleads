#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::pqc::{ml_dsa87_keygen, ml_kem1024_keygen};
use tearleads_engine::sync::hex_lower;
use tearleads_proto::engine::v1 as pb;
use tearleads_proto::v1::ErrorCode;

use crate::queries::tests_proto_queries::query_rpc;
use crate::session_state::WasmEngineState;
use crate::test_host::{
    NativeCallbackHost, assert_proto_cmd_err_tag, call_proto, call_proto_ok, get_container_proto,
    nullable_fields, save_doc_proto_req, save_document_proto, search_documents_proto,
    set_container_primary_doc_proto, setup_migrated_host, slice_rev, upsert_container_proto,
    upsert_container_req_proto,
};

pub(crate) fn exec_sql(host: &NativeCallbackHost, sql: &str, bindings: Vec<SqlValue>) {
    host.db
        .borrow_mut()
        .exec(&SqlQuery {
            sql: sql.to_owned(),
            bindings,
        })
        .unwrap();
}

/// Calls a method of the query service.
pub(crate) fn query<Req: tearleads_proto::Message, Resp: tearleads_proto::Message + Default>(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    op: &str,
    request: &Req,
) -> Resp {
    call_proto_ok(host, state, &query_rpc(op), request)
}

/// The request to store a folder, which is a root if it has no parent.
pub(super) fn container_req(
    id: &str,
    parent_id: Option<&str>,
    organization_id: &str,
    display_name: &str,
) -> pb::UpsertContainerRequest {
    pb::UpsertContainerRequest {
        id: id.to_owned(),
        parent_id: parent_id.map(str::to_owned),
        organization_id: organization_id.to_owned(),
        display_name: Some(display_name.to_owned()),
        ..Default::default()
    }
}

/// The request to save a note of "org-1".
pub(super) fn note_req(
    local_id: &str,
    peer_seed: &str,
    container_id: &str,
    text: &str,
) -> pb::SaveDocumentRequest {
    save_doc_proto_req(
        local_id,
        peer_seed,
        Some(container_id),
        Some("org-1"),
        Some("note"),
        Some(text),
    )
}

/// What lies in a folder, in the organization if one is named.
pub(super) fn folder_scope(
    container_id: Option<&str>,
    organization_id: Option<&str>,
) -> pb::QueryScopeFilter {
    pb::QueryScopeFilter {
        kind: pb::QueryScopeKind::Folder.into(),
        container_id: container_id.map(str::to_owned),
        organization_id: organization_id.map(str::to_owned),
        ..Default::default()
    }
}

#[test]
fn bootstrap_local_root_and_characteristics() {
    let (host, mut state) = setup_migrated_host();
    let rev_before = slice_rev(&host, &mut state, "explorer");
    let mut boot_req = pb::BootstrapLocalRootContainerRequest::default();
    boot_req.container_id = Some("root-local".to_owned());
    boot_req.organization_id = Some("org-local".to_owned());
    let boot_method = "tearleads.engine.v1.EngineContainerService/BootstrapLocalRootContainer";
    let first: pb::BootstrapLocalRootContainerResponse =
        call_proto(&host, &mut state, boot_method, &boot_req).unwrap();
    assert_eq!(first.container_id, "root-local");
    assert!(first.created);
    let rev_after = slice_rev(&host, &mut state, "explorer");
    assert!(rev_after > rev_before);

    let second: pb::BootstrapLocalRootContainerResponse =
        call_proto(&host, &mut state, boot_method, &boot_req).unwrap();
    assert!(!second.created);
    assert_eq!(slice_rev(&host, &mut state, "explorer"), rev_after);

    let chars: pb::GetDatabaseCharacteristicsResponse = call_proto(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineSystemService/GetDatabaseCharacteristics",
        &pb::GetDatabaseCharacteristicsRequest {},
    )
    .unwrap();
    assert!(chars.table_count > 10);
    assert!(chars.total_row_count >= 2);
    for table in &chars.tables {
        let name = table.name.as_str();
        assert!(
            !name.starts_with("sqlite_"),
            "internal table leaked: {name}"
        );
        for suffix in [
            "_fts",
            "_fts_data",
            "_fts_idx",
            "_fts_content",
            "_fts_docsize",
            "_fts_config",
        ] {
            assert!(!name.ends_with(suffix), "FTS table leaked: {name}");
        }
    }
}

#[test]
fn identity_account_binding_refuses_forward_and_reverse_equivocation() {
    let (host, mut state) = setup_migrated_host();
    let (pk1, _) = ml_dsa87_keygen(&[0x11_u8; 32]).unwrap();
    let (kem1, _) = ml_kem1024_keygen(&[0x12_u8; 64]).unwrap();
    let (pk2, _) = ml_dsa87_keygen(&[0x21_u8; 32]).unwrap();
    let (kem2, _) = ml_kem1024_keygen(&[0x22_u8; 64]).unwrap();
    let fp1 = hex_lower(&sha256_bytes(&pk1));

    let get_bound_method = "tearleads.engine.v1.EngineOrgService/GetBoundUserId";
    let bound_req = pb::GetBoundUserIdRequest {
        identity_trust_domain: "https://api.example".to_owned(),
        signing_key_fingerprint: fp1.clone(),
    };
    let none_bound: pb::GetBoundUserIdResponse =
        call_proto(&host, &mut state, get_bound_method, &bound_req).unwrap();
    assert!(none_bound.user_id.is_none());

    let set_binding_method = "tearleads.engine.v1.EngineOrgService/SetIdentityAccountBinding";
    let binding = |user_id: &str,
                   (signing, encapsulation): (&Vec<u8>, &Vec<u8>),
                   provenance: pb::IdentityPinProvenance| {
        pb::SetIdentityAccountBindingRequest {
            identity_trust_domain: "https://api.example".to_owned(),
            user_id: user_id.to_owned(),
            signing_public_key: signing.to_owned(),
            encapsulation_public_key: encapsulation.to_owned(),
            provenance: provenance.into(),
            first_seen_at: None,
        }
    };
    let own = binding("user-a", (&pk1, &kem1), pb::IdentityPinProvenance::Self_);
    let bound: pb::SetIdentityAccountBindingResponse =
        call_proto(&host, &mut state, set_binding_method, &own).unwrap();
    assert_eq!(bound.user_id, "user-a");
    assert_eq!(bound.signing_key_fingerprint, fp1);

    let lookup: pb::GetBoundUserIdResponse =
        call_proto(&host, &mut state, get_bound_method, &bound_req).unwrap();
    assert_eq!(lookup.user_id.as_deref(), Some("user-a"));

    for (user_id, keys) in [("user-b", (&pk1, &kem1)), ("user-a", (&pk2, &kem2))] {
        assert_proto_cmd_err_tag(
            &host,
            &mut state,
            set_binding_method,
            &binding(user_id, keys, pb::IdentityPinProvenance::Observed),
            ErrorCode::InvalidArgument,
            "equivocation_detected",
        );
    }
}

fn seed_enriched_search_fixture(host: &NativeCallbackHost, state: &mut WasmEngineState) {
    upsert_container_proto(host, state, "ctr-root", "org-1", Some("Root"));
    for req in [
        pb::UpsertContainerRequest {
            system_slot: Some("trash".to_owned()),
            ..container_req("ctr-trash", Some("ctr-root"), "org-1", "Trash")
        },
        pb::UpsertContainerRequest {
            server_created_at: Some("2026-04-01T00:00:00.000Z".to_owned()),
            ..container_req("ctr-synced", Some("ctr-root"), "org-1", "Synced")
        },
    ] {
        upsert_container_req_proto(host, state, &req);
    }

    let mut note1 = note_req(
        "doc-note-1",
        "seed-1",
        "ctr-root",
        "Alpha Quantum search overview",
    );
    note1.document_id = Some("srv-note-1".to_owned());
    note1.icon = Some("file-text".to_owned());
    note1.fields = nullable_fields(&[("title", "Alpha Architecture Note")]);
    let mut trashed = note_req(
        "doc-trashed",
        "seed-1",
        "ctr-trash",
        "Zeta Quantum hidden when trash excluded",
    );
    trashed.fields = nullable_fields(&[("title", "Quantum Trashed Note")]);
    for req in [&note1, &trashed] {
        let _ = save_document_proto(host, state, req);
    }

    assert_eq!(
        sync_state_of(host, state, "ctr-root"),
        pb::ContainerSyncState::LocalOnly
    );
    let _ = set_container_primary_doc_proto(host, state, "ctr-root", Some("srv-note-1"), "seed-1");
    exec_sql(
        host,
        r#"INSERT INTO "document_avatar_projection" (local_id, slot_id) VALUES (?1, 'avatar')"#,
        vec![SqlValue::Text("doc-note-1".to_owned())],
    );
    exec_sql(
        host,
        r#"INSERT INTO "document_attachment_blob_projection"
             (local_id, slot_id, blob_id, storage_key, mime_type, byte_length, content_sha256, updated_at)
           VALUES (?1, 'avatar', 'srv-blob-1', 'blob-av-1', 'image/png', 1024, 'aa', '2026-04-01T00:00:00.000Z')"#,
        vec![SqlValue::Text("doc-note-1".to_owned())],
    );
}

fn sync_state_of(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    container_id: &str,
) -> pb::ContainerSyncState {
    let container = get_container_proto(host, state, container_id).unwrap();
    container.sync_state()
}

#[test]
fn enriched_containers_documents_and_structured_search() {
    let (host, mut state) = setup_migrated_host();
    seed_enriched_search_fixture(&host, &mut state);

    let root_ctr = get_container_proto(&host, &mut state, "ctr-root").unwrap();
    assert_eq!(root_ctr.primary_document_id.as_deref(), Some("srv-note-1"));
    assert_eq!(root_ctr.sync_state(), pb::ContainerSyncState::LocalOnly);
    assert_eq!(
        sync_state_of(&host, &mut state, "ctr-synced"),
        pb::ContainerSyncState::Synced
    );
    let _: pb::RenameContainerResponse = call_proto(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineContainerService/RenameContainer",
        &pb::RenameContainerRequest {
            container_id: "ctr-synced".to_owned(),
            name: "Synced Renamed".to_owned(),
            runtime_peer_seed: "seed-1".to_owned(),
            user_id: None,
        },
    )
    .unwrap();
    assert_eq!(
        sync_state_of(&host, &mut state, "ctr-synced"),
        pb::ContainerSyncState::Pending
    );

    let summary: pb::LoadDocumentSummaryResponse = query(
        &host,
        &mut state,
        "LoadDocumentSummary",
        &pb::LoadDocumentSummaryRequest {
            local_id: "doc-note-1".to_owned(),
            require_hydrated: false,
        },
    );
    let doc = summary.document.unwrap();
    assert_eq!(doc.container_id.as_deref(), Some("ctr-root"));
    assert_eq!(doc.icon.as_deref(), Some("file-text"));
    assert_eq!(doc.effective_access_level.as_deref(), Some("admin"));
    assert_eq!(doc.avatar.as_ref().unwrap().storage_key, "blob-av-1");

    let all_docs: pb::ListAllDocumentsResponse = query(
        &host,
        &mut state,
        "ListAllDocuments",
        &pb::ListAllDocumentsRequest {
            document_kind: Some("note".to_owned()),
            sort: pb::ListAllDocumentsSort::TitleAsc.into(),
            limit: Some(10),
            ..Default::default()
        },
    );
    assert_eq!(all_docs.total_count, 2);
    assert_eq!(all_docs.documents[0].local_id, "doc-note-1");

    let mut search_req = pb::SearchDocumentsRequest::default();
    search_req.query = "Quantum".to_owned();
    search_req.scope = Some(pb::QueryScopeFilter {
        kind: pb::QueryScopeKind::Global.into(),
        trash_container_ids: Some(pb::StringListFilter {
            values: vec!["ctr-trash".to_owned()],
        }),
        ..Default::default()
    });
    let search = search_documents_proto(&host, &mut state, &search_req);
    assert_eq!(search.local_ids, vec!["doc-note-1"]);
    assert_eq!(search.total_count, 1);
    assert!(matches!(
        search.items[0].item,
        Some(pb::search_result_item::Item::Document(_))
    ));
}
