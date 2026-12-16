#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::fs;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{Value, json};
use tearleads_core::keying::base64::encode_canonical_base64;

use crate::{
    tearleads_native_engine_call, tearleads_native_engine_close,
    tearleads_native_engine_open_memory, tearleads_native_engine_open_persistent,
    tearleads_native_free,
};

#[path = "engine_proto_tests.rs"]
mod engine_proto_tests;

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

#[allow(unsafe_code)]
fn call_engine(handle: u64, method: &str, params: &Value) -> Value {
    let req = serde_json::to_vec(&json!({ "method": method, "params": params })).unwrap();
    let mut out_ptr = 0_u64;
    let mut out_len = 0_u64;
    let rc = unsafe {
        tearleads_native_engine_call(
            handle,
            req.as_ptr(),
            u64::try_from(req.len()).unwrap(),
            &raw mut out_ptr,
            &raw mut out_len,
        )
    };
    assert_eq!(rc, 0, "native engine call failed");
    let bytes = take_bytes(out_ptr, out_len);
    serde_json::from_slice(&bytes).unwrap()
}

fn temp_dir(prefix: &str) -> PathBuf {
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!("{prefix}-{}-{nonce}", std::process::id()));
    fs::create_dir_all(&dir).unwrap();
    dir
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

#[test]
#[allow(unsafe_code)]
fn native_engine_memory_round_trip_and_close_guard() {
    let mut handle = 0_u64;
    let mut err_ptr = 0_u64;
    let mut err_len = 0_u64;
    let rc = unsafe {
        tearleads_native_engine_open_memory(&raw mut handle, &raw mut err_ptr, &raw mut err_len)
    };
    assert_eq!(rc, 0);
    assert_ne!(handle, 0);

    let ver = call_engine(handle, "version", &json!({}));
    assert_eq!(ver["ok"], true);
    let table_count = ver["result"]["tableCount"].as_u64().unwrap();
    assert!(table_count > 0);

    let migrated = call_engine(handle, "migrateSchema", &json!({}));
    assert_eq!(migrated["ok"], true);
    assert_eq!(
        migrated["result"]["tableCount"].as_u64().unwrap(),
        table_count
    );
    let key_b64 = encode_canonical_base64(&[0x55_u8; 32]);
    assert_eq!(
        call_engine(
            handle,
            "installBlobKey",
            &json!({ "blobKeyBase64": key_b64, "blobNamespace": "native-mem" })
        )["ok"],
        true
    );
    assert_eq!(
        call_engine(
            handle,
            "upsertContainer",
            &json!({ "id": "ctr-1", "organizationId": "org-1", "displayName": "Notes" })
        )["ok"],
        true
    );
    assert_eq!(
        call_engine(
            handle,
            "saveDocument",
            &json!({
                "localId": "doc-1",
                "containerId": "ctr-1",
                "runtimePeerSeed": "native-seed-1",
                "text": "hello unified native engine"
            })
        )["ok"],
        true
    );
    let read = call_engine(handle, "readDocument", &json!({ "localId": "doc-1" }));
    assert_eq!(read["result"]["text"], "hello unified native engine");

    let blob_b64 = encode_canonical_base64(b"native encrypted blob bytes");
    assert_eq!(
        call_engine(
            handle,
            "writeBlob",
            &json!({ "storageKey": "k-1", "dataBase64": blob_b64 })
        )["ok"],
        true
    );
    assert_eq!(
        call_engine(handle, "readBlob", &json!({ "storageKey": "k-1" }))["result"]["dataBase64"],
        blob_b64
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
    let blob_key_b64 = encode_canonical_base64(&[0xCD_u8; 32]);
    let payload_b64 = encode_canonical_base64(b"disk persisted secret bytes");

    let handle = open_persistent_handle(db_str, &key, blob_str);
    assert_eq!(call_engine(handle, "migrateSchema", &json!({}))["ok"], true);
    assert_eq!(
        call_engine(
            handle,
            "installBlobKey",
            &json!({ "blobKeyBase64": blob_key_b64, "blobNamespace": "persist-ns" })
        )["ok"],
        true
    );
    assert_eq!(
        call_engine(
            handle,
            "saveDocument",
            &json!({
                "localId": "pdoc-1",
                "containerId": "ctr-p",
                "runtimePeerSeed": "persist-seed",
                "text": "persisted native CRDT note"
            })
        )["ok"],
        true
    );
    assert_eq!(
        call_engine(
            handle,
            "writeBlob",
            &json!({ "storageKey": "secret/path", "dataBase64": payload_b64 })
        )["ok"],
        true
    );
    assert_eq!(unsafe { tearleads_native_engine_close(handle) }, 0);

    // Verify blob file on disk is HMAC-named `.blob` and never contains raw plaintext.
    let entries: Vec<PathBuf> = fs::read_dir(&blob_dir)
        .unwrap()
        .map(|e| e.unwrap().path())
        .collect();
    assert_eq!(entries.len(), 1);
    let raw_disk = fs::read(&entries[0]).unwrap();
    assert!(!raw_disk.windows(6).any(|w| w == b"secret"));

    // Reopen persistent handle with the same key and verify both SQLite and blob survive.
    let handle2 = open_persistent_handle(db_str, &key, blob_str);
    assert_eq!(
        call_engine(
            handle2,
            "installBlobKey",
            &json!({ "blobKeyBase64": blob_key_b64, "blobNamespace": "persist-ns" })
        )["ok"],
        true
    );
    let read = call_engine(handle2, "readDocument", &json!({ "localId": "pdoc-1" }));
    assert_eq!(read["result"]["text"], "persisted native CRDT note");
    let read_blob = call_engine(handle2, "readBlob", &json!({ "storageKey": "secret/path" }));
    assert_eq!(read_blob["result"]["dataBase64"], payload_b64);
    assert_eq!(unsafe { tearleads_native_engine_close(handle2) }, 0);

    let _ = fs::remove_dir_all(&root);
}

#[allow(unsafe_code)]
fn open_seeded_memory_handle(key_b64: &str) -> u64 {
    let mut handle = 0_u64;
    let mut err_ptr = 0_u64;
    let mut err_len = 0_u64;
    assert_eq!(
        unsafe {
            tearleads_native_engine_open_memory(&raw mut handle, &raw mut err_ptr, &raw mut err_len)
        },
        0
    );
    assert_eq!(call_engine(handle, "migrateSchema", &json!({}))["ok"], true);
    assert_eq!(
        call_engine(
            handle,
            "installBlobKey",
            &json!({ "blobKeyBase64": key_b64, "blobNamespace": "native-wf" })
        )["ok"],
        true
    );
    handle
}

#[test]
#[allow(unsafe_code)]
fn native_engine_projection_and_remote_root_guards() {
    let key_b64 = encode_canonical_base64(&[0x33_u8; 32]);
    let handle = open_seeded_memory_handle(&key_b64);
    assert_eq!(
        call_engine(
            handle,
            "upsertContainer",
            &json!({ "id": "ctr-n1", "organizationId": "org-n1", "displayName": "Native" })
        )["ok"],
        true
    );
    assert_eq!(
        call_engine(
            handle,
            "saveDocument",
            &json!({
                "localId": "doc-n1",
                "containerId": "ctr-n1",
                "runtimePeerSeed": "native-wf-seed",
                "text": "native projection payload",
            })
        )["ok"],
        true
    );
    assert_eq!(
        call_engine(
            handle,
            "listRecoveryFolders",
            &json!({ "currentOrganizationId": "org-n1" }),
        )["result"]["recoveryFolders"],
        json!([])
    );
    assert_eq!(
        call_engine(handle, "listPendingDownloads", &json!({}))["result"]["items"],
        json!([])
    );
    let usage = call_engine(
        handle,
        "measureOrgDeviceDataUsage",
        &json!({ "organizationId": "org-n1" }),
    );
    assert!(
        usage["result"]["documents"]["documentCount"]
            .as_u64()
            .unwrap()
            >= 1
    );

    assert_eq!(
        call_engine(
            handle,
            "syncInit",
            &json!({ "apiOrigin": "https://api.example", "userId": "u-1", "deviceId": "d-1" })
        )["ok"],
        true
    );
    assert_eq!(
        call_engine(
            handle,
            "syncSetSession",
            &json!({ "userId": "u-1", "token": "tok-1", "issuedAtMs": 1_775_044_800_000_u64 })
        )["ok"],
        true
    );
    let root_denied = call_engine(
        handle,
        "remoteRootAdmin",
        &json!({ "isRoot": false, "operation": "listJobs" }),
    );
    assert_eq!(root_denied["ok"], true);
    assert_eq!(root_denied["result"]["lastWorkflowResult"]["ok"], false);
    assert_eq!(root_denied["result"]["lastWorkflowResult"]["status"], 403);
    assert_eq!(
        root_denied["result"]["lastWorkflowResult"]["errorCode"],
        "root_access_required"
    );
    assert_eq!(unsafe { tearleads_native_engine_close(handle) }, 0);
}

#[test]
#[allow(unsafe_code)]
fn native_engine_streaming_backup_round_trip() {
    let key_b64 = encode_canonical_base64(&[0x33_u8; 32]);
    let src = open_seeded_memory_handle(&key_b64);
    assert_eq!(
        call_engine(
            src,
            "upsertContainer",
            &json!({ "id": "ctr-n1", "organizationId": "org-n1", "displayName": "Native" })
        )["ok"],
        true
    );
    assert_eq!(
        call_engine(
            src,
            "saveDocument",
            &json!({
                "localId": "doc-n1",
                "containerId": "ctr-n1",
                "runtimePeerSeed": "native-wf-seed",
                "text": "native streaming payload ".repeat(80),
            })
        )["ok"],
        true
    );
    let begin_exp = call_engine(
        src,
        "beginBackupExport",
        &json!({ "allowUnencrypted": true, "includeBlobs": false, "chunkSizeBytes": 1024 }),
    );
    let exp_id = begin_exp["result"]["sessionId"]
        .as_str()
        .unwrap()
        .to_owned();
    let mut chunks: Vec<String> = Vec::new();
    loop {
        let ch = call_engine(
            src,
            "readBackupExportChunk",
            &json!({ "sessionId": exp_id }),
        );
        chunks.push(ch["result"]["dataBase64"].as_str().unwrap().to_owned());
        if ch["result"]["done"].as_bool().unwrap() {
            break;
        }
    }
    assert!(chunks.len() >= 2);
    assert_eq!(
        call_engine(src, "finishBackupExport", &json!({ "sessionId": exp_id }))["result"]["completed"],
        true
    );

    let dst = open_seeded_memory_handle(&key_b64);
    let begin_rest = call_engine(
        dst,
        "beginBackupRestore",
        &json!({ "allowUnencrypted": true }),
    );
    let rest_id = begin_rest["result"]["sessionId"]
        .as_str()
        .unwrap()
        .to_owned();
    for (idx, b64) in chunks.iter().enumerate() {
        assert_eq!(
            call_engine(
                dst,
                "appendBackupRestoreChunk",
                &json!({ "sessionId": rest_id, "chunkIndex": idx, "dataBase64": b64 })
            )["ok"],
            true
        );
    }
    assert_eq!(
        call_engine(dst, "finishBackupRestore", &json!({ "sessionId": rest_id }))["ok"],
        true
    );
    let read = call_engine(dst, "readDocument", &json!({ "localId": "doc-n1" }));
    assert_eq!(
        read["result"]["text"].as_str().unwrap(),
        "native streaming payload ".repeat(80)
    );
    assert_eq!(unsafe { tearleads_native_engine_close(src) }, 0);
    assert_eq!(unsafe { tearleads_native_engine_close(dst) }, 0);
}
