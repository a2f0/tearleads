#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_engine::sync::hex_lower;
use tearleads_viewmodels::slice::SliceId;

use crate::commands::dispatch_engine_command_with_state;
use crate::session_state::WasmEngineState;
use crate::test_host::NativeCallbackHost;

fn call_state(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    method: &str,
    params: &Value,
) -> Value {
    let req = serde_json::to_vec(&json!({ "method": method, "params": params })).unwrap();
    let resp = dispatch_engine_command_with_state(host, state, &req);
    serde_json::from_slice(&resp).unwrap()
}

fn call_ok(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    method: &str,
    params: &Value,
) -> Value {
    let val = call_state(host, state, method, params);
    assert_eq!(val["ok"], true, "expected {method} ok, got {val}");
    val
}

fn revision_map(host: &NativeCallbackHost, state: &mut WasmEngineState) -> Vec<(String, u64)> {
    let res = call_ok(host, state, "listSliceRevisions", &json!({}));
    res["result"]["revisions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| {
            (
                entry["slice"].as_str().unwrap().to_owned(),
                entry["revision"].as_u64().unwrap(),
            )
        })
        .collect()
}

fn seed_host_with_blob(blob_key_b64: &str) -> (NativeCallbackHost, WasmEngineState) {
    let host = NativeCallbackHost::open_memory().unwrap();
    let mut state = WasmEngineState::new();
    let _ = call_ok(&host, &mut state, "migrateSchema", &json!({}));
    let _ = call_ok(
        &host,
        &mut state,
        "installBlobKey",
        &json!({ "blobKeyBase64": blob_key_b64, "blobNamespace": "stream-ns" }),
    );
    let _ = call_ok(
        &host,
        &mut state,
        "upsertContainer",
        &json!({ "id": "ctr-s1", "organizationId": "org-s1", "displayName": "Archive" }),
    );
    let blob_payload = vec![0xA5_u8; 3_000];
    let blob_sha = hex_lower(&sha256_bytes(&blob_payload));
    let _ = call_ok(
        &host,
        &mut state,
        "writeBlob",
        &json!({
            "storageKey": "attachments/doc-s1/bin",
            "dataBase64": encode_canonical_base64(&blob_payload),
        }),
    );
    let _ = call_ok(
        &host,
        &mut state,
        "saveDocument",
        &json!({
            "localId": "doc-s1",
            "containerId": "ctr-s1",
            "runtimePeerSeed": "seed-stream-1",
            "text": "streaming backup payload ".repeat(120),
            "attachments": [{
                "slotId": "slot-1",
                "storageKey": "attachments/doc-s1/bin",
                "blobId": "blob-s1",
                "name": "payload.bin",
                "mimeType": "application/octet-stream",
                "byteLength": blob_payload.len(),
                "contentSha256": blob_sha,
            }],
        }),
    );
    (host, state)
}

fn export_all_chunks(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    password: &str,
) -> (Vec<Vec<u8>>, u64) {
    let rejected = call_state(
        host,
        state,
        "beginBackupExport",
        &json!({ "includeBlobs": true }),
    );
    assert_eq!(rejected["ok"], false);
    assert_eq!(rejected["code"], "invalid_params");

    let bad_kdf = call_state(
        host,
        state,
        "beginBackupExport",
        &json!({
            "password": password,
            "kdfIterations": 1,
            "includeBlobs": true,
        }),
    );
    assert_eq!(bad_kdf["ok"], false);
    assert_eq!(bad_kdf["code"], "backup_error");

    let begin = call_ok(
        host,
        state,
        "beginBackupExport",
        &json!({
            "password": password,
            "kdfIterations": 100_000,
            "includeBlobs": true,
            "chunkSizeBytes": 1024,
        }),
    );
    let export_id = begin["result"]["sessionId"].as_str().unwrap().to_owned();
    let total_bytes = begin["result"]["totalBytes"].as_u64().unwrap();
    let chunk_count = begin["result"]["chunkCount"].as_u64().unwrap();
    assert!(
        chunk_count >= 2,
        "expected multi-chunk export, got {chunk_count}"
    );
    assert!(begin["result"]["blobCount"].as_u64().unwrap() >= 1);

    let has_staged_export_chunks = |h: &NativeCallbackHost| {
        h.blobs
            .borrow()
            .keys()
            .any(|k| k.starts_with("tearleads-backup-stream:export:"))
    };
    assert!(
        has_staged_export_chunks(host),
        "staged export chunks must exist before reading/finishing"
    );

    let mut chunks: Vec<Vec<u8>> = Vec::new();
    let mut accumulated = 0_u64;
    loop {
        let idx = chunks.len();
        let read = call_ok(
            host,
            state,
            "readBackupExportChunk",
            &json!({ "sessionId": export_id, "chunkIndex": idx }),
        );
        // Verify idempotent re-read of the just-read chunk succeeds (lost-reply safety).
        let reread = call_ok(
            host,
            state,
            "readBackupExportChunk",
            &json!({ "sessionId": export_id, "chunkIndex": idx }),
        );
        assert_eq!(reread["result"]["dataBase64"], read["result"]["dataBase64"]);
        assert_eq!(reread["result"]["bytesRead"], read["result"]["bytesRead"]);

        let bytes = decode_canonical_base64(read["result"]["dataBase64"].as_str().unwrap())
            .expect("valid base64");
        assert_eq!(
            u64::try_from(bytes.len()).unwrap(),
            read["result"]["byteLength"].as_u64().unwrap()
        );
        accumulated += u64::try_from(bytes.len()).unwrap();
        assert_eq!(read["result"]["bytesRead"].as_u64().unwrap(), accumulated);
        chunks.push(bytes);
        if read["result"]["done"].as_bool().unwrap() {
            break;
        }
    }
    assert_eq!(accumulated, total_bytes);
    assert_eq!(u64::try_from(chunks.len()).unwrap(), chunk_count);

    let finished_export = call_ok(
        host,
        state,
        "finishBackupExport",
        &json!({ "sessionId": export_id }),
    );
    assert_eq!(finished_export["result"]["completed"], true);
    assert_eq!(
        finished_export["result"]["bytesRead"].as_u64().unwrap(),
        total_bytes
    );
    assert!(
        !has_staged_export_chunks(host),
        "staged export chunks must be cleaned up after finishBackupExport"
    );
    (chunks, total_bytes)
}

fn seed_restore_target_with_open_session(
    blob_key_b64: &str,
) -> (NativeCallbackHost, WasmEngineState) {
    let dst_host = NativeCallbackHost::open_memory().unwrap();
    let mut dst_state = WasmEngineState::new();
    let _ = call_ok(&dst_host, &mut dst_state, "migrateSchema", &json!({}));
    let _ = call_ok(
        &dst_host,
        &mut dst_state,
        "installBlobKey",
        &json!({ "blobKeyBase64": blob_key_b64, "blobNamespace": "stream-ns" }),
    );
    let _ = call_ok(
        &dst_host,
        &mut dst_state,
        "saveDocument",
        &json!({
            "localId": "pre-restore-doc",
            "containerId": "ctr-old",
            "runtimePeerSeed": "seed-old",
            "text": "stale content"
        }),
    );
    let _ = call_ok(
        &dst_host,
        &mut dst_state,
        "openDocumentSession",
        &json!({ "localId": "pre-restore-doc", "runtimePeerSeed": "seed-old" }),
    );
    assert!(!dst_state.editing_sessions.is_empty());
    (dst_host, dst_state)
}

#[test]
fn streaming_encrypted_backup_round_trip_restores_data_bumps_all_slices_and_clears_sessions() {
    let blob_key_b64 = encode_canonical_base64(&[0x42_u8; 32]);
    let (src_host, mut src_state) = seed_host_with_blob(&blob_key_b64);
    let (chunks, total_bytes) =
        export_all_chunks(&src_host, &mut src_state, "correct horse battery staple");
    let (dst_host, mut dst_state) = seed_restore_target_with_open_session(&blob_key_b64);

    let revs_before_begin = revision_map(&dst_host, &mut dst_state);
    let begin_restore = call_ok(
        &dst_host,
        &mut dst_state,
        "beginBackupRestore",
        &json!({
            "password": "correct horse battery staple",
            "totalBytes": total_bytes,
        }),
    );
    let restore_id = begin_restore["result"]["sessionId"]
        .as_str()
        .unwrap()
        .to_owned();

    // Out-of-order chunkIndex must be rejected.
    let bad_idx = call_state(
        &dst_host,
        &mut dst_state,
        "appendBackupRestoreChunk",
        &json!({
            "sessionId": restore_id,
            "chunkIndex": 5,
            "dataBase64": encode_canonical_base64(&chunks[0]),
        }),
    );
    assert_eq!(bad_idx["ok"], false);
    assert_eq!(bad_idx["code"], "invalid_params");

    for (idx, chunk) in chunks.iter().enumerate() {
        let appended = call_ok(
            &dst_host,
            &mut dst_state,
            "appendBackupRestoreChunk",
            &json!({
                "sessionId": restore_id,
                "chunkIndex": idx,
                "dataBase64": encode_canonical_base64(chunk),
            }),
        );
        assert_eq!(
            appended["result"]["chunkIndex"].as_u64().unwrap(),
            u64::try_from(idx).unwrap()
        );
    }

    // Read-only / staging restore steps do not bump slice revisions yet.
    assert_eq!(revision_map(&dst_host, &mut dst_state), revs_before_begin);

    let restored = call_ok(
        &dst_host,
        &mut dst_state,
        "finishBackupRestore",
        &json!({ "sessionId": restore_id }),
    );
    assert!(restored["result"]["rowCount"].as_u64().unwrap() > 0);
    assert!(restored["result"]["restoredBlobCount"].as_u64().unwrap() >= 1);

    let revs_after = revision_map(&dst_host, &mut dst_state);
    assert_eq!(revs_after.len(), SliceId::ALL.len());
    for ((slice_a, before), (slice_b, after)) in revs_before_begin.iter().zip(revs_after.iter()) {
        assert_eq!(slice_a, slice_b);
        assert!(after > before, "slice {slice_a} should bump on restore");
    }
    assert!(dst_state.editing_sessions.is_empty());

    let doc = call_ok(
        &dst_host,
        &mut dst_state,
        "readDocument",
        &json!({ "localId": "doc-s1" }),
    );
    assert_eq!(
        doc["result"]["text"].as_str().unwrap(),
        "streaming backup payload ".repeat(120)
    );
    let blob = call_ok(
        &dst_host,
        &mut dst_state,
        "readBlob",
        &json!({ "storageKey": "attachments/doc-s1/bin" }),
    );
    assert_eq!(
        decode_canonical_base64(blob["result"]["dataBase64"].as_str().unwrap()).unwrap(),
        vec![0xA5_u8; 3_000]
    );
}

fn has_staged_stream_chunks(host: &NativeCallbackHost) -> bool {
    host.blobs
        .borrow()
        .keys()
        .any(|k| k.starts_with("tearleads-backup-stream:"))
}

#[test]
fn abort_and_clear_session_remove_staged_backup_chunks_and_validate_total_bytes() {
    let blob_key_b64 = encode_canonical_base64(&[0x77_u8; 32]);
    let (host, mut state) = seed_host_with_blob(&blob_key_b64);

    // Start an unencrypted export, verify staged chunks exist, then abort and verify cleanup.
    let exp = call_ok(
        &host,
        &mut state,
        "beginBackupExport",
        &json!({ "allowUnencrypted": true, "includeBlobs": false, "chunkSizeBytes": 1024 }),
    );
    let exp_id = exp["result"]["sessionId"].as_str().unwrap().to_owned();
    assert!(state.backup_sessions.sessions.contains_key(&exp_id));
    assert!(has_staged_stream_chunks(&host));

    let aborted = call_ok(
        &host,
        &mut state,
        "abortBackupSession",
        &json!({ "sessionId": exp_id }),
    );
    assert_eq!(aborted["result"]["aborted"], true);
    assert!(!state.backup_sessions.sessions.contains_key(&exp_id));
    assert!(!has_staged_stream_chunks(&host));

    // Aborting again returns aborted: false (idempotent).
    let aborted_again = call_ok(
        &host,
        &mut state,
        "abortBackupSession",
        &json!({ "sessionId": exp_id }),
    );
    assert_eq!(aborted_again["result"]["aborted"], false);

    // Restore session with wrong expected totalBytes fails cleanly while keeping staged chunks
    // intact for retry or explicit abort.
    let rest = call_ok(
        &host,
        &mut state,
        "beginBackupRestore",
        &json!({ "allowUnencrypted": true, "totalBytes": 9999 }),
    );
    let rest_id = rest["result"]["sessionId"].as_str().unwrap().to_owned();
    let _ = call_ok(
        &host,
        &mut state,
        "appendBackupRestoreChunk",
        &json!({ "sessionId": rest_id, "dataBase64": encode_canonical_base64(b"short") }),
    );
    let mismatch = call_state(
        &host,
        &mut state,
        "finishBackupRestore",
        &json!({ "sessionId": rest_id }),
    );
    assert_eq!(mismatch["ok"], false);
    assert_eq!(mismatch["code"], "invalid_params");
    assert!(state.backup_sessions.sessions.contains_key(&rest_id));
    let _ = call_ok(
        &host,
        &mut state,
        "abortBackupSession",
        &json!({ "sessionId": rest_id }),
    );
    assert!(!state.backup_sessions.sessions.contains_key(&rest_id));

    // Active restore session is cleaned up by clearSession.
    let active_restore = call_ok(
        &host,
        &mut state,
        "beginBackupRestore",
        &json!({ "allowUnencrypted": true }),
    );
    let active_restore_id = active_restore["result"]["sessionId"]
        .as_str()
        .unwrap()
        .to_owned();
    let _ = call_ok(
        &host,
        &mut state,
        "appendBackupRestoreChunk",
        &json!({ "sessionId": active_restore_id, "dataBase64": encode_canonical_base64(b"staged-chunk") }),
    );
    assert!(has_staged_stream_chunks(&host));
    let _ = call_ok(&host, &mut state, "clearSession", &json!({}));
    assert!(state.backup_sessions.sessions.is_empty());
    assert!(
        !has_staged_stream_chunks(&host),
        "clearSession must delete staged backup chunks"
    );
}

#[test]
fn migrate_schema_sweeps_orphaned_backup_stream_chunks_and_enforces_size_cap() {
    let blob_key_b64 = encode_canonical_base64(&[0x78_u8; 32]);
    let (host, mut state) = seed_host_with_blob(&blob_key_b64);

    // Combining password + allowUnencrypted: true and exceeding 4 GiB cap are rejected.
    for (method, params) in [
        (
            "beginBackupExport",
            json!({ "password": "pw", "allowUnencrypted": true }),
        ),
        (
            "beginBackupRestore",
            json!({ "allowUnencrypted": true, "totalBytes": 5_000_000_000_u64 }),
        ),
    ] {
        let err = call_state(&host, &mut state, method, &params);
        assert_eq!(err["ok"], false);
        assert_eq!(err["code"], "invalid_params");
    }

    // Stage export and restore chunks (including idempotent retry of chunk 0), then simulate crash.
    let _ = call_ok(
        &host,
        &mut state,
        "beginBackupExport",
        &json!({ "allowUnencrypted": true, "includeBlobs": false, "chunkSizeBytes": 1024 }),
    );
    let rest = call_ok(
        &host,
        &mut state,
        "beginBackupRestore",
        &json!({ "allowUnencrypted": true }),
    );
    let rest_id = rest["result"]["sessionId"].as_str().unwrap().to_owned();
    let chunk_b64 = encode_canonical_base64(b"orphan-chunk");
    let app0 = call_ok(
        &host,
        &mut state,
        "appendBackupRestoreChunk",
        &json!({ "sessionId": rest_id, "chunkIndex": 0, "dataBase64": chunk_b64 }),
    );
    let retry0 = call_ok(
        &host,
        &mut state,
        "appendBackupRestoreChunk",
        &json!({ "sessionId": rest_id, "chunkIndex": 0, "dataBase64": chunk_b64 }),
    );
    assert_eq!(retry0["result"], app0["result"]);
    assert!(has_staged_stream_chunks(&host));
    drop(state);

    // Fresh engine state opening against the same persistent host sweeps orphans on migrateSchema.
    let mut fresh = WasmEngineState::new();
    let _ = call_ok(&host, &mut fresh, "migrateSchema", &json!({}));
    assert!(
        !has_staged_stream_chunks(&host),
        "migrateSchema must sweep orphaned staged backup chunks after a crash"
    );
}
