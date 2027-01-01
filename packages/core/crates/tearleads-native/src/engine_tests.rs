#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::fs;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use tearleads_proto::Message as _;
use tearleads_proto::engine::v1::{
    AppendBackupRestoreChunkRequest, BeginBackupExportRequest, BeginBackupExportResponse,
    BeginBackupRestoreRequest, BeginBackupRestoreResponse, FinishBackupExportRequest,
    FinishBackupExportResponse, FinishBackupRestoreRequest, GetVersionRequest, GetVersionResponse,
    InstallBlobKeyRequest, ListPendingDownloadsRequest, ListPendingDownloadsResponse,
    ListRecoveryFoldersRequest, ListRecoveryFoldersResponse, MeasureOrgDeviceDataUsageRequest,
    MeasureOrgDeviceDataUsageResponse, MigrateSchemaRequest, MigrateSchemaResponse,
    ReadBackupExportChunkRequest, ReadBackupExportChunkResponse, ReadBlobRequest, ReadBlobResponse,
    ReadDocumentRequest, ReadDocumentResponse, RemoteRootAdminRequest, RemoteRootAdminResponse,
    RootAdminOperation, SaveDocumentRequest, SyncInitRequest, SyncSetSessionRequest,
    UpsertContainerRequest, WriteBlobRequest, sync_workflow_result,
};
use tearleads_runtime::EngineHostCallbacks as _;

use crate::{
    tearleads_native_engine_close, tearleads_native_engine_open_memory,
    tearleads_native_engine_open_persistent, tearleads_native_free,
};

#[path = "engine_proto_tests.rs"]
mod engine_proto_tests;
#[path = "engine_read_tests.rs"]
mod engine_read_tests;

use engine_proto_tests::call_native_proto_ok;

#[allow(unsafe_code)]
pub(super) fn take_bytes(ptr: u64, len: u64) -> Vec<u8> {
    if ptr == 0 || len == 0 {
        return Vec::new();
    }
    let slice =
        unsafe { std::slice::from_raw_parts(ptr as *const u8, usize::try_from(len).unwrap()) };
    let out = slice.to_vec();
    unsafe {
        tearleads_native_free(ptr, len);
    }
    out
}

pub(crate) fn call_proto<
    Req: tearleads_proto::Message,
    Resp: tearleads_proto::Message + Default,
>(
    handle: u64,
    method: &str,
    req: &Req,
) -> Resp {
    let bytes = call_native_proto_ok(handle, method, req.encode_to_vec());
    Resp::decode(bytes.as_slice()).unwrap()
}

pub(crate) fn temp_dir(prefix: &str) -> PathBuf {
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!("{prefix}-{}-{nonce}", std::process::id()));
    fs::create_dir_all(&dir).unwrap();
    dir
}

#[allow(unsafe_code)]
fn open_memory_handle() -> u64 {
    let mut handle = 0_u64;
    let mut err_ptr = 0_u64;
    let mut err_len = 0_u64;
    let rc = unsafe {
        tearleads_native_engine_open_memory(&raw mut handle, &raw mut err_ptr, &raw mut err_len)
    };
    assert_eq!(rc, 0);
    assert_ne!(handle, 0);
    handle
}

#[allow(unsafe_code)]
fn open_persistent_handle(db_str: &str, key: &[u8; 32], blob_str: &str) -> u64 {
    let mut handle = 0_u64;
    let mut err_ptr = 0_u64;
    let mut err_len = 0_u64;
    let rc = unsafe {
        tearleads_native_engine_open_persistent(
            db_str.as_ptr(),
            u64::try_from(db_str.len()).unwrap(),
            key.as_ptr(),
            32,
            blob_str.as_ptr(),
            u64::try_from(blob_str.len()).unwrap(),
            0,
            &raw mut handle,
            &raw mut err_ptr,
            &raw mut err_len,
        )
    };
    assert_eq!(rc, 0, "open persistent engine failed");
    handle
}

fn install_key(handle: u64, blob_key: &[u8; 32], namespace: &str) {
    let _ = call_native_proto_ok(
        handle,
        "tearleads.engine.v1.EngineSystemService/InstallBlobKey",
        InstallBlobKeyRequest {
            blob_key: blob_key.to_vec(),
            blob_namespace: namespace.to_owned(),
            allow_local_seeding: false,
        }
        .encode_to_vec(),
    );
}

fn upsert_container(handle: u64, id: &str, org_id: &str, name: &str) {
    let _ = call_native_proto_ok(
        handle,
        "tearleads.engine.v1.EngineContainerService/UpsertContainer",
        UpsertContainerRequest {
            id: id.to_owned(),
            organization_id: org_id.to_owned(),
            display_name: Some(name.to_owned()),
            ..Default::default()
        }
        .encode_to_vec(),
    );
}

fn save_text_doc(handle: u64, local_id: &str, container_id: &str, seed: &str, text: &str) {
    let mut req = SaveDocumentRequest::default();
    local_id.clone_into(&mut req.local_id);
    req.container_id = Some(container_id.to_owned());
    seed.clone_into(&mut req.runtime_peer_seed);
    req.text = Some(text.to_owned());
    let _ = call_native_proto_ok(
        handle,
        "tearleads.engine.v1.EngineDocumentService/SaveDocument",
        req.encode_to_vec(),
    );
}

fn read_text_doc(handle: u64, local_id: &str) -> String {
    let read: ReadDocumentResponse = call_proto(
        handle,
        "tearleads.engine.v1.EngineDocumentService/ReadDocument",
        &ReadDocumentRequest {
            local_id: local_id.to_owned(),
        },
    );
    read.text.clone()
}

#[test]
#[allow(unsafe_code)]
fn native_engine_memory_round_trip_and_close_guard() {
    let handle = open_memory_handle();

    let ver: GetVersionResponse = call_proto(
        handle,
        "tearleads.engine.v1.EngineSystemService/GetVersion",
        &GetVersionRequest {},
    );
    assert!(ver.table_count > 0);

    let migrated: MigrateSchemaResponse = call_proto(
        handle,
        "tearleads.engine.v1.EngineSystemService/MigrateSchema",
        &MigrateSchemaRequest {},
    );
    assert_eq!(migrated.table_count, ver.table_count);

    install_key(handle, &[0x55_u8; 32], "native-mem");
    upsert_container(handle, "ctr-1", "org-1", "Notes");
    save_text_doc(
        handle,
        "doc-1",
        "ctr-1",
        "native-seed-1",
        "hello unified native engine",
    );
    assert_eq!(
        read_text_doc(handle, "doc-1"),
        "hello unified native engine"
    );

    let _ = call_native_proto_ok(
        handle,
        "tearleads.engine.v1.EngineBlobService/WriteBlob",
        WriteBlobRequest {
            storage_key: "k-1".to_owned(),
            data: b"native encrypted blob bytes".to_vec(),
            encryption: None,
        }
        .encode_to_vec(),
    );
    let read_blob: ReadBlobResponse = call_proto(
        handle,
        "tearleads.engine.v1.EngineBlobService/ReadBlob",
        &ReadBlobRequest {
            storage_key: "k-1".to_owned(),
            encryption: None,
        },
    );
    assert_eq!(
        read_blob.data.as_deref(),
        Some(b"native encrypted blob bytes".as_slice())
    );

    assert_eq!(unsafe { tearleads_native_engine_close(handle) }, 0);
    assert_ne!(unsafe { tearleads_native_engine_close(handle) }, 0);
}

#[test]
#[allow(unsafe_code)]
fn native_engine_persistent_encrypts_sqlite_and_disk_blobs_across_reopen() {
    let root = temp_dir("tearleads-native-engine");
    let db_path = root.join("store.sqlite");
    let blob_dir = root.join("blobs");
    fs::create_dir_all(&blob_dir).unwrap();
    let key = [0xAB_u8; 32];
    let db_str = db_path.to_str().unwrap();
    let blob_str = blob_dir.to_str().unwrap();
    let blob_key = [0xCD_u8; 32];
    let payload = b"disk persisted secret bytes";

    let handle = open_persistent_handle(db_str, &key, blob_str);
    let _ = call_native_proto_ok(
        handle,
        "tearleads.engine.v1.EngineSystemService/MigrateSchema",
        MigrateSchemaRequest {}.encode_to_vec(),
    );
    install_key(handle, &blob_key, "persist-ns");
    save_text_doc(
        handle,
        "pdoc-1",
        "ctr-p",
        "persist-seed",
        "persisted native CRDT note",
    );
    let _ = call_native_proto_ok(
        handle,
        "tearleads.engine.v1.EngineBlobService/WriteBlob",
        WriteBlobRequest {
            storage_key: "secret/path".to_owned(),
            data: payload.to_vec(),
            encryption: None,
        }
        .encode_to_vec(),
    );
    assert_eq!(unsafe { tearleads_native_engine_close(handle) }, 0);

    let entries: Vec<PathBuf> = fs::read_dir(&blob_dir)
        .unwrap()
        .map(|e| e.unwrap().path())
        .collect();
    assert_eq!(entries.len(), 1);
    let raw_disk = fs::read(&entries[0]).unwrap();
    assert!(!raw_disk.windows(6).any(|w| w == b"secret"));

    let handle2 = open_persistent_handle(db_str, &key, blob_str);
    install_key(handle2, &blob_key, "persist-ns");
    assert_eq!(
        read_text_doc(handle2, "pdoc-1"),
        "persisted native CRDT note"
    );
    let read_blob: ReadBlobResponse = call_proto(
        handle2,
        "tearleads.engine.v1.EngineBlobService/ReadBlob",
        &ReadBlobRequest {
            storage_key: "secret/path".to_owned(),
            encryption: None,
        },
    );
    assert_eq!(read_blob.data.as_deref(), Some(payload.as_slice()));
    assert_eq!(unsafe { tearleads_native_engine_close(handle2) }, 0);

    let _ = fs::remove_dir_all(&root);
}

#[test]
#[allow(unsafe_code)]
fn only_a_persistent_engine_locks_its_file_for_each_statement() {
    let dir = temp_dir("engine-locks");
    let (db, blobs) = (dir.join("store.db"), dir.join("blobs"));
    fs::create_dir_all(&blobs).unwrap();
    let persistent =
        open_persistent_handle(db.to_str().unwrap(), &[1; 32], blobs.to_str().unwrap());
    for (handle, locks) in [(persistent, true), (open_memory_handle(), false)] {
        let entry = crate::engine_entry::lookup_engine(handle).unwrap();
        let instance = entry.instance.lock().unwrap();
        assert_eq!(instance.as_ref().unwrap().host.locks_per_statement(), locks);
        drop(instance);
        assert_eq!(unsafe { tearleads_native_engine_close(handle) }, 0);
    }
    let _ = fs::remove_dir_all(&dir);
}

pub(crate) fn open_seeded_memory_handle(blob_key: &[u8; 32]) -> u64 {
    let handle = open_memory_handle();
    let _ = call_native_proto_ok(
        handle,
        "tearleads.engine.v1.EngineSystemService/MigrateSchema",
        MigrateSchemaRequest {}.encode_to_vec(),
    );
    install_key(handle, blob_key, "native-wf");
    handle
}

#[test]
#[allow(unsafe_code)]
fn native_engine_projection_and_remote_root_guards() {
    let handle = open_seeded_memory_handle(&[0x33_u8; 32]);
    upsert_container(handle, "ctr-n1", "org-n1", "Native");
    save_text_doc(
        handle,
        "doc-n1",
        "ctr-n1",
        "native-wf-seed",
        "native projection payload",
    );
    let recovery: ListRecoveryFoldersResponse = call_proto(
        handle,
        "tearleads.engine.v1.EngineContainerService/ListRecoveryFolders",
        &ListRecoveryFoldersRequest {
            current_organization_id: Some("org-n1".to_owned()),
            accessible_organizations: None,
        },
    );
    assert_eq!(recovery.recovery_folders.len(), 0);

    let downloads: ListPendingDownloadsResponse = call_proto(
        handle,
        "tearleads.engine.v1.EngineQueryService/ListPendingDownloads",
        &ListPendingDownloadsRequest::default(),
    );
    assert_eq!(downloads.items.len(), 0);

    let usage: MeasureOrgDeviceDataUsageResponse = call_proto(
        handle,
        "tearleads.engine.v1.EngineOrgService/MeasureOrgDeviceDataUsage",
        &MeasureOrgDeviceDataUsageRequest {
            organization_id: "org-n1".to_owned(),
        },
    );
    assert!(usage.documents.unwrap().document_count >= 1);

    let _ = call_native_proto_ok(
        handle,
        "tearleads.engine.v1.EngineSyncService/SyncInit",
        SyncInitRequest {
            api_origin: "https://api.example".to_owned(),
            user_id: "u-1".to_owned(),
            device_id: "d-1".to_owned(),
            ..Default::default()
        }
        .encode_to_vec(),
    );
    let mut sess_req = SyncSetSessionRequest::default();
    sess_req.user_id = "u-1".to_owned();
    sess_req.token = "tok-1".to_owned();
    sess_req.issued_at_ms = 1_775_044_800_000;
    let _ = call_native_proto_ok(
        handle,
        "tearleads.engine.v1.EngineSyncService/SyncSetSession",
        sess_req.encode_to_vec(),
    );
    let mut root_req = RemoteRootAdminRequest::default();
    root_req.is_root = false;
    root_req.operation = RootAdminOperation::ListJobs.into();
    let root_denied: RemoteRootAdminResponse = call_proto(
        handle,
        "tearleads.engine.v1.EngineRemoteWorkflowService/RemoteRootAdmin",
        &root_req,
    );
    let status = root_denied.status.unwrap();
    let ended = status.last_workflow_result.unwrap().result;
    let Some(sync_workflow_result::Result::RemoteWorkflow(wf)) = ended else {
        panic!("the refusal is missing");
    };
    assert!(!wf.ok);
    assert_eq!(wf.status, Some(403));
    assert_eq!(wf.error_code.as_deref(), Some("root_access_required"));
    assert_eq!(unsafe { tearleads_native_engine_close(handle) }, 0);
}

#[test]
#[allow(unsafe_code)]
fn native_engine_streaming_backup_round_trip() {
    let blob_key = [0x33_u8; 32];
    let src = open_seeded_memory_handle(&blob_key);
    upsert_container(src, "ctr-n1", "org-n1", "Native");
    let big_text = "native streaming payload ".repeat(80);
    save_text_doc(src, "doc-n1", "ctr-n1", "native-wf-seed", &big_text);

    let mut begin_exp_req = BeginBackupExportRequest::default();
    begin_exp_req.allow_unencrypted = true;
    begin_exp_req.include_blobs = Some(false);
    begin_exp_req.chunk_size_bytes = Some(1024);
    let begin_exp: BeginBackupExportResponse = call_proto(
        src,
        "tearleads.engine.v1.EngineBackupService/BeginBackupExport",
        &begin_exp_req,
    );
    let mut chunks: Vec<Vec<u8>> = Vec::new();
    loop {
        let ch: ReadBackupExportChunkResponse = call_proto(
            src,
            "tearleads.engine.v1.EngineBackupService/ReadBackupExportChunk",
            &ReadBackupExportChunkRequest {
                session_id: begin_exp.session_id.clone(),
                chunk_index: None,
            },
        );
        chunks.push(ch.data.clone());
        if ch.done {
            break;
        }
    }
    assert!(chunks.len() >= 2);
    let finished: FinishBackupExportResponse = call_proto(
        src,
        "tearleads.engine.v1.EngineBackupService/FinishBackupExport",
        &FinishBackupExportRequest {
            session_id: begin_exp.session_id,
        },
    );
    assert!(finished.completed);

    let dst = open_seeded_memory_handle(&blob_key);
    let mut begin_rest_req = BeginBackupRestoreRequest::default();
    begin_rest_req.allow_unencrypted = true;
    let begin_rest: BeginBackupRestoreResponse = call_proto(
        dst,
        "tearleads.engine.v1.EngineBackupService/BeginBackupRestore",
        &begin_rest_req,
    );
    for (idx, data) in chunks.into_iter().enumerate() {
        let _ = call_native_proto_ok(
            dst,
            "tearleads.engine.v1.EngineBackupService/AppendBackupRestoreChunk",
            AppendBackupRestoreChunkRequest {
                session_id: begin_rest.session_id.clone(),
                chunk_index: Some(u32::try_from(idx).unwrap()),
                data,
            }
            .encode_to_vec(),
        );
    }
    let mut finish_rest_req = FinishBackupRestoreRequest::default();
    finish_rest_req.session_id = begin_rest.session_id;
    let _ = call_native_proto_ok(
        dst,
        "tearleads.engine.v1.EngineBackupService/FinishBackupRestore",
        finish_rest_req.encode_to_vec(),
    );
    assert_eq!(read_text_doc(dst, "doc-n1"), big_text);
    assert_eq!(unsafe { tearleads_native_engine_close(src) }, 0);
    assert_eq!(unsafe { tearleads_native_engine_close(dst) }, 0);
}

fn seed_loro_window_for_test(h: u64, lid: &str, wid: &str) {
    use tearleads_client::repos::document_runtime::{
        DocumentLoroWindow, LoroWindowKind, write_loro_window,
    };

    let entry = crate::engine_entry::lookup_engine(h).unwrap();
    let guard = entry.instance.lock().unwrap();
    let inst = guard.as_ref().unwrap();
    inst.host.with_db_for_test(|db| {
        let _ = write_loro_window(
            db,
            &DocumentLoroWindow {
                app_kind: "documents".to_owned(),
                local_id: "loc-1".to_owned(),
                lifetime_id: lid.to_owned(),
                window_id: wid.to_owned(),
                document_id: "doc-1".to_owned(),
                update_ids: r#"["u-1"]"#.to_owned(),
                counts: true,
                judge: "void-rules-1:test".to_owned(),
                opened_at: "2026-06-01T00:00:00.000Z".to_owned(),
                kind: LoroWindowKind::Read,
            },
        )
        .unwrap();
    });
}

fn call_sync_init_loro_for_test(h: u64, lid: &str, confirmed: Vec<String>) -> Vec<u8> {
    use tearleads_proto::engine::v1::{LoroWindowPolicy, SyncLoroLifetimeConfig};

    call_native_proto_ok(
        h,
        "tearleads.engine.v1.EngineSyncService/SyncInit",
        SyncInitRequest {
            api_origin: "https://api.example".to_owned(),
            app_kind: Some("documents".to_owned()),
            user_id: "u-1".to_owned(),
            device_id: "d-1".to_owned(),
            transparency_trust_manifest_json: None,
            loro_lifetime: Some(SyncLoroLifetimeConfig {
                policy: LoroWindowPolicy::CountVisibleDeaths.into(),
                lifetime_id: Some(lid.to_owned()),
                confirmed_visible_lifetimes: confirmed,
            }),
        }
        .encode_to_vec(),
    )
}

#[test]
#[allow(unsafe_code)]
fn native_engine_clean_close_clears_own_loro_windows_and_preserves_foreign_orphans() {
    use tearleads_client::repos::document_runtime::list_foreign_loro_windows;

    let dir = temp_dir("native-loro-close");
    let db_path = dir.join("engine.sqlite3");
    let blob_dir = dir.join("blobs");
    fs::create_dir_all(&blob_dir).unwrap();
    let db_str = db_path.to_str().unwrap();
    let blob_str = blob_dir.to_str().unwrap();
    let key = [0x44_u8; 32];

    let h1 = open_persistent_handle(db_str, &key, blob_str);
    let _ = call_native_proto_ok(
        h1,
        "tearleads.engine.v1.EngineSystemService/MigrateSchema",
        MigrateSchemaRequest {}.encode_to_vec(),
    );
    let _ = call_sync_init_loro_for_test(h1, "life-native-1", Vec::new());
    seed_loro_window_for_test(h1, "life-native-1", "w-own");
    seed_loro_window_for_test(h1, "life-crashed-0", "w-old");
    assert_eq!(unsafe { tearleads_native_engine_close(h1) }, 0);

    // Reopen persistent DB: own window cleared on clean close; confirmed foreign crash stays.
    // Then poison the mutex (simulating an unwind/panic in unwinding builds) and close:
    // own window MUST survive!
    let h2 = open_persistent_handle(db_str, &key, blob_str);
    let _ = call_sync_init_loro_for_test(h2, "life-poisoned-2", vec!["life-crashed-0".to_owned()]);
    seed_loro_window_for_test(h2, "life-poisoned-2", "w-panic");
    {
        let entry = crate::engine_entry::lookup_engine(h2).unwrap();
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _guard = entry.instance.lock().unwrap();
            panic!("simulated native unwind");
        }));
        assert!(entry.instance.is_poisoned());
    }
    assert_eq!(unsafe { tearleads_native_engine_close(h2) }, 0);

    let h3 = open_persistent_handle(db_str, &key, blob_str);
    {
        let entry = crate::engine_entry::lookup_engine(h3).unwrap();
        let guard = entry.instance.lock().unwrap();
        let inst = guard.as_ref().unwrap();
        inst.host.with_db_for_test(|db| {
            let rows = list_foreign_loro_windows(db, "documents", "loc-1", "nobody").unwrap();
            let lids: Vec<&str> = rows.iter().map(|r| r.lifetime_id.as_str()).collect();
            assert_eq!(lids, vec!["life-crashed-0", "life-poisoned-2"]);
        });
    }
    // Enable native sync driver before SyncInit and verify C-ABI wire response
    // preserves field 2 (`retained_loro_visible_lifetimes`) instead of stripping it.
    let enable_cfg = r#"{"enabled":true}"#;
    let (mut ep, mut el) = (0_u64, 0_u64);
    assert_eq!(
        unsafe {
            crate::sync::abi::tearleads_native_engine_enable_native_sync(
                h3,
                enable_cfg.as_ptr(),
                u64::try_from(enable_cfg.len()).unwrap(),
                &raw mut ep,
                &raw mut el,
            )
        },
        0
    );
    let _ = take_bytes(ep, el);
    let init_payload = call_sync_init_loro_for_test(
        h3,
        "life-native-3",
        vec![
            "life-crashed-0".to_owned(),
            "life-poisoned-2".to_owned(),
            "life-gone".to_owned(),
        ],
    );
    let decoded_init =
        tearleads_proto::engine::v1::SyncInitResponse::decode(init_payload.as_slice()).unwrap();
    assert_eq!(
        decoded_init.retained_loro_visible_lifetimes,
        vec!["life-crashed-0".to_owned(), "life-poisoned-2".to_owned()]
    );
    assert_eq!(unsafe { tearleads_native_engine_close(h3) }, 0);
    let _ = fs::remove_dir_all(&dir);
}
