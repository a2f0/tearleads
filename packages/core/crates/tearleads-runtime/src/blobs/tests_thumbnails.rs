#![allow(clippy::unwrap_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{BulkCryptoPort as _, PortError};
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_engine::blobs::{BlobError, PureRustBulkCrypto};
use tearleads_engine::sync::hex_lower;

use crate::blobs::commands_thumbnails::clear_blob_thumbnails_core;
use crate::host_bridge::EngineHostCallbacks;
use crate::queries::tests_query_ops::call_ok;
use crate::session_state::WasmEngineState;
use crate::test_host::NativeCallbackHost;

fn seed_doc_with_blobs(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    local_id: &str,
    attachments: &[(
        /* slot */ &str,
        /* key */ &str,
        /* sha */ &str,
    )],
) {
    let items: Vec<Value> = attachments
        .iter()
        .map(|(slot, key, sha)| {
            json!({
                "slotId": slot,
                "storageKey": key,
                "name": format!("{key}.png"),
                "mimeType": "image/png",
                "byteLength": 5,
                "contentSha256": sha,
            })
        })
        .collect();
    let _ = call_ok(
        host,
        state,
        "saveDocument",
        &json!({
            "localId": local_id,
            "containerId": "ctr-1",
            "runtimePeerSeed": "seed-1",
            "text": local_id,
            "attachments": items,
        }),
    );
}

#[test]
fn delete_document_purge_blobs_removes_unreferenced_thumbnails_only() {
    let host = NativeCallbackHost::open_memory().unwrap();
    let mut state = WasmEngineState::new();
    let _ = call_ok(&host, &mut state, "migrateSchema", &json!({}));
    let _ = call_ok(
        &host,
        &mut state,
        "installBlobKey",
        &json!({
            "blobKeyBase64": encode_canonical_base64(&[0x51_u8; 32]),
            "blobNamespace": "ns-doc-del-thumb",
            "allowLocalSeeding": false,
        }),
    );
    let _ = call_ok(
        &host,
        &mut state,
        "upsertContainer",
        &json!({ "id": "ctr-1", "organizationId": "org-1", "displayName": "Root" }),
    );
    let sha_a = hex_lower(&PureRustBulkCrypto.sha256(b"img-a"));
    let sha_b = hex_lower(&PureRustBulkCrypto.sha256(b"img-b"));
    for (key, bytes) in [
        ("blob-sole", b"img-a".as_slice()),
        ("blob-sole@small", b"sm-a".as_slice()),
        ("blob-sole@large", b"lg-a".as_slice()),
        ("blob-shared", b"img-b".as_slice()),
        ("blob-shared@small", b"sm-b".as_slice()),
        ("blob-shared@large", b"lg-b".as_slice()),
    ] {
        let _ = call_ok(
            &host,
            &mut state,
            "writeBlob",
            &json!({ "storageKey": key, "dataBase64": encode_canonical_base64(bytes) }),
        );
    }
    for key in ["blob-sole", "blob-shared"] {
        let _ = call_ok(
            &host,
            &mut state,
            "recordBlobThumbnail",
            &json!({
                "storageKey": key,
                "status": "ready",
                "mimeType": "image/webp",
                "rendererVersion": 1,
            }),
        );
    }
    seed_doc_with_blobs(
        &host,
        &mut state,
        "doc-del",
        &[("s1", "blob-sole", &sha_a), ("s2", "blob-shared", &sha_b)],
    );
    seed_doc_with_blobs(
        &host,
        &mut state,
        "doc-keep",
        &[("s2", "blob-shared", &sha_b)],
    );

    let res = call_ok(
        &host,
        &mut state,
        "deleteDocument",
        &json!({ "localId": "doc-del", "force": true, "purgeBlobs": true }),
    );
    assert_eq!(res["purgedBlobCount"], 1);

    for key in ["blob-sole", "blob-sole@small", "blob-sole@large"] {
        assert!(
            call_ok(&host, &mut state, "readBlob", &json!({ "storageKey": key }))["dataBase64"]
                .is_null(),
            "expected {key} to be purged"
        );
    }
    assert!(
        call_ok(
            &host,
            &mut state,
            "getBlobThumbnail",
            &json!({ "storageKey": "blob-sole" })
        )["thumbnail"]
            .is_null()
    );
    for key in ["blob-shared", "blob-shared@small", "blob-shared@large"] {
        assert!(
            call_ok(&host, &mut state, "readBlob", &json!({ "storageKey": key }))["dataBase64"]
                .is_string(),
            "expected {key} to remain"
        );
    }
    assert_eq!(
        call_ok(
            &host,
            &mut state,
            "getBlobThumbnail",
            &json!({ "storageKey": "blob-shared" })
        )["thumbnail"]["status"],
        "ready"
    );
}

#[test]
fn clear_blob_thumbnails_keeps_non_ready_row_when_blob_delete_fails() {
    struct FailingDeleteHost(NativeCallbackHost);
    impl EngineHostCallbacks for FailingDeleteHost {
        fn now_ms(&self) -> u64 {
            self.0.now_ms()
        }
        fn fill_random(&self, dst: &mut [u8]) -> Result<(), PortError> {
            self.0.fill_random(dst)
        }
        fn exec_sql_direct(
            &self,
            query: &tearleads_client::ports::SqlQuery,
        ) -> Result<tearleads_client::ports::SqlQueryResult, PortError> {
            self.0.exec_sql_direct(query)
        }
        fn read_blob_direct(&self, storage_key: &str) -> Result<Option<Vec<u8>>, BlobError> {
            self.0.read_blob_direct(storage_key)
        }
        fn write_blob_direct(&self, storage_key: &str, bytes: &[u8]) -> Result<(), BlobError> {
            self.0.write_blob_direct(storage_key, bytes)
        }
        fn delete_blob_direct(&self, _storage_key: &str) -> Result<(), BlobError> {
            Err(BlobError::Io("disk busy".to_owned()))
        }
    }

    let inner = NativeCallbackHost::open_memory().unwrap();
    let mut state = WasmEngineState::new();
    let _ = call_ok(&inner, &mut state, "migrateSchema", &json!({}));
    let _ = call_ok(
        &inner,
        &mut state,
        "installBlobKey",
        &json!({
            "blobKeyBase64": encode_canonical_base64(&[0x52_u8; 32]),
            "blobNamespace": "ns-fail-del",
            "allowLocalSeeding": false,
        }),
    );
    let _ = call_ok(
        &inner,
        &mut state,
        "recordBlobThumbnail",
        &json!({
            "storageKey": "blob-fail",
            "status": "ready",
            "mimeType": "image/webp",
            "rendererVersion": 1,
        }),
    );

    let failing = FailingDeleteHost(inner);
    let outcome = clear_blob_thumbnails_core(&failing);
    assert!(outcome.changed);
    let err = outcome.result.unwrap_err();
    assert!(err.1.contains("disk busy"));

    // Row stays tracked as non-ready (never left `ready`, never dropped while files remain).
    let thumb = call_ok(
        &failing.0,
        &mut state,
        "getBlobThumbnail",
        &json!({ "storageKey": "blob-fail" }),
    );
    assert_eq!(thumb["thumbnail"]["status"], "retryable");
}

#[test]
fn clear_blob_thumbnails_deletes_files_even_without_installed_blob_key() {
    let host = NativeCallbackHost::open_memory().unwrap();
    let mut state = WasmEngineState::new();
    let _ = call_ok(&host, &mut state, "migrateSchema", &json!({}));
    host.write_blob_direct("blob-nokey@small", b"sm").unwrap();
    host.write_blob_direct("blob-nokey@large", b"lg").unwrap();
    let _ = call_ok(
        &host,
        &mut state,
        "recordBlobThumbnail",
        &json!({
            "storageKey": "blob-nokey",
            "status": "ready",
            "mimeType": "image/webp",
            "rendererVersion": 1,
        }),
    );

    // No blob key installed on `state`, yet clear still deletes both files and the row.
    let outcome = clear_blob_thumbnails_core(&host);
    assert!(outcome.changed);
    assert_eq!(outcome.result.unwrap(), 1);
    assert_eq!(host.read_blob_direct("blob-nokey@small").unwrap(), None);
    assert_eq!(host.read_blob_direct("blob-nokey@large").unwrap(), None);
}
