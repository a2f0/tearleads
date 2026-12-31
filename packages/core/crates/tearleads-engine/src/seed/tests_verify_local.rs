#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::ports::{HttpPort, HttpRequest, SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::documents::{
    get_document, get_document_projection, replace_document_container_links,
};
use tearleads_client::repos::history::{
    DocumentHistoryCheckpoint, get_history_checkpoint, save_history_checkpoint_cas,
};
use tearleads_core::canonical::StringMap;
use tearleads_core::hash::sha256_bytes;
use zeroize::Zeroizing;

use crate::blobs::{BlobStorePort, MemoryBlobStore, PureRustBulkCrypto, SliceBlobSource};
use crate::crdt::document_shape::write_structured_fields;
use crate::crdt::{decode_base64, encode_base64, export_full_history_snapshot, import_snapshot};
use crate::sync::attachments::prepare_blob_encryption;
use crate::sync::document_sync_wire::{
    DocumentWriteAuthorizationEvidence, WriterKeyIdentity, WriterKeyMap,
};
use crate::sync::hex_lower;
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, authed_mock_client, status_resp,
};
use crate::test_support::{
    AttachmentBindingIds, AttachmentTestFixture, FixedClock, TempTestDir, TestRng,
    build_signed_attachment_summary_json, open_chacha_db, raw_resp, seed_container,
};

use super::SeedError;
use super::deterministic::{seed_digest_bytes, seed_local_id};
use super::documents::{PreparedAttachment, SeedDocument, continuity_documents};
use super::runner::{LocalSeedSyncMode, SeedContinuityLocalInput, seed_continuity_local};
use super::spec::load_continuity_assets;
use super::tests_spec::build_sample_continuity_source;
use super::verify::{
    OnlineAttachmentVerifyAuth, OnlineAttachmentVerifyTarget, VerifySeedLocalInput,
    check_document_content, verify_document_attachments_online, verify_seed_local,
};

fn assert_direct_loro_tampers_fail(note_spec: &SeedDocument, snapshot_b64: &str) {
    let raw = decode_base64(snapshot_b64).unwrap();

    // 1. Formatting-only mark edit on LoroText must fail.
    let fmt_doc = loro::LoroDoc::new();
    import_snapshot(&fmt_doc, &raw).unwrap();
    fmt_doc.get_text("text").mark(0..5, "bold", true).unwrap();
    assert!(matches!(
        check_document_content(note_spec, &[], &fmt_doc, "user-owner"),
        Err(SeedError::VerificationFailed(_))
    ));

    // 2. Extra Loro root container must fail.
    let root_doc = loro::LoroDoc::new();
    import_snapshot(&root_doc, &raw).unwrap();
    root_doc.get_map("rogue").insert("x", "y").unwrap();
    assert!(matches!(
        check_document_content(note_spec, &[], &root_doc, "user-owner"),
        Err(SeedError::VerificationFailed(_))
    ));

    // 3. Extra unexpected content key must fail.
    let att_doc = loro::LoroDoc::new();
    import_snapshot(&att_doc, &raw).unwrap();
    att_doc
        .get_map("content")
        .insert("attachment:rogue", "bad")
        .unwrap();
    assert!(matches!(
        check_document_content(note_spec, &[], &att_doc, "user-owner"),
        Err(SeedError::VerificationFailed(_))
    ));
}

fn assert_field_and_blob_and_placement_tampers_fail<S, B, A>(
    db: &mut S,
    blobs: &mut B,
    source: &mut A,
    verify_input: &VerifySeedLocalInput<'_>,
    contact_local: &str,
    note_local: &str,
) where
    S: StoragePort,
    B: BlobStorePort,
    A: super::spec::SeedAssetSource,
{
    // 4. Modified field inside stored checkpoint must fail full verify_seed_local.
    let contact_cp = get_history_checkpoint(db, "documents", contact_local)
        .unwrap()
        .unwrap();
    let tampered = loro::LoroDoc::new();
    import_snapshot(&tampered, &decode_base64(&contact_cp.snapshot).unwrap()).unwrap();
    let mut patch = StringMap::new();
    patch.insert("firstName".to_owned(), Some("Tampered".to_owned()));
    write_structured_fields(&tampered, &patch).unwrap();
    let orig_snap = contact_cp.snapshot.clone();
    let _ = save_history_checkpoint_cas(
        db,
        &DocumentHistoryCheckpoint {
            snapshot: encode_base64(&export_full_history_snapshot(&tampered).unwrap()),
            revision: "tamper-rev".to_owned(),
            ..contact_cp.clone()
        },
        Some(&contact_cp.revision),
    )
    .unwrap();
    assert!(matches!(
        verify_seed_local(db, blobs, source, verify_input),
        Err(SeedError::VerificationFailed(_))
    ));
    let _ = save_history_checkpoint_cas(
        db,
        &DocumentHistoryCheckpoint {
            snapshot: orig_snap,
            revision: "restored-rev".to_owned(),
            ..contact_cp
        },
        Some("tamper-rev"),
    )
    .unwrap();

    // 5. Corrupted attachment byte in BlobStorePort must fail.
    let rosa_sha = seed_digest_bytes(b"JPEG-ROSA-AVATAR-BYTES");
    blobs
        .write_blob(&format!("blob-seed-{rosa_sha}"), b"CORRUPTED-AVATAR-BYTES")
        .unwrap();
    assert!(matches!(
        verify_seed_local(db, blobs, source, verify_input),
        Err(SeedError::VerificationFailed(_))
    ));
    blobs
        .write_blob(&format!("blob-seed-{rosa_sha}"), b"JPEG-ROSA-AVATAR-BYTES")
        .unwrap();

    // 6. Wrong container placement must fail.
    let contact_link_key = get_document(db, "documents", contact_local)
        .unwrap()
        .unwrap()
        .document_id
        .unwrap_or_else(|| contact_local.to_owned());
    let orig_folder = get_document_projection(db, contact_local)
        .unwrap()
        .unwrap()
        .container_id
        .unwrap();
    replace_document_container_links(
        db,
        &contact_link_key,
        &["wrong-folder"],
        "2026-04-01T00:00:00.000Z",
    )
    .unwrap();
    assert!(matches!(
        verify_seed_local(db, blobs, source, verify_input),
        Err(SeedError::VerificationFailed(_))
    ));
    replace_document_container_links(
        db,
        &contact_link_key,
        &[orig_folder.as_str()],
        "2026-04-01T00:00:00.000Z",
    )
    .unwrap();

    // 7. Missing document must fail.
    let _ = db
        .exec(&SqlQuery {
            sql: r#"DELETE FROM "documents" WHERE app_kind = 'documents' AND local_id = ?1"#
                .to_owned(),
            bindings: vec![SqlValue::Text(note_local.to_owned())],
        })
        .unwrap();
    assert!(matches!(
        verify_seed_local(db, blobs, source, verify_input),
        Err(SeedError::VerificationFailed(_))
    ));
}

#[test]
fn local_seed_then_verify_passes_and_detects_every_tamper_class() {
    let dir = TempTestDir::new("seed-verify-local");
    let mut db = open_chacha_db(&dir, "verify.db", 21);
    let mut blobs = MemoryBlobStore::new();
    let clock = FixedClock(1_775_001_600_000);
    let mut source = build_sample_continuity_source();
    let key = [15_u8; 32];
    let enc_key = [16_u8; 32];
    seed_container(&mut db, "root-1", "org-1", None, true);

    let _ = seed_continuity_local(
        &mut db,
        &mut blobs,
        &clock,
        &mut source,
        &SeedContinuityLocalInput {
            organization_id: "org-1",
            root_id: "root-1",
            writer_user_id: "user-owner",
            signing_private_key: &key,
            epoch1_user_encryption_secret_key: Some(&enc_key),
            reference_date: Some("2026-04-01"),
            apply_member_additions: false,
            owner_self_contact_local_id: None,
            owner_encapsulation_public_key_b64: None,
            runtime_peer_seed: None,
            sync_mode: LocalSeedSyncMode::DeviceFirstSync,
        },
    )
    .unwrap();

    let verify_input = VerifySeedLocalInput {
        root_id: "root-1",
        writer_user_id: "user-owner",
        signing_private_key: &key,
        epoch1_user_encryption_secret_key: Some(&enc_key),
        verify_folders_reference_date: Some("2026-04-01"),
        expect_member_additions: false,
        owner_self_contact_local_id: None,
        owner_encapsulation_public_key_b64: None,
    };
    let report = verify_seed_local(&mut db, &mut blobs, &mut source, &verify_input).unwrap();
    assert_eq!(report.documents_verified, 10);
    assert_eq!(report.folders_verified, 2);
    assert_eq!(report.attachments_verified, 4);
    assert!(report.plaintext_bytes_verified > 0);

    let loaded = load_continuity_assets(&mut source).unwrap();
    let docs = continuity_documents(&loaded.spec).unwrap();
    let note_spec = docs.get(2).unwrap();
    let note_local = seed_local_id(&key, "root-1", &loaded.dataset_sha256, &note_spec.key).unwrap();
    let note_cp = get_history_checkpoint(&mut db, "documents", &note_local)
        .unwrap()
        .unwrap();
    assert_direct_loro_tampers_fail(note_spec, &note_cp.snapshot);

    let contact_local =
        seed_local_id(&key, "root-1", &loaded.dataset_sha256, &docs[0].key).unwrap();
    assert_field_and_blob_and_placement_tampers_fail(
        &mut db,
        &mut blobs,
        &mut source,
        &verify_input,
        &contact_local,
        &note_local,
    );
}

fn build_online_attachment_http_fixture(
    crypto: &PureRustBulkCrypto,
    rng: &mut TestRng,
    fx: &AttachmentTestFixture,
    blob_id: &str,
    payload: &[u8],
    doc_mh: &str,
    ctr_mh: &str,
) -> impl HttpPort {
    let content_key = [0x44_u8; 32];
    let iv = [0x22_u8; 12];
    let source = SliceBlobSource(payload);
    let plan =
        prepare_blob_encryption(crypto, "org-1", blob_id, 1, &content_key, &iv, &source).unwrap();
    let encrypted_bytes = plan.encrypt_transport_part(crypto, &source, 0).unwrap();
    let summaries = build_signed_attachment_summary_json(
        fx,
        rng,
        AttachmentBindingIds::new(blob_id, "bind-online-1", "doc-1", "slot-1"),
        (doc_mh, ctr_mh),
        (&content_key, &plan),
    );
    let enc_len = plan.encrypted_byte_length;
    let enc_sha = plan.encrypted_sha256;
    let blob_id_owned = blob_id.to_owned();
    DynamicMockHttp::new(move |req: &HttpRequest| {
        if req.url.ends_with("/documents/doc-1/attachments") {
            return status_resp(200, &summaries);
        }
        if req
            .url
            .ends_with(&format!("/blobs/{blob_id_owned}/download"))
        {
            return status_resp(
                200,
                &json!({
                    "blobId": blob_id_owned,
                    "byteLength": enc_len,
                    "sha256": enc_sha,
                    "source": {
                        "kind": "signed-url",
                        "url": "https://cdn.tearleads.test/blob/1?sig=ok",
                        "expiresAt": "2026-04-01T01:00:00.000Z",
                    },
                }),
            );
        }
        if req.url.starts_with("https://cdn.tearleads.test/blob/1") {
            return raw_resp(200, encrypted_bytes.clone());
        }
        panic!("unexpected URL: {}", req.url);
    })
}

#[test]
fn verify_document_attachments_online_downloads_and_detects_tampering() {
    let dir = TempTestDir::new("seed-verify-online-att");
    let mut db = open_chacha_db(&dir, "att.db", 51);
    let mut blobs = MemoryBlobStore::new();
    let crypto = PureRustBulkCrypto;
    let mut rng = TestRng(55);
    let clock = FixedClock(1_775_001_600_000);
    let fx = AttachmentTestFixture::new(&mut rng);

    let blob_id = "44444444-4444-4444-8444-444444444444";
    let payload = b"VERIFIED-ONLINE-ATTACHMENT-BYTES".to_vec();
    let doc_mh = hex_lower(&sha256_bytes(b"doc-mh-1"));
    let doc_target = hex_lower(&sha256_bytes(b"doc-target-1"));
    let ctr_mh = hex_lower(&sha256_bytes(b"ctr-mh-1"));
    let mut http = build_online_attachment_http_fixture(
        &crypto, &mut rng, &fx, blob_id, &payload, &doc_mh, &ctr_mh,
    );
    let mut client = authed_mock_client(&mut http, &clock);

    let prepared = vec![PreparedAttachment {
        bytes: payload.clone(),
        intent: crate::crdt::document_shape::DocumentAttachment {
            slot_id: "slot-1".to_owned(),
            name: "receipt.pdf".to_owned(),
            mime_type: Some("application/pdf".to_owned()),
            byte_length: payload.len() as u64,
            content_sha256: seed_digest_bytes(&payload),
        },
    }];
    let auth = DocumentWriteAuthorizationEvidence::single_direct_write_user(
        "doc-1",
        "org-1",
        &doc_mh,
        &doc_target,
        "ctr-1",
        &ctr_mh,
        "user-test",
    );
    let mut signers = WriterKeyMap::new();
    signers.insert(
        WriterKeyIdentity::new("user-test", "dev-test", &fx.dsa_fp),
        fx.dsa_pk.clone(),
    );
    let mut keks = StringMap::new();
    keks.insert("cke-1".to_owned(), Zeroizing::new(fx.container_kek));

    let verify_auth = OnlineAttachmentVerifyAuth {
        document_authorization: &auth,
        signer_public_keys: &signers,
        container_keks_by_epoch_id: &keks,
        now_iso: "2026-04-01T00:00:00.000Z",
    };
    let verified_bytes = verify_document_attachments_online(
        &mut db,
        &mut blobs,
        &mut client,
        &crypto,
        &OnlineAttachmentVerifyTarget {
            local_id: "local-doc-1",
            document_id: "doc-1",
            organization_id: "org-1",
            fixture_key: "file/0",
            prepared: &prepared,
        },
        verify_auth,
    )
    .unwrap();
    assert_eq!(verified_bytes, payload.len() as u64);

    let mut wrong_prepared = prepared;
    wrong_prepared[0].bytes = b"DIFFERENT-EXPECTED-ATTACHMENT-BY".to_vec();
    assert!(matches!(
        verify_document_attachments_online(
            &mut db,
            &mut blobs,
            &mut client,
            &crypto,
            &OnlineAttachmentVerifyTarget {
                local_id: "local-doc-1",
                document_id: "doc-1",
                organization_id: "org-1",
                fixture_key: "file/0",
                prepared: &wrong_prepared,
            },
            verify_auth,
        ),
        Err(SeedError::VerificationFailed(_))
    ));
}

#[test]
fn verify_seed_local_supports_applied_member_additions_flag() {
    let dir = TempTestDir::new("seed-verify-member-adds");
    let mut db = open_chacha_db(&dir, "verify-adds.db", 29);
    let mut blobs = MemoryBlobStore::new();
    let clock = FixedClock(1_775_001_600_000);
    let mut source = build_sample_continuity_source();
    let key = [17_u8; 32];
    let enc_key = [18_u8; 32];
    seed_container(&mut db, "root-1", "org-1", None, true);

    let seeded = seed_continuity_local(
        &mut db,
        &mut blobs,
        &clock,
        &mut source,
        &SeedContinuityLocalInput {
            organization_id: "org-1",
            root_id: "root-1",
            writer_user_id: "user-owner",
            signing_private_key: &key,
            epoch1_user_encryption_secret_key: Some(&enc_key),
            reference_date: Some("2026-04-01"),
            apply_member_additions: true,
            owner_self_contact_local_id: None,
            owner_encapsulation_public_key_b64: None,
            runtime_peer_seed: None,
            sync_mode: LocalSeedSyncMode::DeviceFirstSync,
        },
    )
    .unwrap();
    assert_eq!(seeded.note_additions_applied, 1);
    assert_eq!(seeded.file_additions_applied, 2);

    // Owner-only verification rejects documents mutated by member additions.
    let owner_only = VerifySeedLocalInput {
        root_id: "root-1",
        writer_user_id: "user-owner",
        signing_private_key: &key,
        epoch1_user_encryption_secret_key: Some(&enc_key),
        verify_folders_reference_date: Some("2026-04-01"),
        expect_member_additions: false,
        owner_self_contact_local_id: None,
        owner_encapsulation_public_key_b64: None,
    };
    assert!(matches!(
        verify_seed_local(&mut db, &mut blobs, &mut source, &owner_only),
        Err(SeedError::VerificationFailed(_))
    ));

    // Verification with `expect_member_additions: true` passes cleanly.
    let with_adds = VerifySeedLocalInput {
        expect_member_additions: true,
        ..owner_only
    };
    let report = verify_seed_local(&mut db, &mut blobs, &mut source, &with_adds).unwrap();
    assert_eq!(report.documents_verified, 10);
    assert_eq!(report.folders_verified, 2);
}
