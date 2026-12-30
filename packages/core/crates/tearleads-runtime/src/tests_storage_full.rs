//! Fault-injection tests proving `PortError::StorageFull` and
//! `BlobError::StorageFull` map to `ErrorCode::ResourceExhausted` with
//! `[storage_full]` across Protobuf RPCs and `"storage_full"` in sync error
//! payloads.

#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::collections::HashMap;

use tearleads_client::ports::{PortError, SqlQuery, SqlQueryResult, StoragePort};
use tearleads_client::repos::RepoError;
use tearleads_engine::blobs::BlobError;
use tearleads_engine::sync::SyncError;
use tearleads_proto::engine::v1::{
    ClearRemoteSyncStateRequest, DeleteContainerRequest, InstallBlobKeyRequest,
    InstallBlobKeyResponse, MigrateSchemaRequest, PurgeContainerRequest, SaveDocumentRequest,
    UpsertContainerRequest, UpsertContainerResponse, WriteBlobRequest,
};
use tearleads_proto::v1::ErrorCode;

use crate::auth::enrollment_retry::classify_retry_failure;
use crate::remote::remote_tape::{RemoteStepOutcome, run_in_remote_savepoint};
use crate::remote::remote_tape_codec::encode_sync_error_payload;
use crate::tests_proto_dispatch::ProtoHarness;

fn save_note_req(local_id: &str, text: String, seed: &str) -> SaveDocumentRequest {
    SaveDocumentRequest {
        local_id: local_id.to_owned(),
        organization_id: Some("org-1".to_owned()),
        document_kind: Some("note".to_owned()),
        text: Some(text),
        runtime_peer_seed: seed.to_owned(),
        document_id: None,
        container_id: None,
        icon: None,
        effective_access_level: None,
        fields: HashMap::new(),
        rows: Vec::new(),
        attachments: Vec::new(),
        user_id: None,
        encryption: None,
    }
}

fn assert_storage_full_rpc<Req: tearleads_proto::Message>(
    h: &mut ProtoHarness,
    method: &str,
    request: &Req,
) {
    let msg = h
        .expect_err_message(method, request, ErrorCode::ResourceExhausted)
        .unwrap();
    assert!(
        msg.starts_with("[storage_full] "),
        "{method}: expected [storage_full] prefix, got {msg:?}"
    );
}

#[test]
fn proto_rpcs_surface_resource_exhausted_with_storage_full_tag() {
    let mut h = ProtoHarness::open_migrated().unwrap();
    let _: InstallBlobKeyResponse = h
        .call(
            "tearleads.engine.v1.EngineSystemService/InstallBlobKey",
            &InstallBlobKeyRequest {
                blob_key: vec![0x11_u8; 32],
                blob_namespace: "ns-full".to_owned(),
                allow_local_seeding: false,
            },
        )
        .unwrap();

    // Blob quota exhaustion -> RESOURCE_EXHAUSTED + [storage_full].
    h.host.set_disk_full(true);
    assert_storage_full_rpc(
        &mut h,
        "tearleads.engine.v1.EngineBlobService/WriteBlob",
        &WriteBlobRequest {
            storage_key: "k-full".to_owned(),
            data: b"payload".to_vec(),
            encryption: None,
        },
    );
    h.host.set_disk_full(false);

    // Create a root container and a local-only child container before toggling SQL
    // full so DeleteContainer/PurgeContainer pass root-container validation and
    // reach the local delete/purge SQL write paths.
    let _: UpsertContainerResponse = h
        .call(
            "tearleads.engine.v1.EngineContainerService/UpsertContainer",
            &UpsertContainerRequest {
                id: "ctr-root".to_owned(),
                organization_id: "org-1".to_owned(),
                display_name: Some("Root".to_owned()),
                effective_access_level: Some("admin".to_owned()),
                root_lane_member: Some(true),
                ..UpsertContainerRequest::default()
            },
        )
        .unwrap();
    let _: UpsertContainerResponse = h
        .call(
            "tearleads.engine.v1.EngineContainerService/UpsertContainer",
            &UpsertContainerRequest {
                id: "ctr-local".to_owned(),
                organization_id: "org-1".to_owned(),
                parent_id: Some("ctr-root".to_owned()),
                display_name: Some("Local".to_owned()),
                effective_access_level: Some("admin".to_owned()),
                root_lane_member: Some(false),
                ..UpsertContainerRequest::default()
            },
        )
        .unwrap();

    // Fail only SQL writes so DeleteContainer/PurgeContainer pass initial reads
    // and actually reach delete_local_only_container / purge_container_tree_local.
    h.host.set_sql_writes_full(true);
    assert_storage_full_rpc(
        &mut h,
        "tearleads.engine.v1.EngineContainerService/DeleteContainer",
        &DeleteContainerRequest {
            container_id: "ctr-local".to_owned(),
            required_ancestor_id: None,
        },
    );
    assert_storage_full_rpc(
        &mut h,
        "tearleads.engine.v1.EngineContainerService/PurgeContainer",
        &PurgeContainerRequest {
            container_id: "ctr-local".to_owned(),
            continuation: None,
        },
    );
    h.host.set_sql_writes_full(false);

    // SQLite disk full -> RESOURCE_EXHAUSTED + [storage_full] across write/schema/reset RPCs.
    h.host.set_sql_full(true);
    assert_storage_full_rpc(
        &mut h,
        "tearleads.engine.v1.EngineSystemService/MigrateSchema",
        &MigrateSchemaRequest {},
    );
    assert_storage_full_rpc(
        &mut h,
        "tearleads.engine.v1.EngineContainerService/UpsertContainer",
        &UpsertContainerRequest {
            id: "ctr-full".to_owned(),
            organization_id: "org-1".to_owned(),
            display_name: Some("Full".to_owned()),
            effective_access_level: Some("admin".to_owned()),
            root_lane_member: Some(false),
            ..UpsertContainerRequest::default()
        },
    );
    assert_storage_full_rpc(
        &mut h,
        "tearleads.engine.v1.EngineSyncService/ClearRemoteSyncState",
        &ClearRemoteSyncStateRequest {
            organization_id: "org-1".to_owned(),
            now_iso: None,
            replacement: None,
        },
    );
    assert_storage_full_rpc(
        &mut h,
        "tearleads.engine.v1.EngineDocumentService/SaveDocument",
        &save_note_req("doc-full", "hello".to_owned(), "seed-full"),
    );
}

#[test]
fn remote_savepoint_release_storage_full_emits_storage_full_error_code() {
    struct ReleaseFullStorage;

    impl StoragePort for ReleaseFullStorage {
        fn exec(&mut self, query: &SqlQuery) -> Result<SqlQueryResult, PortError> {
            if query.sql.starts_with("RELEASE SAVEPOINT") {
                return Err(PortError::StorageFull(
                    "SQLITE_FULL: database or disk is full".to_owned(),
                ));
            }
            Ok(SqlQueryResult::default())
        }
    }

    let mut storage = ReleaseFullStorage;
    let outcome = run_in_remote_savepoint(&mut storage, true, |_| RemoteStepOutcome::Finished {
        ok: true,
        payload: serde_json::json!({}),
        invalidate_slices: Vec::new(),
    });
    match outcome {
        RemoteStepOutcome::Finished { ok, payload, .. } => {
            assert!(!ok);
            assert_eq!(payload["errorCode"], "storage_full", "{payload}");
            assert_eq!(payload["serverMayHaveCommitted"], true, "{payload}");
            assert!(
                matches!(
                    classify_retry_failure(None, &payload, false),
                    crate::auth::session_renewal::RenewalFailure::Temporary
                ),
                "storage_full retry failure must be classified Temporary"
            );
        }
        other => panic!("expected Finished error outcome, got {other:?}"),
    }
}

#[test]
fn mutating_remote_workflow_release_storage_full_marks_server_may_have_committed() {
    use crate::sync::tests_live_sync::{ORG_ID, setup_authed_engine};
    use crate::sync::tests_live_sync_fixtures::{call_ok, deliver_http_json, find_http_effect};

    let (host, mut state, _) = setup_authed_engine(true);
    let started = call_ok(
        &host,
        &mut state,
        "remoteOrgWorkflow",
        &serde_json::json!({
            "operation": "updateOrgProfile",
            "organizationId": ORG_ID,
            "profileDocumentId": serde_json::Value::Null,
        }),
    );
    let (req_id, method, url, _) =
        find_http_effect(&started).expect("expected remote updateOrgProfile HTTP effect");
    assert_eq!(method, "PUT");
    assert!(
        url.ends_with(&format!("/organizations/{ORG_ID}/profile")),
        "{url}"
    );

    // Server commits the mutating PUT, then SQLite hits SQLITE_FULL on RELEASE SAVEPOINT.
    host.set_release_savepoint_full(true);
    let finished = deliver_http_json(
        &host,
        &mut state,
        req_id,
        200,
        &serde_json::json!({
            "organizationId": ORG_ID,
            "profileDocumentId": serde_json::Value::Null,
        }),
    );
    let wf = &finished["lastWorkflowResult"];
    assert_eq!(wf["ok"], false, "{finished}");
    assert_eq!(wf["errorCode"], "storage_full", "{finished}");
    assert_eq!(wf["serverMayHaveCommitted"], true, "{finished}");
}

#[test]
fn intent_replay_savepoint_storage_full_does_not_record_server_rejected() {
    use crate::remote::tests_mutations::ROOT_ID;
    use crate::sync::intents::tests_intent_replay_extra::upsert_synced_ctr;
    use crate::sync::tests_live_sync::{ORG_ID, RUNTIME_SEED, setup_authed_engine};
    use crate::sync::tests_live_sync_fixtures::{call_ok, deliver_http_json, find_http_effect};

    let (host, mut state, _) = setup_authed_engine(true);
    upsert_synced_ctr(&host, &mut state, ROOT_ID, None, "Root", None);
    let _ = call_ok(
        &host,
        &mut state,
        "createChildContainer",
        &serde_json::json!({
            "parentId": ROOT_ID,
            "organizationId": ORG_ID,
            "name": "FullSavepoint",
            "runtimePeerSeed": RUNTIME_SEED,
        }),
    );

    let step1 = call_ok(&host, &mut state, "syncStep", &serde_json::json!({}));
    let (req_id, _, url, _) = find_http_effect(&step1).expect("parent projection fetch");
    assert!(
        url.contains("/containers/writer-projections/query"),
        "{url}"
    );

    // Return a settled 404 failure so the intent lane finishes ok=true (parking
    // the intent) and hits RELEASE SAVEPOINT tearleads_remote_wf_step under SQLITE_FULL.
    host.set_release_savepoint_full(true);
    let finished = deliver_http_json(
        &host,
        &mut state,
        req_id,
        200,
        &serde_json::json!({
            "bundles": {},
            "omittedBundles": [],
            "policyEvidenceByOrganization": {},
            "results": [{
                "containerId": ROOT_ID,
                "failure": {
                    "status": 404,
                    "code": "container_not_found",
                    "error": "parent gone"
                }
            }]
        }),
    );
    let err_msg = finished["lastLaneErrors"]["struct:intents"]
        .as_str()
        .unwrap_or_else(|| panic!("expected struct:intents error, got {finished}"));
    assert!(
        err_msg.starts_with("storage full:"),
        "expected storage full error on struct:intents lane, got {err_msg:?}"
    );
    assert!(
        finished["primaryAttention"].is_null(),
        "struct:intents storage_full must not record a refusal code, got {finished}"
    );
}

#[test]
fn real_sqlite_max_page_count_surfaces_storage_full_through_proto_save_document() {
    let mut h = ProtoHarness::open_migrated().unwrap();
    // Setting max_page_count = 1 tells SQLite to raise the limit to the current
    // database page count, forcing the next page-growing write to fail inside
    // real SQLite with SQLITE_FULL.
    let _ = h
        .host
        .db
        .borrow_mut()
        .exec(&SqlQuery {
            sql: "PRAGMA max_page_count = 1".to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();

    assert_storage_full_rpc(
        &mut h,
        "tearleads.engine.v1.EngineDocumentService/SaveDocument",
        &save_note_req("doc-real-full", "A".repeat(128 * 1024), "seed-real-full"),
    );
}

/// Transport and local SQLite errors that retryable enrollment and rotation
/// classifiers must treat as temporary rather than permanent refusals.
pub(crate) fn retryable_local_sync_errors() -> [SyncError; 5] {
    [
        SyncError::Port(PortError::Network("offline".to_owned())),
        SyncError::Port(PortError::Busy("locked".to_owned())),
        SyncError::Port(PortError::StorageFull("SQLITE_FULL".to_owned())),
        SyncError::Repo(RepoError::Storage(PortError::Busy("locked".to_owned()))),
        SyncError::Repo(RepoError::Storage(PortError::StorageFull(
            "SQLITE_FULL".to_owned(),
        ))),
    ]
}

#[test]
fn encode_sync_error_payload_tags_all_storage_full_variants() {
    let cases = [
        SyncError::Port(PortError::StorageFull("SQLITE_FULL".to_owned())),
        SyncError::Repo(RepoError::Storage(PortError::StorageFull(
            "SQLITE_FULL".to_owned(),
        ))),
        SyncError::Blob(BlobError::StorageFull("ENOSPC".to_owned())),
        SyncError::FolderKeyNotRenewed {
            container_id: "c-1".to_owned(),
            reason: Box::new(SyncError::Port(PortError::StorageFull(
                "SQLITE_FULL".to_owned(),
            ))),
        },
    ];
    for err in &cases {
        let encoded = encode_sync_error_payload(err, false);
        assert_eq!(encoded["errorCode"], "storage_full", "{encoded}");
    }
}
