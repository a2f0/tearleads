#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{BulkCryptoBackend, BulkCryptoPort, PortError};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::documents::list_document_projections_in_container;
use tearleads_client::repos::verdicts::{
    list_final_void_update_ids, record_committed_seed_progress,
};
use tearleads_core::canonical::StringMap;
use tearleads_core::hash::sha256_bytes;
use tearleads_sqlite::NativeSqliteConnection;

use super::sync_document_voids_tests::{
    build_partial_taint_loro_blob, make_valid_note_update_bytes, seed_own_peer_tail,
};
use super::sync_transport_tests::{ScriptedHttp, authed_client, json_resp};
use super::written_document::{WrittenDocument, authorizations, single_page_resp, writer_keys};
use crate::blobs::PureRustBulkCrypto;
use crate::crdt::document_shape::{initialize_document_kind, set_document_text};
use crate::crdt::{create_document_with_peer_id, encode_version_vector};
use crate::sync::SyncError;
use crate::sync::document_pull::{
    ApplyPulledPageInput, DOCUMENT_VERDICT_JUDGE, judge_and_apply_pulled_document_page,
};
use crate::sync::document_write::{DocumentCreatePlanExpectation, create_document_on_server};
use crate::test_support::{FixedClock, TempTestDir, open_chacha_db, seed_document_stub};

struct TransientIoCryptoPort;

impl BulkCryptoPort for TransientIoCryptoPort {
    fn backend(&self) -> BulkCryptoBackend {
        PureRustBulkCrypto.backend()
    }

    fn aes_256_gcm_seal(
        &self,
        _key: &[u8],
        _nonce: &[u8],
        _aad: &[u8],
        _plaintext: &[u8],
    ) -> Result<Vec<u8>, PortError> {
        Err(PortError::Io("transient crypto IO error".to_owned()))
    }

    fn aes_256_gcm_open(
        &self,
        _key: &[u8],
        _nonce: &[u8],
        _aad: &[u8],
        _ciphertext_with_tag: &[u8],
    ) -> Result<Vec<u8>, PortError> {
        Err(PortError::Io("transient crypto IO error".to_owned()))
    }

    fn sha256(&self, input: &[u8]) -> [u8; 32] {
        sha256_bytes(input)
    }
}

const GUARDED_UPDATE: &str = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

fn create_ack_json(id: &str, digest_ch: &str, epoch: i64, initial_sync: Option<Value>) -> Value {
    let mut ack = json!({
        "id": id,
        "bundleDigest": digest_ch.repeat(64),
        "contentKeyEpoch": epoch,
        "eventHash": "b".repeat(64),
        "manifestHash": "c".repeat(64),
        "targetHash": "d".repeat(64),
        "createdAt": "2026-04-01T00:00:00Z",
    });
    if let Some(init) = initial_sync {
        ack["initialSync"] = init;
    }
    ack
}

#[test]
fn last_voided_loro_update_rebuilds_clean_scratch_before_materializing_projection() {
    let dir = TempTestDir::new("voids-last-clean-scratch");
    let mut db = open_chacha_db(&dir, "last-void.db", 0x58);
    let mut doc = WrittenDocument::new("doc-last", 0x66);

    seed_own_peer_tail(&mut db);
    let expected_doc = create_document_with_peer_id(999).unwrap();
    initialize_document_kind(&expected_doc, "note").unwrap();
    set_document_text(&expected_doc, "own local original").unwrap();
    let expected_vv = encode_version_vector(&expected_doc);

    let u_last_void = doc.seal(
        "99999999-9999-4999-8999-999999999999",
        &build_partial_taint_loro_blob(),
    );
    let resp = doc.page("0/5", vec![u_last_void.clone()]);
    let now_iso = "2026-04-01T00:00:05Z";
    let out = judge_and_apply_pulled_document_page(
        &mut db,
        &PureRustBulkCrypto,
        &resp,
        &ApplyPulledPageInput {
            projection_metadata: Some(&doc.placed_in("ctr-clean", "loc-b", now_iso)),
            ..doc.input("loc-b", now_iso)
        },
    )
    .unwrap();
    assert_eq!(out.voided_update_ids, vec![u_last_void.id]);
    assert_eq!(out.frontier_version_vector, expected_vv);
    let projs = list_document_projections_in_container(&mut db, "ctr-clean").unwrap();
    assert_eq!(projs.len(), 1);
    assert_eq!(projs[0].title, "own local original");

    // Cross-document rebind refusal: applying doc-other against loc-b bound to doc-last MUST fail!
    let other_resp = single_page_resp("doc-other", "0/5", Vec::new());
    let rebind_err = doc
        .pull(&mut db, &other_resp, "loc-b", "2026-04-01T00:00:06Z")
        .unwrap_err();
    assert!(matches!(
        rebind_err,
        SyncError::Repo(RepoError::InvalidInput(_))
    ));
}

#[test]
fn write_auth_impersonation_readonly_and_missing_auth_refuse() {
    let dir = TempTestDir::new("voids-auth-guards");
    let mut db = open_chacha_db(&dir, "auth-g.db", 0x59);
    let mut doc = WrittenDocument::new("doc-sec", 0x67);
    let update = doc.seal(GUARDED_UPDATE, &make_valid_note_update_bytes());
    let resp = doc.page("0/1", vec![update]);
    let mut refusal = |doc: &WrittenDocument| {
        doc.pull(&mut db, &resp, "loc-sec", "2026-04-01T00:00:00Z")
            .unwrap_err()
    };

    // Writer impersonation: key belongs to bob-readonly while writeHeader names writer-1!
    let keys = writer_keys("bob-readonly", doc.writer_public.clone());
    let keys = std::mem::replace(&mut doc.writer_keys, keys);
    assert!(matches!(refusal(&doc), SyncError::Crypto(_)));
    doc.writer_keys = keys;

    // Read-only member's validly signed update MUST be refused by assert_document_authorization!
    doc.authorizations = authorizations("doc-sec", "read");
    assert!(matches!(refusal(&doc), SyncError::Keying(_)));

    // Missing documentAuthorization for (accessManifestHash, targetHash) MUST be refused!
    doc.authorizations = StringMap::new();
    assert!(matches!(refusal(&doc), SyncError::Crypto(_)));
}

#[test]
fn bad_author_fingerprint_and_transient_crypto_errors_never_void() {
    let dir = TempTestDir::new("voids-fp-io-guards");
    let mut db = open_chacha_db(&dir, "fp-io.db", 0x5d);
    let mut doc = WrittenDocument::new("doc-sec", 0x68);
    let mut update = doc.seal(GUARDED_UPDATE, &make_valid_note_update_bytes());
    let resp = doc.page("0/1", vec![update.clone()]);

    // Transient BulkCryptoPort IO error MUST propagate without recording a void!
    let crypto = TransientIoCryptoPort;
    let io_err = doc
        .pull_through(&crypto, &mut db, &resp, "loc-sec", "2026-04-01T00:00:00Z")
        .unwrap_err();
    assert!(matches!(io_err, SyncError::Port(PortError::Io(_))));
    assert_eq!(
        list_final_void_update_ids(&mut db, "doc-sec", DOCUMENT_VERDICT_JUDGE)
            .unwrap()
            .len(),
        0
    );

    // Server authorFingerprint mismatch MUST fail before decrypt!
    update.author_fingerprint = "0".repeat(64);
    let bad_fp_resp = doc.page("0/1", vec![update]);
    let fp_err = doc
        .pull(&mut db, &bad_fp_resp, "loc-sec", "2026-04-01T00:00:01Z")
        .unwrap_err();
    assert!(matches!(fp_err, SyncError::Crypto(_)));
}

#[test]
fn document_create_ack_refuses_mismatched_id_seed_and_invalid_lsn() {
    #[derive(Clone, Copy)]
    enum ExpectedErr {
        Crypto,
        Protocol,
    }

    let dir = TempTestDir::new("doc-create-guards");
    let mut db = open_chacha_db(&dir, "create-g.db", 0x5b);
    let clock = FixedClock(1_765_000_000_000);
    let cases = [
        (
            "wrong_id",
            create_ack_json("doc-other", "a", 1, None),
            ExpectedErr::Crypto,
        ),
        (
            "wrong_seed",
            create_ack_json(
                "doc-1",
                "a",
                1,
                Some(json!({ "acceptedOutgoingUpdateIds": ["other-uid"], "commitLsn": "0/10" })),
            ),
            ExpectedErr::Protocol,
        ),
        (
            "bad_lsn",
            create_ack_json(
                "doc-1",
                "a",
                1,
                Some(json!({ "acceptedOutgoingUpdateIds": ["seed-1"], "commitLsn": "not-an-lsn" })),
            ),
            ExpectedErr::Protocol,
        ),
        (
            "bad_epoch",
            create_ack_json("doc-1", "a", 2, None),
            ExpectedErr::Crypto,
        ),
        (
            "bad_digest",
            create_ack_json("doc-1", "f", 1, None),
            ExpectedErr::Crypto,
        ),
        (
            "missing_initial_sync",
            create_ack_json("doc-1", "a", 1, None),
            ExpectedErr::Protocol,
        ),
    ];
    let responses = cases
        .iter()
        .map(|(_, body, _)| json_resp(200, body))
        .collect();
    let mut http = ScriptedHttp::new(responses);
    let mut client = authed_client(&mut http, &clock);
    let exp = DocumentCreatePlanExpectation {
        expected_document_id: "doc-1",
        expected_content_key_epoch: 1,
        expected_bundle_digest: &"a".repeat(64),
        expected_event_hash: &"b".repeat(64),
        expected_manifest_hash: &"c".repeat(64),
        expected_target_hash: &"d".repeat(64),
        expected_seed_update_id: Some("seed-1"),
    };
    for (label, _, expected) in &cases {
        let err =
            create_document_on_server(&mut db, &mut client, &json!({}), &exp, None).unwrap_err();
        match expected {
            ExpectedErr::Crypto => {
                assert!(
                    matches!(err, SyncError::Crypto(_)),
                    "{label}: expected SyncError::Crypto, got {err:?}"
                );
            }
            ExpectedErr::Protocol => {
                assert!(
                    matches!(err, SyncError::Protocol(_)),
                    "{label}: expected SyncError::Protocol, got {err:?}"
                );
            }
        }
    }

    // Seed progress MUST refuse overwriting a local scope bound to a different document_id!
    assert_seed_progress_refuses_cross_document_scope(&mut db);
}

fn assert_seed_progress_refuses_cross_document_scope(db: &mut NativeSqliteConnection) {
    seed_document_stub(db, "notes", "loc-bound", "doc-original");
    assert!(matches!(
        record_committed_seed_progress(
            db,
            "notes",
            "loc-bound",
            "doc-different",
            "seed-1",
            "vv-1",
            DOCUMENT_VERDICT_JUDGE,
        ),
        Err(RepoError::InvalidInput(_))
    ));
}
