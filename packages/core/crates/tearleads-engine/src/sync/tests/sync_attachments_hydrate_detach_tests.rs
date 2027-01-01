#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::subsystems::documents::RemovedSlotDetachState;
use tearleads_core::canonical::{StringMap, StringSet};
use tearleads_core::hash::sha256_bytes;
use tearleads_sqlite::NativeSqliteConnection;
use zeroize::Zeroizing;

use super::sync_attachments_upload_tests::{
    ATTACH_CLOCK_MS, AttachmentTestEnv, single_stub_attachment_list, stub_binding_entry,
};
use super::sync_transport_tests::{ScriptedHttp, authed_client, json_resp};
use crate::blobs::{BlobStorePort, MemoryBlobStore, PureRustBulkCrypto, SliceBlobSource};
use crate::sync::SyncError;
use crate::sync::attachments::{
    DetachReconcileInput, DocumentAttachmentSlotIntent, HydrateAttachmentsInput,
    HydratedAttachmentResult, hydrate_document_attachments, prepare_blob_encryption,
    reconcile_removed_attachment_slots, rejected_binding_key,
};
use crate::sync::document_sync_wire::{
    DocumentWriteAuthorizationEvidence, WriterKeyIdentity, WriterKeyMap,
};
use crate::sync::hex_lower;
use crate::sync::http::SyncHttpClient;
use crate::sync::ids::DocumentId;
use crate::test_support::{
    AttachmentBindingIds, AttachmentTestFixture, FixedClock, TestRng,
    build_signed_attachment_summary_json, raw_resp,
};

pub(crate) struct HydrateTestContext {
    pub(crate) doc_auth: DocumentWriteAuthorizationEvidence,
    pub(crate) signer_pks: WriterKeyMap,
    pub(crate) keks: StringMap<Zeroizing<[u8; 32]>>,
}

impl HydrateTestContext {
    pub(crate) fn new(
        fx: &AttachmentTestFixture,
        doc_id: &str,
        (doc_manifest, target_digest, ctr_manifest): (&str, &str, &str),
    ) -> Self {
        let doc_auth = DocumentWriteAuthorizationEvidence::single_direct_write_user(
            doc_id,
            "org-1",
            doc_manifest,
            target_digest,
            "ctr-1",
            ctr_manifest,
            "user-test",
        );
        let mut signer_pks = WriterKeyMap::new();
        signer_pks.insert(
            WriterKeyIdentity {
                writer_user_id: "user-test".to_owned(),
                writer_device_id: "dev-test".to_owned(),
                writer_key_fingerprint: fx.dsa_fp.clone(),
            },
            fx.dsa_pk.clone(),
        );
        let mut keks = StringMap::new();
        keks.insert("cke-1".to_owned(), Zeroizing::new(fx.container_kek));
        Self {
            doc_auth,
            signer_pks,
            keks,
        }
    }
}

pub(crate) struct HydrateSlotRequest<'a> {
    pub(crate) local_id: &'a str,
    pub(crate) document_id: &'a str,
    pub(crate) content_sha256: String,
    pub(crate) held_slots: &'a StringMap<(String, Option<String>)>,
    pub(crate) now_iso: &'a str,
}

pub(crate) fn run_hydrate_slot(
    db: &mut NativeSqliteConnection,
    client: &mut SyncHttpClient<'_, ScriptedHttp, FixedClock>,
    store: &mut MemoryBlobStore,
    ctx: &HydrateTestContext,
    req: HydrateSlotRequest<'_>,
    rejected: &mut StringSet,
) -> Result<Vec<HydratedAttachmentResult>, SyncError> {
    hydrate_document_attachments(
        db,
        client,
        store,
        &PureRustBulkCrypto,
        HydrateAttachmentsInput {
            local_id: req.local_id,
            document_id: req.document_id,
            organization_id: "org-1",
            slots: &[DocumentAttachmentSlotIntent {
                slot_id: "slot-1".to_owned(),
                mime_type: Some("text/plain".to_owned()),
                content_sha256: req.content_sha256,
                max_encrypted_bytes: None,
            }],
            held_slots: req.held_slots,
            document_authorization: &ctx.doc_auth,
            signer_public_keys: &ctx.signer_pks,
            container_keks_by_epoch_id: &ctx.keks,
            rejected_served_bindings: rejected,
            now_iso: req.now_iso,
        },
    )
}

pub(crate) fn test_detach_input<'a>(
    document_id: &'a str,
    document_version_vector: &'a str,
    signer: &'a crate::sync::attachments::AttachmentEventSigner<'a>,
    initial_access: crate::sync::attachments::AttachmentAccessMaterial,
) -> DetachReconcileInput<'a> {
    DetachReconcileInput {
        document_id: DocumentId::new(document_id),
        document_version_vector,
        processed_through_update_id: None,
        signer,
        initial_access,
        now_iso: "2026-04-01T00:00:20.000Z",
    }
}

struct HydrateApiHarness<'a> {
    summary_json: &'a serde_json::Value,
    api_desc: &'a serde_json::Value,
    ctx: &'a HydrateTestContext,
}

impl HydrateApiHarness<'_> {
    fn call(
        &self,
        env: &mut AttachmentTestEnv,
        rejected: &mut StringSet,
        bytes: Vec<u8>,
        sha: String,
        held: &StringMap<(String, Option<String>)>,
        now_iso: &str,
    ) -> Vec<HydratedAttachmentResult> {
        let mut http = ScriptedHttp::new(vec![
            json_resp(200, self.summary_json),
            json_resp(200, self.api_desc),
            raw_resp(200, bytes),
        ]);
        let mut client = authed_client(&mut http, &env.clock);
        run_hydrate_slot(
            &mut env.db,
            &mut client,
            &mut env.store,
            self.ctx,
            HydrateSlotRequest {
                local_id: "loc-h-1",
                document_id: "doc-h-1",
                content_sha256: sha,
                held_slots: held,
                now_iso,
            },
            rejected,
        )
        .unwrap()
    }
}

fn assert_signed_url_hydrate(
    env: &mut AttachmentTestEnv,
    ctx: &HydrateTestContext,
    summary_json: &serde_json::Value,
    blob_id: &str,
    plan: &crate::sync::attachments::BlobEncryptionPlan,
    (encrypted, actual_sha, plaintext): (&[u8], &str, &[u8]),
    rejected: &mut StringSet,
) {
    let signed_desc = json!({
        "blobId": blob_id,
        "byteLength": plan.encrypted_byte_length,
        "sha256": plan.encrypted_sha256,
        "source": {
            "kind": "signed-url",
            "url": "https://r2-download.example/blob-1?sig=xyz",
            "expiresAt": "2026-04-01T01:00:00.000Z",
        },
    });
    let empty_held = StringMap::new();
    let mut http = ScriptedHttp::new(vec![
        json_resp(200, summary_json),
        json_resp(200, &signed_desc),
        raw_resp(200, encrypted.to_vec()),
    ]);
    let mut client = authed_client(&mut http, &env.clock);
    let res = run_hydrate_slot(
        &mut env.db,
        &mut client,
        &mut env.store,
        ctx,
        HydrateSlotRequest {
            local_id: "loc-h-1",
            document_id: "doc-h-1",
            content_sha256: actual_sha.to_owned(),
            held_slots: &empty_held,
            now_iso: "2026-04-01T00:00:10.000Z",
        },
        rejected,
    )
    .unwrap();
    assert_eq!(res.len(), 1);
    assert!(!res[0].intent_mismatch);
    assert_eq!(
        env.store.read_blob(&res[0].storage_key).unwrap().unwrap(),
        plaintext
    );
    drop(client);
    assert!(
        !http.seen[2]
            .headers
            .iter()
            .any(|h| h.name.eq_ignore_ascii_case("authorization")),
        "Bearer token leaked on signed-url download!"
    );
}

#[test]
fn hydrate_verifies_decrypts_flags_empty_mismatch_and_protects_held_copy() {
    let mut env = AttachmentTestEnv::new("att-hydrate-intent", 0x44, 0x55);
    let crypto = PureRustBulkCrypto;
    let blob_id = "44444444-4444-4444-8444-444444444444";
    let (doc_manifest, doc_target, ctr_mh) = ("a".repeat(64), "c".repeat(64), "b".repeat(64));
    let plaintext = b"verified decrypted attachment payload bytes";
    let actual_sha = hex_lower(&sha256_bytes(plaintext));
    let content_key = [0x99_u8; 32];
    let source = SliceBlobSource(plaintext);
    let plan = prepare_blob_encryption(
        &crypto,
        "org-1",
        blob_id,
        1,
        &content_key,
        &[0x44_u8; 12],
        &source,
    )
    .unwrap();
    let encrypted = plan.encrypt_transport_part(&crypto, &source, 0).unwrap();
    let summary_json = build_signed_attachment_summary_json(
        &env.fx,
        &mut env.rng,
        AttachmentBindingIds::new(blob_id, "bind-h-1", "doc-h-1", "slot-1"),
        (&doc_manifest, &ctr_mh),
        (&content_key, &plan),
    );
    let hydrate_ctx =
        HydrateTestContext::new(&env.fx, "doc-h-1", (&doc_manifest, &doc_target, &ctr_mh));
    let empty_held = StringMap::new();
    let mut rejected = StringSet::new();

    // 1. Empty slot with matching intent hydrates via signed-url (no Bearer on signed URL!).
    assert_signed_url_hydrate(
        &mut env,
        &hydrate_ctx,
        &summary_json,
        blob_id,
        &plan,
        (&encrypted, &actual_sha, plaintext),
        &mut rejected,
    );

    let api_desc = json!({
        "blobId": blob_id,
        "byteLength": plan.encrypted_byte_length,
        "sha256": plan.encrypted_sha256,
        "source": { "kind": "api" },
    });
    let api = HydrateApiHarness {
        summary_json: &summary_json,
        api_desc: &api_desc,
        ctx: &hydrate_ctx,
    };

    // 2. Empty slot with mismatched intent writes bytes and sets intent_mismatch == true.
    let res_em = api.call(
        &mut env,
        &mut rejected,
        encrypted.clone(),
        "e".repeat(64),
        &empty_held,
        "2026-04-01T00:00:11.000Z",
    );
    assert_eq!(res_em.len(), 1);
    assert!(res_em[0].intent_mismatch);

    // 3. HELD slot with differing intent MUST protect held bytes and record rejected binding.
    let mut held_slots = StringMap::new();
    env.store
        .write_blob("blob/held-good", b"locally held canonical copy")
        .unwrap();
    held_slots.insert(
        "slot-1".to_owned(),
        ("blob/held-good".to_owned(), Some("other-blob".to_owned())),
    );
    let res2 = api.call(
        &mut env,
        &mut rejected,
        encrypted,
        "f".repeat(64),
        &held_slots,
        "2026-04-01T00:00:12.000Z",
    );
    assert_eq!(res2.len(), 0);
    assert_eq!(
        env.store.read_blob("blob/held-good").unwrap().unwrap(),
        b"locally held canonical copy"
    );
    assert!(rejected.contains(&rejected_binding_key("slot-1", "bind-h-1", &"f".repeat(64))));

    // 4. Replacing a held slot with a matching new blob deletes the orphaned old blob.
    let res3 = api.call(
        &mut env,
        &mut rejected,
        plan.encrypt_transport_part(&crypto, &source, 0).unwrap(),
        actual_sha,
        &held_slots,
        "2026-04-01T00:00:13.000Z",
    );
    assert_eq!(res3.len(), 1);
    assert!(env.store.read_blob("blob/held-good").unwrap().is_none());
}

#[test]
fn removed_slot_detach_handles_settled_stale_retry_and_document_changed_refusal() {
    let mut rng = TestRng(0x77);
    let fx = AttachmentTestFixture::new(&mut rng);
    let clock = FixedClock(ATTACH_CLOCK_MS);
    let doc_manifest = "a".repeat(64);
    let ctr_mh = "b".repeat(64);
    let th = "1".repeat(64);
    let list_json = json!({
        "attachments": [
            stub_binding_entry(
                "bind-det-1",
                "55555555-5555-4555-8555-555555555555",
                "slot-live",
                &doc_manifest,
                &json!({}),
                &th,
            ),
            stub_binding_entry(
                "bind-det-2",
                "66666666-6666-4666-8666-666666666666",
                "slot-refused",
                &doc_manifest,
                &json!({}),
                &th,
            ),
        ]
    });

    let mut http = ScriptedHttp::new(vec![
        json_resp(200, &list_json),
        json_resp(
            409,
            &json!({ "code": "attachment_access_state_stale", "error": "stale" }),
        ),
        json_resp(
            200,
            &json!({
                "bindingId": "bind-det-1",
                "blobId": "55555555-5555-4555-8555-555555555555",
                "documentId": "doc-det-1",
                "slotId": "slot-live",
                "detached": true,
            }),
        ),
        json_resp(
            409,
            &json!({ "code": "attachment_document_changed", "error": "doc advanced" }),
        ),
    ]);
    let mut db = NativeSqliteConnection::open_memory().unwrap();
    let mut client = authed_client(&mut http, &clock);
    let mut states = StringMap::from([
        ("slot-absent".to_owned(), RemovedSlotDetachState::Seen),
        ("slot-live".to_owned(), RemovedSlotDetachState::Seen),
        ("slot-refused".to_owned(), RemovedSlotDetachState::Seen),
    ]);

    let access_v1 = fx.access(&doc_manifest, &ctr_mh);
    let access_v2 = fx.access(&"2".repeat(64), &"c".repeat(64));
    let signer = fx.signer();
    let report = reconcile_removed_attachment_slots(
        &mut db,
        &mut client,
        &mut rng,
        test_detach_input("doc-det-1", "vv-10", &signer, access_v1),
        &mut states,
        |_c| Ok(access_v2.clone()),
    )
    .unwrap();

    assert!(report.settled_slot_ids.contains(&"slot-absent".to_owned()));
    assert!(report.settled_slot_ids.contains(&"slot-live".to_owned()));
    assert_eq!(report.document_changed_slot_ids, vec!["slot-refused"]);
    assert_eq!(
        states.get("slot-absent"),
        Some(&RemovedSlotDetachState::None)
    );
    assert_eq!(states.get("slot-live"), Some(&RemovedSlotDetachState::None));
    assert!(matches!(
        states.get("slot-refused"),
        Some(RemovedSlotDetachState::Refused { binding_id, version_vector })
            if binding_id == "bind-det-2" && version_vector == "vv-10"
    ));
}

#[test]
fn multi_chunk_over_5mib_encrypt_parts_and_decrypt_round_trip() {
    use crate::sync::attachments::decrypt_blob_v2_bytes;
    use crate::sync::crypto_blobs::BLOB_CHUNK_SIZE_BYTES;

    let crypto = PureRustBulkCrypto;
    let blob_id = "77777777-7777-4777-8777-777777777777";
    let key = [0x3b_u8; 32];
    let nonce = [0x1c_u8; 12];
    let total_plain = BLOB_CHUNK_SIZE_BYTES + 123;
    let mut plaintext = vec![0xab_u8; total_plain];
    plaintext[0] = 0x11;
    plaintext[BLOB_CHUNK_SIZE_BYTES] = 0x99;
    plaintext[total_plain - 1] = 0xee;

    let src = SliceBlobSource(&plaintext);
    let plan = prepare_blob_encryption(&crypto, "org-1", blob_id, 1, &key, &nonce, &src).unwrap();
    assert_eq!(plan.chunk_count, 2);
    assert_eq!(plan.layout.part_count, 2);
    // Cached sequential part assembly must encrypt each straddling chunk at most ONCE!
    let mut cache = None;
    let mut chunk_encrypt_calls = 0_u32;
    let p0 = plan
        .layout
        .assemble_part_cached(0, &mut cache, |idx| {
            chunk_encrypt_calls += 1;
            plan.encrypt_chunk(&crypto, &src, idx)
        })
        .unwrap();
    let p1 = plan
        .layout
        .assemble_part_cached(1, &mut cache, |idx| {
            chunk_encrypt_calls += 1;
            plan.encrypt_chunk(&crypto, &src, idx)
        })
        .unwrap();
    assert_eq!(chunk_encrypt_calls, 2);
    assert_eq!(p0.len(), plan.layout.transport_part_size);
    let mut assembled = Vec::with_capacity(p0.len() + p1.len());
    assembled.extend_from_slice(&p0);
    assembled.extend_from_slice(&p1);
    assert_eq!(assembled.len() as u64, plan.encrypted_byte_length);
    assert_eq!(hex_lower(&sha256_bytes(&assembled)), plan.encrypted_sha256);
    let decrypted = decrypt_blob_v2_bytes(&crypto, &key, "org-1", blob_id, 1, &assembled).unwrap();
    assert_eq!(decrypted.as_slice(), plaintext.as_slice());
}

#[test]
fn removed_slot_detach_skips_already_refused_slot_without_reposting() {
    let mut rng = TestRng(0x85);
    let fx = AttachmentTestFixture::new(&mut rng);
    let clock = FixedClock(ATTACH_CLOCK_MS);
    let doc_mh = "a".repeat(64);
    let list_json = single_stub_attachment_list(
        "bind-refused-1",
        "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
        "slot-refused",
        &doc_mh,
    );
    let mut http = ScriptedHttp::new(vec![json_resp(200, &list_json)]);
    let mut client = authed_client(&mut http, &clock);
    let mut states = StringMap::from([(
        "slot-refused".to_owned(),
        RemovedSlotDetachState::Refused {
            binding_id: "bind-refused-1".to_owned(),
            version_vector: "vv-10".to_owned(),
        },
    )]);
    let mut db = NativeSqliteConnection::open_memory().unwrap();
    let signer = fx.signer();
    let report = reconcile_removed_attachment_slots(
        &mut db,
        &mut client,
        &mut rng,
        test_detach_input(
            "doc-det-skip",
            "vv-10",
            &signer,
            fx.access(&doc_mh, &"b".repeat(64)),
        ),
        &mut states,
        |_c| unreachable!(),
    )
    .unwrap();
    assert_eq!(report.settled_slot_ids.len(), 0);
    assert_eq!(report.document_changed_slot_ids.len(), 0);
    assert_eq!(http.seen.len(), 1);
    assert!(matches!(
        states.get("slot-refused"),
        Some(RemovedSlotDetachState::Refused { binding_id, version_vector })
            if binding_id == "bind-refused-1" && version_vector == "vv-10"
    ));
}
