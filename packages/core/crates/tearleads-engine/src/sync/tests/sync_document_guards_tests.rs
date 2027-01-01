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
use tearleads_core::pqc::ml_dsa87_keygen;
use tearleads_sqlite::NativeSqliteConnection;

use super::sync_document_voids_tests::{
    WireUpdateTarget, build_encrypted_wire_update, build_partial_taint_loro_blob, make_apply_input,
    make_doc_auths, make_single_dek, make_valid_note_update_bytes, make_writer_keys,
    seed_own_peer_tail, single_page_resp,
};
use super::sync_transport_tests::{ScriptedHttp, authed_client, json_resp};
use crate::blobs::PureRustBulkCrypto;
use crate::crdt::document_shape::{initialize_document_kind, set_document_text};
use crate::crdt::{create_document_with_peer_id, encode_version_vector};
use crate::materializer::DocumentMaterializationInput;
use crate::sync::SyncError;
use crate::sync::document_pull::{
    ApplyPulledPageInput, DOCUMENT_VERDICT_JUDGE, judge_and_apply_pulled_document_page,
};
use crate::sync::document_sync_wire::{
    DocumentSyncResponseWire, DocumentSyncUpdateWire, DocumentWriteAuthorizationEvidence,
    WriterKeyMap,
};
use crate::sync::document_write::{DocumentCreatePlanExpectation, create_document_on_server};
use crate::sync::projections_logs::RecoveredDocumentDeks;
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db, seed_document_stub};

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

struct DocGuardFixture {
    db: NativeSqliteConnection,
    pub_k: Vec<u8>,
    deks: RecoveredDocumentDeks,
    update: DocumentSyncUpdateWire,
    resp: DocumentSyncResponseWire,
    // Keep last so `db` drops before `TempTestDir` cleans up.
    _dir: TempTestDir,
}

impl DocGuardFixture {
    fn new(dir_prefix: &str, db_name: &str, (db_seed, rng_seed, key_seed): (u8, u8, u8)) -> Self {
        let dir = TempTestDir::new(dir_prefix);
        let db = open_chacha_db(&dir, db_name, db_seed);
        let mut rng = TestRng(rng_seed);
        let (pub_k, priv_k) = ml_dsa87_keygen(&[key_seed; 32]).unwrap();
        let real_dek = [0x8b_u8; 32];
        let deks = make_single_dek(real_dek);
        let valid_bytes = make_valid_note_update_bytes();
        let update = build_encrypted_wire_update(
            &mut rng,
            WireUpdateTarget::new(
                "doc-sec",
                "org-1",
                "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
                1,
            ),
            &real_dek,
            &valid_bytes,
            (&pub_k, &priv_k),
            false,
        );
        let resp = single_page_resp("doc-sec", "0/1", vec![update.clone()]);
        Self {
            db,
            pub_k,
            deks,
            update,
            resp,
            _dir: dir,
        }
    }
}

fn apply_doc_page_err<C: BulkCryptoPort + ?Sized>(
    db: &mut NativeSqliteConnection,
    crypto: &C,
    resp: &DocumentSyncResponseWire,
    deks: &RecoveredDocumentDeks,
    writer_keys: &WriterKeyMap,
    doc_auths: &StringMap<DocumentWriteAuthorizationEvidence>,
    now_iso: &str,
) -> SyncError {
    judge_and_apply_pulled_document_page(
        db,
        crypto,
        resp,
        &make_apply_input("loc-sec", deks, writer_keys, doc_auths, None, now_iso),
    )
    .unwrap_err()
}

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
    let crypto = PureRustBulkCrypto;
    let mut rng = TestRng(29);
    let (pub_k, priv_k) = ml_dsa87_keygen(&[0x66_u8; 32]).unwrap();
    let real_dek = [0x8a_u8; 32];
    let real_deks = make_single_dek(real_dek);

    seed_own_peer_tail(&mut db);
    let expected_doc = create_document_with_peer_id(999).unwrap();
    initialize_document_kind(&expected_doc, "note").unwrap();
    set_document_text(&expected_doc, "own local original").unwrap();
    let expected_vv = encode_version_vector(&expected_doc);

    let reused_delta = build_partial_taint_loro_blob();
    let u_last_void = build_encrypted_wire_update(
        &mut rng,
        WireUpdateTarget::new(
            "doc-last",
            "org-1",
            "99999999-9999-4999-8999-999999999999",
            1,
        ),
        &real_dek,
        &reused_delta,
        (&pub_k, &priv_k),
        false,
    );
    let resp = single_page_resp("doc-last", "0/5", vec![u_last_void.clone()]);
    let writer_keys = make_writer_keys("writer-1", "dev-1", pub_k);
    let doc_auths = make_doc_auths("doc-last", "org-1", "writer-1", "write");
    let proj_meta = DocumentMaterializationInput {
        local_id: "loc-b",
        document_id: Some("doc-last"),
        container_id: Some("ctr-clean"),
        organization_id: Some("org-1"),
        icon: None,
        updated_at: "2026-04-01T00:00:05Z",
    };
    let out = judge_and_apply_pulled_document_page(
        &mut db,
        &crypto,
        &resp,
        &ApplyPulledPageInput {
            projection_metadata: Some(&proj_meta),
            ..make_apply_input(
                "loc-b",
                &real_deks,
                &writer_keys,
                &doc_auths,
                None,
                "2026-04-01T00:00:05Z",
            )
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
    let rebind_err = judge_and_apply_pulled_document_page(
        &mut db,
        &crypto,
        &other_resp,
        &make_apply_input(
            "loc-b",
            &real_deks,
            &writer_keys,
            &doc_auths,
            None,
            "2026-04-01T00:00:06Z",
        ),
    )
    .unwrap_err();
    assert!(matches!(
        rebind_err,
        SyncError::Repo(RepoError::InvalidInput(_))
    ));
}

#[test]
fn write_auth_impersonation_readonly_and_missing_auth_refuse() {
    let mut fx = DocGuardFixture::new("voids-auth-guards", "auth-g.db", (0x59, 33, 0x67));
    let crypto = PureRustBulkCrypto;
    let impersonation_keys = make_writer_keys("bob-readonly", "dev-1", fx.pub_k.clone());
    let writer_keys = make_writer_keys("writer-1", "dev-1", fx.pub_k);
    let write_auths = make_doc_auths("doc-sec", "org-1", "writer-1", "write");
    let readonly_auths = make_doc_auths("doc-sec", "org-1", "writer-1", "read");
    let empty_auths = StringMap::new();
    let ts = "2026-04-01T00:00:00Z";

    // Writer impersonation: key belongs to bob-readonly while writeHeader names writer-1!
    let imp_err = apply_doc_page_err(
        &mut fx.db,
        &crypto,
        &fx.resp,
        &fx.deks,
        &impersonation_keys,
        &write_auths,
        ts,
    );
    assert!(matches!(imp_err, SyncError::Crypto(_)));

    // Read-only member's validly signed update MUST be refused by assert_document_authorization!
    let ro_err = apply_doc_page_err(
        &mut fx.db,
        &crypto,
        &fx.resp,
        &fx.deks,
        &writer_keys,
        &readonly_auths,
        ts,
    );
    assert!(matches!(ro_err, SyncError::Keying(_)));

    // Missing documentAuthorization for (accessManifestHash, targetHash) MUST be refused!
    let missing_err = apply_doc_page_err(
        &mut fx.db,
        &crypto,
        &fx.resp,
        &fx.deks,
        &writer_keys,
        &empty_auths,
        ts,
    );
    assert!(matches!(missing_err, SyncError::Crypto(_)));
}

#[test]
fn bad_author_fingerprint_and_transient_crypto_errors_never_void() {
    let mut fx = DocGuardFixture::new("voids-fp-io-guards", "fp-io.db", (0x5d, 34, 0x68));
    let crypto = PureRustBulkCrypto;
    let writer_keys = make_writer_keys("writer-1", "dev-1", fx.pub_k);
    let write_auths = make_doc_auths("doc-sec", "org-1", "writer-1", "write");

    // Transient BulkCryptoPort IO error MUST propagate without recording a void!
    let io_err = apply_doc_page_err(
        &mut fx.db,
        &TransientIoCryptoPort,
        &fx.resp,
        &fx.deks,
        &writer_keys,
        &write_auths,
        "2026-04-01T00:00:00Z",
    );
    assert!(matches!(io_err, SyncError::Port(PortError::Io(_))));
    assert_eq!(
        list_final_void_update_ids(&mut fx.db, "doc-sec", DOCUMENT_VERDICT_JUDGE)
            .unwrap()
            .len(),
        0
    );

    // Server authorFingerprint mismatch MUST fail before decrypt!
    fx.update.author_fingerprint = "0".repeat(64);
    let bad_fp_resp = DocumentSyncResponseWire {
        updates: vec![fx.update],
        ..fx.resp
    };
    let fp_err = apply_doc_page_err(
        &mut fx.db,
        &crypto,
        &bad_fp_resp,
        &fx.deks,
        &writer_keys,
        &write_auths,
        "2026-04-01T00:00:01Z",
    );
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
