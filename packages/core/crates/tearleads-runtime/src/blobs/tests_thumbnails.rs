#![allow(clippy::unwrap_used, clippy::indexing_slicing)]

use tearleads_client::ports::{BulkCryptoPort as _, PortError};
use tearleads_engine::blobs::{BlobError, PureRustBulkCrypto};
use tearleads_engine::sync::hex_lower;
use tearleads_proto::engine::v1 as pb;

use crate::blobs::commands_thumbnails::clear_blob_thumbnails_core;
use crate::host_bridge::EngineHostCallbacks;
use crate::session_state::WasmEngineState;
use crate::test_host::{
    NativeCallbackHost, attachment_input_proto, delete_document_proto, get_blob_thumbnail_proto,
    install_blob_key_proto, read_blob_proto, record_blob_thumbnail_proto, save_doc_proto_req,
    save_document_proto, setup_migrated_host, upsert_container_proto, write_blob_proto,
};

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
    let mut req = save_doc_proto_req(
        local_id,
        "seed-1",
        Some("ctr-1"),
        None,
        None,
        Some(local_id),
    );
    req.attachments = attachments
        .iter()
        .map(|(slot, key, sha)| {
            let name = format!("{key}.png");
            attachment_input_proto(slot, Some(key), None, &name, Some("image/png"), 5, sha)
        })
        .collect();
    let _ = save_document_proto(host, state, &req);
}

#[test]
fn delete_document_purge_blobs_removes_unreferenced_thumbnails_only() {
    let (host, mut state) = setup_migrated_host();
    install_blob_key_proto(&host, &mut state, &[0x51_u8; 32], "ns-doc-del-thumb");
    upsert_container_proto(&host, &mut state, "ctr-1", "org-1", Some("Root"));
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
        write_blob_proto(&host, &mut state, key, bytes);
    }
    for key in ["blob-sole", "blob-shared"] {
        let _ = record_blob_thumbnail_proto(
            &host,
            &mut state,
            key,
            pb::BlobThumbnailStatus::Ready,
            Some("image/webp"),
            Some(1),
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

    let res = delete_document_proto(&host, &mut state, "doc-del", true, true);
    assert_eq!(res.purged_blob_count, 1);

    for key in ["blob-sole", "blob-sole@small", "blob-sole@large"] {
        assert!(
            read_blob_proto(&host, &mut state, key).is_none(),
            "expected {key} to be purged"
        );
    }
    assert!(get_blob_thumbnail_proto(&host, &mut state, "blob-sole").is_none());
    for key in ["blob-shared", "blob-shared@small", "blob-shared@large"] {
        assert!(
            read_blob_proto(&host, &mut state, key).is_some(),
            "expected {key} to remain"
        );
    }
    assert_eq!(
        get_blob_thumbnail_proto(&host, &mut state, "blob-shared")
            .unwrap()
            .status,
        i32::from(pb::BlobThumbnailStatus::Ready)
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

    let (inner, mut state) = setup_migrated_host();
    install_blob_key_proto(&inner, &mut state, &[0x52_u8; 32], "ns-fail-del");
    let _ = record_blob_thumbnail_proto(
        &inner,
        &mut state,
        "blob-fail",
        pb::BlobThumbnailStatus::Ready,
        Some("image/webp"),
        Some(1),
    );

    let failing = FailingDeleteHost(inner);
    let outcome = clear_blob_thumbnails_core(&failing);
    assert!(outcome.changed);
    let err = outcome.result.unwrap_err();
    assert!(err.1.contains("disk busy"));

    // Row stays tracked as non-ready (never left `ready`, never dropped while files remain).
    assert_eq!(
        get_blob_thumbnail_proto(&failing.0, &mut state, "blob-fail")
            .unwrap()
            .status,
        i32::from(pb::BlobThumbnailStatus::Retryable)
    );
}

#[test]
fn clear_blob_thumbnails_deletes_files_even_without_installed_blob_key() {
    let (host, mut state) = setup_migrated_host();
    host.write_blob_direct("blob-nokey@small", b"sm").unwrap();
    host.write_blob_direct("blob-nokey@large", b"lg").unwrap();
    let _ = record_blob_thumbnail_proto(
        &host,
        &mut state,
        "blob-nokey",
        pb::BlobThumbnailStatus::Ready,
        Some("image/webp"),
        Some(1),
    );

    // No blob key installed on `state`, yet clear still deletes both files and the row.
    let outcome = clear_blob_thumbnails_core(&host);
    assert!(outcome.changed);
    assert_eq!(outcome.result.unwrap(), 1);
    assert_eq!(host.read_blob_direct("blob-nokey@small").unwrap(), None);
    assert_eq!(host.read_blob_direct("blob-nokey@large").unwrap(), None);
}
