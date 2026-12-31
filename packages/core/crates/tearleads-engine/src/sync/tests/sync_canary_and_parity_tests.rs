#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::sync::atomic::{AtomicUsize, Ordering};

use serde_json::{Value, json};
use tearleads_client::ports::{
    BulkCryptoBackend, BulkCryptoPort, PortError, SqlQuery, SqlValue, StoragePort,
};
use tearleads_client::repos::verdicts::list_final_void_update_ids;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_core::pqc::ml_dsa87_keygen;

use super::sync_document_voids_tests::{
    WireUpdateTarget, build_encrypted_wire_update, make_apply_input, make_doc_auths,
    make_single_dek, make_valid_note_update_bytes, make_writer_keys,
};
use super::sync_transport_tests::{ScriptedHttp, authed_client, json_resp};
use crate::blobs::PureRustBulkCrypto;
use crate::sync::SyncError;
use crate::sync::containers::crawl_container_document_lane;
use crate::sync::crypto_records::compute_document_content_record_ciphertext_hash;
use crate::sync::document_pull::{DOCUMENT_VERDICT_JUDGE, judge_and_apply_pulled_document_page};
use crate::sync::document_sync_wire::{
    DocumentSyncPullPageWire, DocumentSyncResponseWire, DocumentSyncUpdateWire,
};
use crate::sync::document_write::{WriteHeaderSignInput, sign_write_header};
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

fn resign_wire_update(
    rng: &mut TestRng,
    mut wire: DocumentSyncUpdateWire,
    new_encrypted_data: String,
    pub_k: &[u8],
    priv_k: &[u8],
) -> DocumentSyncUpdateWire {
    let ct_hash = compute_document_content_record_ciphertext_hash(&new_encrypted_data);
    let dep = "1".repeat(64);
    let meta_hash = wire.write_header["metadataHash"]
        .as_str()
        .unwrap()
        .to_owned();
    let nonce_hash = wire.write_header["nonceDomainHash"]
        .as_str()
        .unwrap()
        .to_owned();
    let signed = sign_write_header(
        rng,
        &WriteHeaderSignInput {
            organization_id: "org-1",
            object_kind: "document",
            object_id: &wire.document_id,
            access_manifest_hash: &"3".repeat(64),
            content_key_epoch: wire.access_epoch,
            target_hash: &"5".repeat(64),
            content_record_id: &wire.id,
            nonce_domain_hash: &nonce_hash,
            metadata_hash: &meta_hash,
            ciphertext_hash: &ct_hash,
            dependency_manifest_hashes: &[dep],
            writer_user_id: "writer-1",
            writer_device_id: "dev-1",
            writer_public_key: pub_k,
            signed_at: "2026-04-01T00:00:00.000Z",
        },
        priv_k,
    )
    .unwrap();
    wire.encrypted_data = new_encrypted_data;
    wire.write_header = signed.header_json;
    wire
}

fn pull_resp(doc_id: &str, update: DocumentSyncUpdateWire) -> DocumentSyncResponseWire {
    DocumentSyncResponseWire {
        document_id: doc_id.to_owned(),
        accepted_outgoing_update_ids: Vec::new(),
        accepted_outgoing_update_created_at: None,
        commit_lsn: Some("0/1".to_owned()),
        commit_lsn_tracked: true,
        content_key_bundles: Vec::new(),
        pull_page: DocumentSyncPullPageWire {
            through_update_count: 1,
            through_update_id: Some(update.id.clone()),
            ..DocumentSyncPullPageWire::default()
        },
        updates: vec![update],
    }
}

fn tamper_envelope_and_resign(
    rng: &mut TestRng,
    base: DocumentSyncUpdateWire,
    pub_k: &[u8],
    priv_k: &[u8],
    mutate: impl FnOnce(&mut Value),
) -> DocumentSyncUpdateWire {
    let mut env: Value = serde_json::from_str(&base.encrypted_data).unwrap();
    mutate(&mut env);
    resign_wire_update(
        rng,
        base,
        serde_json::to_string(&env).unwrap(),
        pub_k,
        priv_k,
    )
}

#[test]
fn malformed_envelope_and_failing_canary_never_void_while_confirmed_aead_refusal_voids() {
    let dir = TempTestDir::new("canary-and-envelope-parity");
    let mut db = open_chacha_db(&dir, "canary.db", 0x6d);
    let mut rng = TestRng(88);
    let (pub_k, priv_k) = ml_dsa87_keygen(&[0x6d_u8; 32]).unwrap();
    let dek = [0x8d_u8; 32];
    let deks = make_single_dek(dek);
    let writer_keys = make_writer_keys("writer-1", "dev-1", pub_k.clone());
    let doc_auths = make_doc_auths("doc-can", "org-1", "writer-1", "write");
    let payload = make_valid_note_update_bytes();

    let u_good = build_encrypted_wire_update(
        &mut rng,
        WireUpdateTarget::new(
            "doc-can",
            "org-1",
            "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
            1,
        ),
        &dek,
        &payload,
        (&pub_k, &priv_k),
        false,
    );
    let apply =
        |db: &mut _, crypto: &dyn BulkCryptoPort, resp: &DocumentSyncResponseWire, loc: &str| {
            let inp = make_apply_input(
                loc,
                &deks,
                &writer_keys,
                &doc_auths,
                None,
                "2026-04-01T00:00:01Z",
            );
            judge_and_apply_pulled_document_page(db, crypto, resp, &inp)
        };

    // 1. Malformed envelope signed by authorized writer (`encrypted_record`) -> non-void error!
    let u_bad_env = tamper_envelope_and_resign(&mut rng, u_good.clone(), &pub_k, &priv_k, |env| {
        env["format"] = Value::String("wrong.format".to_owned());
    });
    let bad_env_err = apply(
        &mut db,
        &PureRustBulkCrypto,
        &pull_resp("doc-can", u_bad_env),
        "loc-1",
    )
    .unwrap_err();
    assert!(
        matches!(bad_env_err, SyncError::Crypto(ref m) if m.contains("encryptedData header")),
        "expected non-void encrypted_record Crypto error, got {bad_env_err:?}"
    );

    // 2. Always-refusing runtime fails record-sized canary (`decrypt_runtime`) -> non-void error!
    let good_resp = pull_resp("doc-can", u_good.clone());
    assert!(matches!(
        apply(&mut db, &AlwaysRefuseCryptoPort, &good_resp, "loc-2"),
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
    let flaky_ok = apply(&mut db, &flaky, &good_resp, "loc-3").unwrap();
    assert_eq!(flaky_ok.accepted_update_ids, vec![u_good.id.clone()]);
    assert_eq!(flaky_ok.voided_update_ids.len(), 0);

    // 4. Genuine tampered AEAD ciphertext tag under committed key (canaries pass!) -> Decrypt void!
    let u_bad_tag = tamper_envelope_and_resign(&mut rng, u_good, &pub_k, &priv_k, |env| {
        let mut ct = decode_canonical_base64(env["ciphertext"].as_str().unwrap()).unwrap();
        let last = ct.len() - 1;
        ct[last] ^= 0xff;
        env["ciphertext"] = Value::String(encode_canonical_base64(&ct));
    });
    let void_out = apply(
        &mut db,
        &PureRustBulkCrypto,
        &pull_resp("doc-can", u_bad_tag),
        "loc-4",
    )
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
    let relink_page = json!({
        "results": [{
            "laneId": "docs:ctr-1",
            "page": {
                "items": [{
                    "id": "doc-relink", "currentAccessEpoch": 2,
                    "currentAccessStateHash": "2".repeat(64), "effectiveAccessLevel": "write",
                    "linkedContainerIds": ["ctr-1"], "updateCount": 1,
                    "createdAt": "2026-04-01T00:00:00Z", "updatedAt": "2026-04-01T00:00:05Z",
                }],
                "tombstones": [{
                    "containerId": "ctr-1", "documentId": "doc-relink",
                    "updatedAt": "2026-04-01T00:00:02Z",
                }],
                "hasMore": false, "nextWatermark": null,
            },
        }],
    });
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
