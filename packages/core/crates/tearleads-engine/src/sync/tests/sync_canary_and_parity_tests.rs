#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::sync::atomic::{AtomicUsize, Ordering};

use serde_json::{Value, json};
use tearleads_client::ports::{
    BulkCryptoBackend, BulkCryptoPort, PortError, SqlQuery, SqlValue, StoragePort,
};
use tearleads_client::repos::verdicts::list_final_void_update_ids;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};

use super::sync_document_voids_tests::{
    make_valid_note_update_bytes, test_doc_lane_item, test_lane_page_resp,
};
use super::sync_transport_tests::{ScriptedHttp, authed_client, json_resp};
use super::written_document::WrittenDocument;
use crate::blobs::PureRustBulkCrypto;
use crate::sync::SyncError;
use crate::sync::containers::crawl_container_document_lane;
use crate::sync::document_pull::DOCUMENT_VERDICT_JUDGE;
use crate::sync::projections::fetch_document_dek_log;
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db};

struct AlwaysRefuseCryptoPort;

impl BulkCryptoPort for AlwaysRefuseCryptoPort {
    fn backend(&self) -> BulkCryptoBackend {
        PureRustBulkCrypto.backend()
    }

    fn aes_256_gcm_seal(
        &self,
        k: &[u8],
        iv: &[u8],
        aad: &[u8],
        pt: &[u8],
    ) -> Result<Vec<u8>, PortError> {
        PureRustBulkCrypto.aes_256_gcm_seal(k, iv, aad, pt)
    }

    fn aes_256_gcm_open(
        &self,
        _: &[u8],
        _: &[u8],
        _: &[u8],
        _: &[u8],
    ) -> Result<Vec<u8>, PortError> {
        Err(PortError::CryptoFailed(
            "flaky engine refused all opens".to_owned(),
        ))
    }

    fn sha256(&self, input: &[u8]) -> [u8; 32] {
        sha256_bytes(input)
    }
}

struct FailFirstOpenCryptoPort(AtomicUsize);

impl BulkCryptoPort for FailFirstOpenCryptoPort {
    fn backend(&self) -> BulkCryptoBackend {
        PureRustBulkCrypto.backend()
    }

    fn aes_256_gcm_seal(
        &self,
        k: &[u8],
        iv: &[u8],
        aad: &[u8],
        pt: &[u8],
    ) -> Result<Vec<u8>, PortError> {
        PureRustBulkCrypto.aes_256_gcm_seal(k, iv, aad, pt)
    }

    fn aes_256_gcm_open(
        &self,
        k: &[u8],
        iv: &[u8],
        aad: &[u8],
        ct: &[u8],
    ) -> Result<Vec<u8>, PortError> {
        if self.0.fetch_add(1, Ordering::SeqCst) == 0 {
            return Err(PortError::CryptoFailed(
                "transient first refusal".to_owned(),
            ));
        }
        PureRustBulkCrypto.aes_256_gcm_open(k, iv, aad, ct)
    }

    fn sha256(&self, input: &[u8]) -> [u8; 32] {
        sha256_bytes(input)
    }
}

#[test]
fn malformed_envelope_and_failing_canary_never_void_while_confirmed_aead_refusal_voids() {
    let dir = TempTestDir::new("canary-and-envelope-parity");
    let mut db = open_chacha_db(&dir, "canary.db", 0x6d);
    let mut doc = WrittenDocument::new("doc-can", 0x6d);
    let update_id = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    let payload = make_valid_note_update_bytes();
    let now_iso = "2026-04-01T00:00:01Z";

    // 1. Malformed envelope signed by authorized writer (`encrypted_record`) -> non-void error!
    let u_bad_env = doc.seal_with(update_id, &payload, |env| {
        env["format"] = json!("wrong.format");
    });
    let bad_env_err = doc
        .pull(&mut db, &doc.page("0/1", vec![u_bad_env]), "loc-1", now_iso)
        .unwrap_err();
    assert!(
        matches!(bad_env_err, SyncError::Crypto(ref m) if m.contains("encryptedData header")),
        "expected non-void encrypted_record Crypto error, got {bad_env_err:?}"
    );

    // 2. Always-refusing runtime fails record-sized canary (`decrypt_runtime`) -> non-void error!
    let u_good = doc.seal(update_id, &payload);
    let good_resp = doc.page("0/1", vec![u_good.clone()]);
    assert!(matches!(
        doc.pull_through(
            &AlwaysRefuseCryptoPort,
            &mut db,
            &good_resp,
            "loc-2",
            now_iso
        ),
        Err(SyncError::Port(PortError::CryptoFailed(_)))
    ));
    assert_eq!(
        list_final_void_update_ids(&mut db, "doc-can", DOCUMENT_VERDICT_JUDGE)
            .unwrap()
            .len(),
        0
    );

    // 3. Transient single refusal succeeds on second open after first canary -> accepted, zero voids!
    let flaky = FailFirstOpenCryptoPort(AtomicUsize::new(0));
    let flaky_ok = doc
        .pull_through(&flaky, &mut db, &good_resp, "loc-3", now_iso)
        .unwrap();
    assert_eq!(flaky_ok.accepted_update_ids, vec![u_good.id]);
    assert_eq!(flaky_ok.voided_update_ids.len(), 0);

    // 4. Genuine tampered AEAD ciphertext tag under committed key (canaries pass!) -> Decrypt void!
    let u_bad_tag = doc.seal_with(update_id, &payload, |env| {
        let mut ct = decode_canonical_base64(env["ciphertext"].as_str().unwrap()).unwrap();
        let last = ct.len() - 1;
        ct[last] ^= 0xff;
        env["ciphertext"] = Value::String(encode_canonical_base64(&ct));
    });
    let void_out = doc
        .pull(&mut db, &doc.page("0/1", vec![u_bad_tag]), "loc-4", now_iso)
        .unwrap();
    assert_eq!(void_out.voided_update_ids.len(), 1);
    let stage_row = db
        .exec(&SqlQuery {
            sql: r#"SELECT stage FROM "document_void_updates" WHERE document_id = 'doc-can'"#
                .to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    assert_eq!(
        stage_row.rows[0].columns.get("stage"),
        Some(&SqlValue::Text("decrypt".to_owned()))
    );
}

#[test]
fn same_page_older_unlink_preserves_relink_and_paginated_log_refuses_two_keyrings() {
    let dir = TempTestDir::new("same-page-relink-and-keyrings");
    let mut db = open_chacha_db(&dir, "relink.db", 0x6e);
    let clock = FixedClock(1_765_000_000_000);

    // Same page lists doc-relink updated at 00:00:05Z AND an older unlink tombstone at 00:00:02Z.
    let relink_page = test_lane_page_resp(
        "docs:ctr-1",
        &json!([test_doc_lane_item(
            "doc-relink",
            2,
            "2",
            "write",
            &["ctr-1"],
            "2026-04-01T00:00:05Z"
        )]),
        &json!([{
            "containerId": "ctr-1", "documentId": "doc-relink",
            "updatedAt": "2026-04-01T00:00:02Z",
        }]),
    );
    // Two-page DEK log carrying one sealedKeyring per page (2 across the whole fetch -> Protocol error).
    let log_p1 = json!({
        "documentId": "doc-kr",
        "epochs": [{ "contentKeyEpoch": 1, "contentKeyCommitment": "1".repeat(64), "sealedKeyring": { "iv": "a" } }],
        "hasMore": true,
    });
    let log_p2 = json!({
        "documentId": "doc-kr",
        "epochs": [{ "contentKeyEpoch": 2, "contentKeyCommitment": "2".repeat(64), "sealedKeyring": { "iv": "b" } }],
        "hasMore": false,
    });
    let mut http = ScriptedHttp::new(vec![
        json_resp(200, &relink_page),
        json_resp(200, &log_p1),
        json_resp(200, &log_p2),
    ]);
    let mut client = authed_client(&mut http, &clock);

    let out = crawl_container_document_lane(
        &mut db,
        &mut TestRng(7),
        &mut client,
        "ctr-1",
        "notes",
        None,
        "2026-04-01T00:00:06Z",
    )
    .unwrap();
    assert_eq!(out.discovered_document_ids, vec!["doc-relink"]);
    assert_eq!(out.unplaced_document_ids, Vec::<String>::new());
    let links = db
        .exec(&SqlQuery {
            sql: r#"SELECT container_id FROM "document_container_projection" WHERE document_id = 'doc-relink'"#.to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    assert_eq!(links.rows.len(), 1);
    assert_eq!(
        links.rows[0].columns.get("container_id"),
        Some(&SqlValue::Text("ctr-1".to_owned()))
    );

    assert!(matches!(
        fetch_document_dek_log(&mut db, &mut client, "doc-kr", None, None),
        Err(SyncError::Protocol(_))
    ));
}
